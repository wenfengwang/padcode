// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import type { Session } from "@paddockai/server";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as AutoSettle from "../src/autoSettle.ts";
import { githubPullRequestKey, pullRequestMetadataKey } from "../src/contract/github.ts";
import type { ReadState as ReadStateRecord } from "../src/contract/readState.ts";
import { Settings } from "../src/contract/settings.ts";
import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import * as ReadState from "../src/readState.ts";
import * as Store from "../src/store.ts";
import { seedServer } from "./fakes.ts";

const prKey = (url: string) => pullRequestMetadataKey(githubPullRequestKey(url) ?? url);

const DAY_MS = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const ago = (days: number) => iso(NOW - days * DAY_MS);

type SessionInput = {
  readonly metadata?: Record<string, unknown>;
  readonly summary?: Partial<Session["summary"]>;
  readonly createdAt?: string;
  readonly lastTurnStartedAt?: string;
  readonly list?: Omit<ReadStateRecord, "sessionId" | "lastVisitedAt" | "markedUnread">;
};

const session = (input: SessionInput = {}) =>
  ({
    createdAt: input.createdAt ?? ago(30),
    deleted: false,
    metadata: input.metadata ?? {},
    summary: {
      running: false,
      lastTurn:
        input.lastTurnStartedAt === undefined
          ? null
          : {
              id: "trn_1",
              state: "completed",
              reason: null,
              startedAt: { occurredAt: input.lastTurnStartedAt, recordedAt: null },
              endedAt: null,
            },
      queued: 0,
      pendingQuestions: [],
      background: { threads: [], tasks: [] },
      turns: 1,
      turnsDurationMs: 0,
      lastActivityAt: ago(10),
      ...input.summary,
    },
  }) as unknown as Session;

const RULES: AutoSettle.AutoSettleRules = { afterDays: 7, onMerge: true, keepPullRequests: false };

const LONG_ON: AutoSettle.AutoSettleClocks = { idleSince: 0, mergeSince: 0 };

const PR_URL = "https://github.com/o/r/pull/1";

const linked = (url: string, linkedAt = ago(100)) => ({
  [prKey(url)]: { url, source: "manual", linkedAt },
});

const tracked = (
  entries: ReadonlyArray<readonly [string, AutoSettle.TrackedPullRequest | null]>,
): ReadonlyMap<string, AutoSettle.TrackedPullRequest | null> =>
  new Map(entries.map(([url, status]) => [prKey(url), status]));

const decideTracked = (
  input: SessionInput,
  rules: Partial<AutoSettle.AutoSettleRules>,
  pullRequests: ReadonlyMap<string, AutoSettle.TrackedPullRequest | null>,
  clocks: AutoSettle.AutoSettleClocks = LONG_ON,
) =>
  AutoSettle.autoSettleAt({
    session: session(input),
    readState:
      input.list === undefined
        ? undefined
        : { sessionId: "ses_1", lastVisitedAt: null, markedUnread: false, ...input.list },
    rules: { ...RULES, ...rules },
    clocks,
    pullRequests,
    nowMs: NOW,
  });

const decide = (
  input: SessionInput,
  rules: Partial<AutoSettle.AutoSettleRules> = {},
  pullRequest: AutoSettle.TrackedPullRequest | null = null,
  clocks: AutoSettle.AutoSettleClocks = LONG_ON,
) =>
  pullRequest === null
    ? decideTracked(input, rules, new Map(), clocks)
    : decideTracked(
        { ...input, metadata: { ...linked(PR_URL), ...input.metadata } },
        rules,
        tracked([[PR_URL, pullRequest]]),
        clocks,
      );

const ms = (days: number) => NOW - days * DAY_MS;

describe("autoSettleAt", () => {
  it("settles a thread idle for the configured days, at its last activity", () => {
    assert.strictEqual(decide({}), ago(10));
    assert.strictEqual(decide({ summary: { lastActivityAt: ago(6) } }), null);
    assert.strictEqual(decide({}, { afterDays: null }), null);
    assert.strictEqual(decide({}, { afterDays: 11 }), null);
  });

  it("settles nothing that was merely old when the rules start to apply", () => {
    const justOn = { idleSince: NOW, mergeSince: NOW };
    assert.strictEqual(decide({ summary: { lastActivityAt: ago(300) } }, {}, null, justOn), null);
    assert.strictEqual(decide({}, {}, { state: "merged", closedAt: ago(200) }, justOn), null);
    assert.strictEqual(decide({}, {}, { state: "closed", closedAt: ago(200) }, justOn), null);
  });

  it("counts inactivity from no earlier than the inactivity clock, then settles at the activity", () => {
    const idle = { summary: { lastActivityAt: ago(30) } };
    assert.strictEqual(decide(idle, {}, null, { idleSince: ms(6), mergeSince: null }), null);
    assert.strictEqual(decide(idle, {}, null, { idleSince: ms(8), mergeSince: null }), ago(30));
    assert.strictEqual(decide(idle, {}, null, { idleSince: null, mergeSince: ms(30) }), null);
  });

  it("settles for a pull request only once its rule's clock started before it finished", () => {
    const merged = { state: "merged", closedAt: ago(2) } as const;
    const closed = { state: "closed", closedAt: ago(2) } as const;
    const recent = { summary: { lastActivityAt: ago(1) } };
    assert.strictEqual(decide(recent, {}, merged, { idleSince: null, mergeSince: ms(3) }), ago(1));
    assert.strictEqual(decide(recent, {}, merged, { idleSince: ms(30), mergeSince: ms(1) }), null);
    assert.strictEqual(
      decide(recent, { onMerge: false }, merged, { idleSince: ms(30), mergeSince: null }),
      null,
    );
    assert.strictEqual(
      decide(recent, { onMerge: false }, closed, { idleSince: ms(3), mergeSince: null }),
      ago(1),
    );
    assert.strictEqual(decide(recent, {}, closed, { idleSince: ms(1), mergeSince: ms(1) }), null);
  });

  it("decides by the user's own list placement, never by list keys left in shared metadata", () => {
    const shared = {
      pinned: ago(20),
      autoSettleDisabled: ago(20),
      settled: ago(9),
      unsettled: ago(1),
      snoozedUntil: ago(-1),
    };
    assert.strictEqual(decide({ metadata: shared }), ago(10));
    assert.strictEqual(decide({ metadata: shared, list: {} }), ago(10));
  });

  it("leaves threads the user keeps or that are busy", () => {
    const left: ReadonlyArray<SessionInput> = [
      { list: { autoSettleDisabledAt: ago(20) } },
      { list: { pinnedAt: ago(20) } },
      { metadata: { archived: ago(20) } },
      { metadata: { purpose: "text-generation" } },
      { summary: { running: true } },
      { summary: { queued: 1 } },
      {
        summary: {
          pendingQuestions: [
            { id: "q", turnId: "t" },
          ] as unknown as Session["summary"]["pendingQuestions"],
        },
      },
      { summary: { background: { threads: [], tasks: [{ kind: "shell", count: 1 }] } } },
      {
        summary: { background: { threads: [{ count: 1 }], tasks: [] } },
      } as unknown as SessionInput,
    ];
    for (const input of left) assert.strictEqual(decide(input), null, JSON.stringify(input));
  });

  it("settles no earlier than the last turn started, so clients read it as settled", () => {
    assert.strictEqual(decide({ lastTurnStartedAt: ago(9.5) }), ago(9.5));
  });

  it("does not settle a settled thread again until a turn starts after it", () => {
    assert.strictEqual(decide({ list: { settledAt: ago(9) } }), null);
    assert.strictEqual(
      decide({ list: { settledAt: ago(20) }, lastTurnStartedAt: ago(12) }),
      ago(10),
    );
  });

  it("never re-settles a thread the user un-settled until it runs again", () => {
    const unsettled = { unsettledAt: ago(1) };
    assert.strictEqual(decide({ list: unsettled, lastTurnStartedAt: ago(12) }), null);
    assert.strictEqual(
      decide({ list: unsettled }, {}, { state: "merged", closedAt: ago(2) }),
      null,
    );
    assert.strictEqual(
      decide({ list: { unsettledAt: ago(20) }, lastTurnStartedAt: ago(12) }),
      ago(10),
    );
  });

  it("leaves a thread the user unpinned or woke after the rule settled it, until it runs again", () => {
    const autoSettledAt = ago(10);
    const unpinned = { settledAt: autoSettledAt, unsettledAt: ago(0.5) };
    const woken = { unsettledAt: ago(0.5) };
    for (const list of [unpinned, woken]) {
      assert.strictEqual(decide({ list }), null);
      assert.strictEqual(decide({ list }, {}, { state: "merged", closedAt: ago(9) }), null);
    }
  });

  it("does not let a non-user turn after an un-settle re-settle it for a PR that finished before", () => {
    const afterTrigger = {
      list: { unsettledAt: ago(3) },
      summary: { lastActivityAt: ago(2) },
      lastTurnStartedAt: ago(2),
    };
    assert.strictEqual(decide(afterTrigger, {}, { state: "merged", closedAt: ago(4) }), null);
    assert.strictEqual(decide(afterTrigger, {}, { state: "merged", closedAt: ago(1) }), ago(2));
  });

  it("waits for a snooze; inactivity counts from when it woke", () => {
    assert.strictEqual(decide({ list: { snoozedUntil: ago(-1) } }), null);
    assert.strictEqual(decide({ list: { snoozedUntil: ago(3) } }), null);
    assert.strictEqual(decide({ list: { snoozedUntil: ago(8) } }), ago(8));
  });

  it("settles a thread whose pull request merged or closed after the user last wrote", () => {
    const recent = { summary: { lastActivityAt: ago(1) } };
    assert.strictEqual(decide(recent, {}, { state: "merged", closedAt: ago(1) }), ago(1));
    assert.strictEqual(
      decide(recent, { onMerge: false }, { state: "merged", closedAt: ago(1) }),
      null,
    );
    assert.strictEqual(
      decide(recent, { onMerge: false }, { state: "closed", closedAt: ago(1) }),
      ago(1),
    );
    assert.strictEqual(decide(recent, {}, { state: "open", closedAt: null }), null);
    assert.strictEqual(
      decide(
        { ...recent, metadata: { latestUserMessageAt: ago(0.5) } },
        {},
        { state: "merged", closedAt: ago(1) },
      ),
      null,
    );
    assert.strictEqual(
      decide(
        { ...recent, list: { snoozedUntil: ago(-1) } },
        {},
        { state: "merged", closedAt: ago(1) },
      ),
      ago(1),
    );
  });

  it("keeps idle threads with a pull request when the user asks to", () => {
    const keep = { keepPullRequests: true };
    assert.strictEqual(decide({ metadata: linked(PR_URL) }, keep), null);
    assert.strictEqual(
      decide({ metadata: linked("https://gitlab.com/o/r/-/merge_requests/1") }, keep),
      null,
    );
    assert.notStrictEqual(decide({ metadata: { [prKey(PR_URL)]: { url: PR_URL } } }, keep), null);
    assert.strictEqual(decide({}, keep, { state: "open", closedAt: null }), null);
    assert.strictEqual(decide({}, keep), ago(10));
  });

  it("settles for pull requests only once none is open, by the last one to finish", () => {
    const second = "https://github.com/o/r/pull/2";
    const recent = {
      summary: { lastActivityAt: ago(1) },
      metadata: { ...linked(PR_URL), ...linked(second) },
    };
    const merged = { state: "merged", closedAt: ago(1) } as const;
    assert.strictEqual(
      decideTracked(
        recent,
        {},
        tracked([
          [PR_URL, merged],
          [second, { state: "open", closedAt: null }],
        ]),
      ),
      null,
    );
    assert.strictEqual(
      decideTracked(
        recent,
        { onMerge: false },
        tracked([
          [PR_URL, merged],
          [second, { state: "closed", closedAt: ago(3) }],
        ]),
      ),
      null,
    );
    assert.strictEqual(
      decideTracked(
        recent,
        { onMerge: false },
        tracked([
          [PR_URL, { state: "merged", closedAt: ago(3) }],
          [second, { state: "closed", closedAt: ago(1) }],
        ]),
      ),
      ago(1),
    );
  });

  it("leaves out a pull request that had finished when the thread linked it", () => {
    const recent = { summary: { lastActivityAt: ago(1) } };
    const merged = tracked([[PR_URL, { state: "merged", closedAt: ago(2) }]]);
    assert.strictEqual(
      decideTracked({ ...recent, metadata: linked(PR_URL, ago(3)) }, {}, merged),
      ago(1),
    );
    assert.strictEqual(
      decideTracked({ ...recent, metadata: linked(PR_URL, ago(2)) }, {}, merged),
      null,
    );
    assert.strictEqual(
      decideTracked({ ...recent, metadata: linked(PR_URL, ago(1)) }, {}, merged),
      null,
    );
  });

  it("waits while a tracked pull request is unread; an untracked one does not hold the thread", () => {
    const idle = { metadata: linked(PR_URL) };
    assert.strictEqual(decideTracked(idle, {}, tracked([[PR_URL, null]])), null);
    assert.strictEqual(decideTracked(idle, {}, new Map()), ago(10));
  });
});

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PROJECT = `prj_as_${run}`;

interface FakeSession {
  id: string;
  agentId: string;
  metadata: Record<string, unknown>;
  lastActivityAt: string;
  createdBy: { kind: string; id: string | null };
}

const readBody = (req: NodeHttp.IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

const send = (res: NodeHttp.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const makeFakePaddock = Effect.gen(function* () {
  const agentIds = new Set<string>();
  const sessions = new Map<string, FakeSession>();
  const failing = new Set<string>();
  const beforeGet = new Map<string, () => Promise<void>>();
  const view = (fake: FakeSession) => ({
    ...session({ metadata: fake.metadata, summary: { lastActivityAt: fake.lastActivityAt } }),
    id: fake.id,
    agentId: fake.agentId,
    externalId: null,
    harness: "claude-code",
    cwd: null,
    config: {},
  });
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const server = NodeHttp.createServer(async (req, res) => {
            const url = new URL(req.url ?? "/", "http://localhost");
            const [root, id, sub] = url.pathname.split("/").filter(Boolean).slice(1);
            const method = req.method ?? "GET";
            if (root === "agents" && id && agentIds.has(id)) {
              return send(res, 200, { id, projectId: PROJECT, metadata: { app: "padcode" } });
            }
            if (root === "projects" && id === PROJECT && sub === "agents") {
              return send(res, 200, {
                data: [...agentIds].map((id) => ({
                  id,
                  projectId: PROJECT,
                  metadata: { app: "padcode" },
                })),
                nextCursor: null,
              });
            }
            if (root === "projects" && id === PROJECT && sub === "sessions") {
              return send(res, 200, {
                data: [...sessions.values()].map(view),
                nextCursor: null,
                watchCursor: "c",
              });
            }
            if (root === "sessions" && id !== undefined && failing.has(id)) {
              return send(res, 500, { error: { code: "internal", message: "down" } });
            }
            const fake = root === "sessions" && id !== undefined ? sessions.get(id) : undefined;
            if (fake !== undefined && sub === "events") {
              if (
                url.searchParams.get("types") !== "session.lifecycle.created" ||
                url.searchParams.get("limit") !== "1"
              ) {
                return send(res, 400, { error: { code: "invalid", message: "unexpected read" } });
              }
              return send(res, 200, {
                data: [
                  {
                    type: "session.lifecycle.created",
                    agentId: fake.agentId,
                    sessionId: fake.id,
                    threadId: null,
                    turnId: null,
                    actor: { ...fake.createdBy, name: null },
                    cause: null,
                    occurredAt: fake.lastActivityAt,
                    recordedAt: fake.lastActivityAt,
                    data: {},
                  },
                ],
                nextCursor: null,
              });
            }
            if (fake !== undefined && method === "GET") {
              const hook = sub === undefined ? beforeGet.get(fake.id) : undefined;
              if (hook !== undefined) {
                beforeGet.delete(fake.id);
                await hook();
              }
              return send(res, 200, view(fake));
            }
            if (fake !== undefined && method === "PATCH") {
              const patch = JSON.parse(await readBody(req)) as {
                metadata: Record<string, unknown>;
              };
              for (const [key, value] of Object.entries(patch.metadata)) {
                if (value === null) delete fake.metadata[key];
                else fake.metadata[key] = value;
              }
              return send(res, 200, view(fake));
            }
            send(res, 404, { error: { code: "not_found", message: "no route" } });
          });
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );
  const url = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  const add = (
    metadata: Record<string, unknown>,
    lastActivityAt: string,
    createdBy: FakeSession["createdBy"],
  ) => {
    const id = `ses_${NodeCrypto.randomBytes(6).toString("hex")}`;
    const agentId = `agt_${createdBy.id}`;
    sessions.set(id, { id, agentId, metadata, lastActivityAt, createdBy });
    return id;
  };
  return { url, sessions, failing, beforeGet, add, agentIds };
});

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/autoSettle.test/FakePaddock",
) {}

const layerFakePaddock = Layer.effect(FakePaddock)(makeFakePaddock);

const layerCredentials = Layer.effect(Credentials.PaddockCredentials)(
  Effect.gen(function* () {
    const paddock = yield* FakePaddock;
    return Credentials.PaddockCredentials.of({
      forUser: () =>
        Effect.succeed({
          baseUrl: paddock.url,
          projectId: PROJECT,
          credential: async () => "pdk_sk_user",
        }),
    });
  }),
);

const layerTest = AutoSettle.layer.pipe(
  Layer.provideMerge(layerCredentials),
  Layer.provideMerge(Db.layer),
  Layer.provide(ApiConfig.layer),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        DATABASE_URL: databaseUrl,
        PADCODE_SECRETS_DIR: "/nonexistent",
        PADCODE_PUBLIC_URL: "http://api.test",
        PADCODE_WEB_URL: "http://web.test",
        PADCODE_DEV_LOGIN: "1",
        PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100",
        PADCODE_DEV_PADDOCK_PROJECT: "prj_dev_test",
        PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev_static",
        PADCODE_VOICE_KEY_SECRET: "00".repeat(32),
      }),
    ),
  ),
  Layer.provideMerge(layerFakePaddock),
  Layer.provide(NodeServices.layer),
);

let users = 0;
const signUp = (settings: Record<string, unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const userId = `user_as_${run}_${++users}`;
    yield* Store.bindUser({ userId, email: null, projectId: PROJECT });
    (yield* FakePaddock).agentIds.add(yield* seedServer(userId, `agt_${userId}`));
    yield* sql`
      INSERT INTO user_settings (user_id, schema_version, settings)
      VALUES (${userId}, 1, ${JSON.stringify(settings)}::jsonb)
    `;
    return userId;
  });

const decodeSettings = Schema.decodeSync(Settings);

const signUpWithDefaults = Effect.gen(function* () {
  const userId = `user_as_${run}_${++users}`;
  yield* Store.bindUser({ userId, email: null, projectId: PROJECT });
  (yield* FakePaddock).agentIds.add(yield* seedServer(userId, `agt_${userId}`));
  return userId;
});

const rulesOnSince = (userId: string, days: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE users SET
        auto_settle_idle_since = now() - ${days} * interval '1 day',
        auto_settle_merge_since = now() - ${days} * interval '1 day'
      WHERE user_id = ${userId}
    `;
  });

const clocksOf = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly idle: boolean | null; readonly merge: boolean | null }>`
      SELECT auto_settle_idle_since > now() - interval '1 minute' AS idle,
        auto_settle_merge_since > now() - interval '1 minute' AS merge
      FROM users WHERE user_id = ${userId}
    `;
    return row;
  });

const mine = (userId: string) => ({ kind: "user", id: userId });

const place = (
  userId: string,
  sessionId: string,
  list: {
    readonly pinnedAt?: string;
    readonly settledAt?: string;
    readonly unsettledAt?: string;
    readonly snoozedUntil?: string;
    readonly autoSettleDisabledAt?: string;
  },
  agentId = `agt_${userId}`,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO read_state (user_id, agent_id, session_id, pinned_at, settled_at, unsettled_at,
        snoozed_until, auto_settle_disabled_at)
      VALUES (${userId}, ${agentId}, ${sessionId}, ${list.pinnedAt ?? null}, ${list.settledAt ?? null},
        ${list.unsettledAt ?? null}, ${list.snoozedUntil ?? null}, ${list.autoSettleDisabledAt ?? null})
    `;
  });

/** The user's own settle and snooze of the thread; null when they never placed it. */
const listOf = (userId: string, sessionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      readonly settled_at: Date | null;
      readonly snoozed_until: Date | null;
    }>`SELECT settled_at, snoozed_until FROM read_state WHERE user_id = ${userId} AND session_id = ${sessionId}`;
    return row === undefined
      ? null
      : {
          settledAt: row.settled_at?.toISOString() ?? null,
          snoozedUntil: row.snoozed_until?.toISOString() ?? null,
        };
  });

describe("AutoSettle", () => {
  it.layer(layerTest, { excludeTestServices: true })((it) => {
    it.effect("settles the user's idle threads and leaves opted-out and un-settled ones", () =>
      Effect.gen(function* () {
        const paddock = yield* FakePaddock;
        const autoSettle = yield* AutoSettle.AutoSettle;
        const userId = yield* signUp({ sidebarAutoSettleAfterDays: 1 });
        yield* rulesOnSince(userId, 3);
        const now = yield* Clock.currentTimeMillis;
        const idleAt = iso(now - 2 * DAY_MS);
        const idle = paddock.add({}, idleAt, mine(userId));
        yield* place(userId, idle, { snoozedUntil: idleAt });
        const optedOut = paddock.add({}, idleAt, mine(userId));
        yield* place(userId, optedOut, { autoSettleDisabledAt: idleAt });
        const unsettled = paddock.add({}, idleAt, mine(userId));
        yield* place(userId, unsettled, { unsettledAt: iso(now) });
        const active = paddock.add({}, iso(now), mine(userId));

        assert.strictEqual(yield* autoSettle.sweepUser(userId), 1);
        assert.deepStrictEqual(yield* listOf(userId, idle), {
          settledAt: idleAt,
          snoozedUntil: null,
        });
        assert.deepStrictEqual(yield* listOf(userId, optedOut), {
          settledAt: null,
          snoozedUntil: null,
        });
        assert.deepStrictEqual(yield* listOf(userId, unsettled), {
          settledAt: null,
          snoozedUntil: null,
        });
        assert.isNull(yield* listOf(userId, active));
        for (const id of [idle, optedOut, unsettled, active]) {
          assert.deepStrictEqual(paddock.sessions.get(id)?.metadata, {});
        }
        assert.strictEqual(yield* autoSettle.sweepUser(userId), 0);
        for (const id of [idle, optedOut, unsettled, active]) paddock.sessions.delete(id);
      }),
    );

    it.effect("keeps sweeping the user's threads past one that cannot be read", () =>
      Effect.gen(function* () {
        const paddock = yield* FakePaddock;
        const autoSettle = yield* AutoSettle.AutoSettle;
        const userId = yield* signUp({ sidebarAutoSettleAfterDays: 1 });
        yield* rulesOnSince(userId, 3);
        const now = yield* Clock.currentTimeMillis;
        const idleAt = iso(now - 2 * DAY_MS);
        const broken = paddock.add({}, idleAt, mine(userId));
        const idle = paddock.add({}, idleAt, mine(userId));
        paddock.failing.add(broken);

        assert.strictEqual(yield* autoSettle.sweepUser(userId), 1);
        assert.strictEqual((yield* listOf(userId, idle))?.settledAt, idleAt);
        paddock.failing.delete(broken);
        for (const id of [broken, idle]) paddock.sessions.delete(id);
      }),
    );

    it.effect("settles nothing when both rules are off", () =>
      Effect.gen(function* () {
        const paddock = yield* FakePaddock;
        const autoSettle = yield* AutoSettle.AutoSettle;
        const userId = yield* signUp({
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
        });
        const now = yield* Clock.currentTimeMillis;
        const idle = paddock.add({}, iso(now - 30 * DAY_MS), mine(userId));
        assert.strictEqual(yield* autoSettle.sweepUser(userId), 0);
        assert.isNull(yield* listOf(userId, idle));
        paddock.sessions.delete(idle);
      }),
    );

    it.effect(
      "settles only the user's own threads, in their own list, leaving members' alone",
      () =>
        Effect.gen(function* () {
          const paddock = yield* FakePaddock;
          const autoSettle = yield* AutoSettle.AutoSettle;
          const sql = yield* SqlClient.SqlClient;
          const userId = yield* signUp({ sidebarAutoSettleAfterDays: 1 });
          const otherId = yield* signUp({ sidebarAutoSettleAfterDays: 1 });
          yield* rulesOnSince(userId, 3);
          yield* rulesOnSince(otherId, 3);
          const now = yield* Clock.currentTimeMillis;
          const idleAt = iso(now - 2 * DAY_MS);
          const shared = { pinned: iso(now), settled: iso(now), autoSettleDisabled: iso(now) };
          const own = paddock.add({ ...shared }, idleAt, mine(userId));
          const theirs = paddock.add({}, idleAt, mine(otherId));
          const joined = paddock.add({}, idleAt, mine(userId));
          const agentId = `agt_${otherId}`;
          yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${agentId}, ${userId})`;
          yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${`agt_${userId}`}, ${otherId})`;
          paddock.sessions.set(joined, { ...paddock.sessions.get(joined)!, agentId });
          const byService = paddock.add({}, idleAt, { kind: "service", id: "deployment" });
          const snoozed = "2999-01-01T00:00:00.000Z";
          yield* place(otherId, own, { snoozedUntil: snoozed }, `agt_${userId}`);

          assert.strictEqual(yield* autoSettle.sweepUser(userId), 1);
          assert.deepStrictEqual(yield* listOf(userId, own), {
            settledAt: idleAt,
            snoozedUntil: null,
          });
          for (const id of [theirs, byService, joined]) assert.isNull(yield* listOf(userId, id));
          assert.strictEqual(yield* autoSettle.sweepUser(otherId), 1);
          assert.strictEqual((yield* listOf(otherId, theirs))?.settledAt, idleAt);
          assert.isNull(yield* listOf(otherId, joined));
          assert.deepStrictEqual(yield* listOf(otherId, own), {
            settledAt: null,
            snoozedUntil: snoozed,
          });
          assert.deepStrictEqual(paddock.sessions.get(own)?.metadata, shared);
          for (const id of [theirs, byService, joined]) {
            assert.deepStrictEqual(paddock.sessions.get(id)?.metadata, {});
          }
          for (const id of [own, theirs, byService, joined]) paddock.sessions.delete(id);
        }),
    );

    it.effect("starts each rule's clock at the first sweep, so nothing merely old settles", () =>
      Effect.gen(function* () {
        const paddock = yield* FakePaddock;
        const autoSettle = yield* AutoSettle.AutoSettle;
        const sql = yield* SqlClient.SqlClient;
        const userId = yield* signUp({ sidebarAutoSettleAfterDays: 1 });
        const now = yield* Clock.currentTimeMillis;
        const oldIdleAt = iso(now - 300 * DAY_MS);
        const old = paddock.add({}, oldIdleAt, mine(userId));

        assert.strictEqual(yield* autoSettle.sweepUser(userId), 0);
        assert.deepStrictEqual(yield* clocksOf(userId), { idle: true, merge: true });
        assert.isNull(yield* listOf(userId, old));

        yield* sql`
          UPDATE users SET auto_settle_idle_since = now() - interval '2 days'
          WHERE user_id = ${userId}
        `;
        assert.strictEqual(yield* autoSettle.sweepUser(userId), 1);
        assert.strictEqual((yield* listOf(userId, old))?.settledAt, oldIdleAt);
        paddock.sessions.delete(old);
      }),
    );

    it.effect("restarts a rule's clock when the user turns it off and on again", () =>
      Effect.gen(function* () {
        const paddock = yield* FakePaddock;
        const autoSettle = yield* AutoSettle.AutoSettle;
        const sql = yield* SqlClient.SqlClient;
        const userId = yield* signUp({ sidebarAutoSettleAfterDays: 1 });
        yield* rulesOnSince(userId, 30);
        const on = decodeSettings({ sidebarAutoSettleAfterDays: 1 });
        const off = decodeSettings({
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
        });

        yield* AutoSettle.recordRuleSwitches(userId, on, off);
        assert.deepStrictEqual(yield* clocksOf(userId), { idle: null, merge: null });

        const now = yield* Clock.currentTimeMillis;
        const idle = paddock.add({}, iso(now - 10 * DAY_MS), mine(userId));
        yield* AutoSettle.recordRuleSwitches(userId, off, on);
        yield* sql`
          UPDATE user_settings SET settings = ${JSON.stringify({ sidebarAutoSettleAfterDays: 1 })}::jsonb
          WHERE user_id = ${userId}
        `;
        assert.strictEqual(yield* autoSettle.sweepUser(userId), 0);
        assert.deepStrictEqual(yield* clocksOf(userId), { idle: true, merge: true });
        assert.isNull(yield* listOf(userId, idle));
        paddock.sessions.delete(idle);
      }),
    );

    it.effect("starts a default user's clocks on their first sweep, with no settings saved", () =>
      Effect.gen(function* () {
        const paddock = yield* FakePaddock;
        const autoSettle = yield* AutoSettle.AutoSettle;
        const userId = yield* signUpWithDefaults;
        const now = yield* Clock.currentTimeMillis;
        const old = paddock.add({}, iso(now - 300 * DAY_MS), mine(userId));

        assert.strictEqual(yield* autoSettle.sweepUser(userId), 0);
        assert.deepStrictEqual(yield* clocksOf(userId), { idle: true, merge: true });
        assert.isNull(yield* listOf(userId, old));
        paddock.sessions.delete(old);
      }),
    );

    it.effect("settles a thread whose pull request merged after the merge clock started", () =>
      Effect.gen(function* () {
        const paddock = yield* FakePaddock;
        const autoSettle = yield* AutoSettle.AutoSettle;
        const sql = yield* SqlClient.SqlClient;
        const userId = yield* signUp({ sidebarAutoSettleAfterDays: null });
        yield* rulesOnSince(userId, 3);
        const now = yield* Clock.currentTimeMillis;
        const activeAt = iso(now - 2 * DAY_MS);
        const link = linked(PR_URL, iso(now - 10 * DAY_MS));
        const merged = paddock.add({ ...link }, activeAt, mine(userId));
        const mergedBefore = paddock.add({ ...link }, activeAt, mine(userId));
        yield* sql`
          INSERT INTO github_accounts (user_id, github_id, login, scopes, token_ciphertext)
          VALUES (${userId}, 1, 'octocat', 'repo', ${new Uint8Array([1])})
        `;
        for (const [sessionId, mergedAt] of [
          [merged, iso(now - DAY_MS)],
          [mergedBefore, iso(now - 4 * DAY_MS)],
        ] as const) {
          const status = {
            sessionId,
            key: prKey(PR_URL),
            agentId: "agt",
            url: "https://github.com/o/r/pull/1",
            repository: "o/r",
            number: 1,
            title: "Fix",
            state: "merged",
            draft: false,
            headBranch: "fix",
            baseBranch: "main",
            checks: null,
            review: null,
            mergeable: "unknown",
            updatedAt: mergedAt,
            closedAt: mergedAt,
            syncedAt: iso(now),
          };
          yield* sql`
            INSERT INTO github_pull_requests (user_id, session_id, pr_key, agent_id, url, status)
            VALUES (${userId}, ${sessionId}, ${prKey(status.url)}, 'agt',
              ${status.url}, ${JSON.stringify(status)}::jsonb)
          `;
        }

        assert.strictEqual(yield* autoSettle.sweepUser(userId), 1);
        assert.strictEqual((yield* listOf(userId, merged))?.settledAt, activeAt);
        assert.isNull(yield* listOf(userId, mergedBefore));
        for (const id of [merged, mergedBefore]) {
          assert.deepStrictEqual(paddock.sessions.get(id)?.metadata, link);
          paddock.sessions.delete(id);
        }
      }),
    );

    it.effect(
      "waits for an unread tracked pull request, unless its account must reconnect and never read it",
      () =>
        Effect.gen(function* () {
          const paddock = yield* FakePaddock;
          const autoSettle = yield* AutoSettle.AutoSettle;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* Clock.currentTimeMillis;
          const idleAt = iso(now - 2 * DAY_MS);
          const link = linked(PR_URL, iso(now - 10 * DAY_MS));
          for (const needsReconnect of [false, true]) {
            const userId = yield* signUp({ sidebarAutoSettleAfterDays: 1 });
            yield* rulesOnSince(userId, 3);
            const thread = paddock.add({ ...link }, idleAt, mine(userId));
            yield* sql`
              INSERT INTO github_accounts
                (user_id, github_id, login, scopes, token_ciphertext, needs_reconnect)
              VALUES (${userId}, 1, 'octocat', 'repo', ${new Uint8Array([1])}, ${needsReconnect})
            `;
            yield* sql`
              INSERT INTO github_pull_requests (user_id, session_id, pr_key, agent_id, url)
              VALUES (${userId}, ${thread}, ${prKey(PR_URL)}, 'agt', ${PR_URL})
            `;
            assert.strictEqual(yield* autoSettle.sweepUser(userId), needsReconnect ? 1 : 0);
            paddock.sessions.delete(thread);
          }
        }),
    );

    it.effect(
      "leaves a thread the user placed while the sweep was deciding, and settles the rest",
      () =>
        Effect.gen(function* () {
          const paddock = yield* FakePaddock;
          const autoSettle = yield* AutoSettle.AutoSettle;
          const userId = yield* signUp({ sidebarAutoSettleAfterDays: 1 });
          yield* rulesOnSince(userId, 3);
          const now = yield* Clock.currentTimeMillis;
          const idleAt = iso(now - 2 * DAY_MS);
          const pinnedMeanwhile = paddock.add({}, idleAt, mine(userId));
          const idle = paddock.add({}, idleAt, mine(userId));
          const reading = Promise.withResolvers<void>();
          const answer = Promise.withResolvers<void>();
          paddock.beforeGet.set(pinnedMeanwhile, () => {
            reading.resolve();
            return answer.promise;
          });

          const sweep = yield* Effect.forkChild(autoSettle.sweepUser(userId));
          yield* Effect.promise(() => reading.promise);
          yield* ReadState.record(userId, `agt_${userId}`, pinnedMeanwhile, {
            pinned: true,
            unsettled: true,
          });
          answer.resolve();
          assert.strictEqual(yield* Fiber.join(sweep), 1);
          assert.deepStrictEqual(yield* listOf(userId, pinnedMeanwhile), {
            settledAt: null,
            snoozedUntil: null,
          });
          assert.strictEqual((yield* listOf(userId, idle))?.settledAt, idleAt);
          for (const id of [pinnedMeanwhile, idle]) paddock.sessions.delete(id);
        }),
    );

    it.effect("claims each due user once per sweep interval", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const autoSettle = yield* AutoSettle.AutoSettle;
        const userId = yield* signUp({});
        yield* sql`UPDATE users SET auto_settle_at = 'epoch' WHERE user_id = ${userId}`;
        yield* autoSettle.sweepDue;
        const [first] = yield* sql<{ readonly due: boolean }>`
          SELECT auto_settle_at > now() AS due FROM users WHERE user_id = ${userId}
        `;
        assert.strictEqual(first?.due, true);
      }),
    );
  });
});
