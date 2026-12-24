// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ClientTokenRequest } from "@paddockai/server";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import type { ScheduledTaskSchedule } from "../src/contract/scheduledTasks.ts";
import * as Credentials from "../src/credentials.ts";
import { deriveKey } from "../src/crypto.ts";
import * as Db from "../src/db.ts";
import { ApiError } from "../src/http.ts";
import * as Queue from "../src/queue/queue.ts";
import * as Runner from "../src/scheduledTasks/runner.ts";
import {
  fireMessageId,
  fireTime,
  followingRunAt,
  MISSED_FIXED_TIME_GRACE_MS,
  nextRunAt,
  retryLimit,
  sameSchedule,
  timeZoneOf,
} from "../src/scheduledTasks/schedule.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";
import { seedServer } from "./fakes.ts";

const at = (iso: string) => Date.parse(iso);
const isoOf = (ms: number | null) =>
  ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ms));

describe("schedule times", () => {
  const newYork = timeZoneOf("America/New_York");
  const tokyo = timeZoneOf("Asia/Tokyo");
  const daily = (timeOfDay: string, weekdays?: Array<number>): ScheduledTaskSchedule => ({
    type: "fixed_time",
    timeOfDay,
    ...(weekdays === undefined ? {} : { weekdays }),
  });
  const interval = { type: "interval", everyMs: 300_000 } as const;

  it("counts an interval from the time it is asked after", () => {
    assert.strictEqual(
      nextRunAt(interval, newYork, at("2026-12-15T10:00:00Z")),
      at("2026-12-15T10:05:00Z"),
    );
  });

  it("keeps an interval on its grid after a late run, skipping the times already past", () => {
    const fireAt = at("2026-12-15T10:00:00Z");
    assert.strictEqual(
      followingRunAt(interval, newYork, fireAt, fireAt + 1_000),
      at("2026-12-15T10:05:00Z"),
    );
    assert.strictEqual(
      followingRunAt(interval, newYork, fireAt, at("2026-12-15T10:17:00Z")),
      at("2026-12-15T10:20:00Z"),
    );
    assert.strictEqual(
      followingRunAt(interval, newYork, fireAt, at("2026-12-15T10:20:00Z")),
      at("2026-12-15T10:25:00Z"),
    );
  });

  it("runs a fixed time on the wall clock of the zone, on its weekdays only", () => {
    assert.strictEqual(
      isoOf(nextRunAt(daily("09:00"), tokyo, at("2026-12-15T00:30:00Z"))),
      "2026-12-16T00:00:00.000Z",
    );
    assert.strictEqual(
      isoOf(nextRunAt(daily("09:00"), tokyo, at("2026-12-14T23:30:00Z"))),
      "2026-12-15T00:00:00.000Z",
    );
    // 2026-12-18 is a Friday: the next weekday 09:00 in Tokyo is Monday the 21st.
    assert.strictEqual(
      isoOf(nextRunAt(daily("09:00", [1, 2, 3, 4, 5]), tokyo, at("2026-12-18T01:00:00Z"))),
      "2026-12-21T00:00:00.000Z",
    );
  });

  it("moves a skipped wall time later and runs a repeated one once, at the earlier time", () => {
    assert.strictEqual(
      isoOf(nextRunAt(daily("02:30"), newYork, at("2026-03-08T05:00:00Z"))),
      "2026-03-08T07:30:00.000Z",
    );
    const repeated = nextRunAt(daily("01:30"), newYork, at("2026-11-01T04:00:00Z"));
    assert.strictEqual(isoOf(repeated), "2026-11-01T05:30:00.000Z");
    assert.strictEqual(
      isoOf(nextRunAt(daily("01:30"), newYork, repeated!)),
      "2026-11-02T06:30:00.000Z",
    );
  });

  it("runs a one-time task only while its time is ahead", () => {
    const once = { type: "once", runAt: "2026-12-20T09:00:00+09:00" } as const;
    assert.strictEqual(
      nextRunAt(once, tokyo, at("2026-12-19T00:00:00Z")),
      at("2026-12-20T00:00:00Z"),
    );
    assert.isNull(nextRunAt(once, tokyo, at("2026-12-20T00:00:00Z")));
  });

  it("runs a fixed time up to exactly ten minutes late and skips it a moment later", () => {
    const due = at("2026-12-15T00:00:00Z");
    assert.strictEqual(fireTime(daily("09:00"), tokyo, due, due + MISSED_FIXED_TIME_GRACE_MS), due);
    assert.isNull(fireTime(daily("09:00"), tokyo, due, due + MISSED_FIXED_TIME_GRACE_MS + 1));
    assert.strictEqual(
      fireTime(daily("09:00"), tokyo, due - 24 * 3_600_000, due + 5 * 60_000),
      due,
      "back in time for today's slot after missing yesterday's",
    );
    assert.strictEqual(fireTime(interval, tokyo, due, due + 3_600_000), due);
  });

  it("retries a run until the task's next time, a fixed time only within its grace", () => {
    const fireAt = at("2026-12-15T00:00:00Z");
    assert.strictEqual(retryLimit(interval, tokyo, fireAt), fireAt + 300_000);
    assert.strictEqual(
      retryLimit(daily("09:00"), tokyo, fireAt),
      fireAt + MISSED_FIXED_TIME_GRACE_MS,
    );
    assert.strictEqual(
      retryLimit({ type: "once", runAt: "2026-12-15T00:00:00Z" }, tokyo, fireAt),
      fireAt + 3_600_000,
    );
  });

  it("keeps the next time for an edit that fires at the same times", () => {
    assert.isTrue(sameSchedule(daily("9:00", [5, 1, 1]), daily("09:00", [1, 5])));
    assert.isTrue(sameSchedule(daily("09:00", []), daily("09:00", [0, 1, 2, 3, 4, 5, 6])));
    assert.isFalse(sameSchedule(daily("09:00"), daily("09:30")));
  });

  it("derives one message id per task and time, which another key does not give", () => {
    const key = new Uint8Array(32).fill(1);
    assert.strictEqual(fireMessageId(key, "sct_a", 1000), fireMessageId(key, "sct_a", 1000));
    assert.notStrictEqual(fireMessageId(key, "sct_a", 1000), fireMessageId(key, "sct_a", 2000));
    assert.notStrictEqual(fireMessageId(key, "sct_a", 1000), fireMessageId(key, "sct_b", 1000));
    assert.notStrictEqual(
      fireMessageId(key, "sct_a", 1000),
      fireMessageId(new Uint8Array(32).fill(2), "sct_a", 1000),
    );
  });
});

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PROJECT = `prj_st_${run}`;

interface FakeSession {
  readonly id: string;
  readonly agentId: string;
  readonly creator: string | null;
  deleted: boolean;
  running: boolean;
}

interface Write {
  readonly kind: "create" | "send";
  readonly target: string;
  readonly body: any;
  readonly author: { readonly id: string; readonly name: string | null } | null;
  readonly authorization: string | undefined;
}

const readBody = (req: NodeHttp.IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

const reply = (res: NodeHttp.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const paddockError = (code: string, reason: string | null = null) => ({
  error: { code, message: `${code} by the test`, reason, details: {}, retryable: false },
});

const makeFakePaddock = Effect.gen(function* () {
  const agents = new Map<string, { padcode: boolean; projectId: string }>();
  const sessions = new Map<string, FakeSession>();
  const writes: Array<Write> = [];
  const projects = new Map<string, string>();
  const issued: Array<{
    token: string;
    ownerKey: string | undefined;
    projectId: string;
    body: ClientTokenRequest;
  }> = [];
  const messageIds = new Set<string>();
  const state = {
    failNext: null as { status: number; code: string; reason?: string } | null,
    gate: null as Promise<void> | null,
    entered: () => {},
    signedOut: new Set<string>(),
    unavailableAgent: null as string | null,
  };

  const view = (session: FakeSession) => ({
    id: session.id,
    agentId: session.agentId,
    externalId: null,
    harness: "claude-code",
    cwd: null,
    metadata: {},
    createdAt: "2026-12-15T00:00:00.000Z",
    deleted: session.deleted,
    summary: {
      running: session.running,
      lastTurn: { id: "trn_1", state: session.running ? "running" : "completed" },
      queued: 0,
      pendingQuestions: [],
      background: { threads: [], tasks: [] },
    },
  });

  const handler = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const [root, id, sub] = url.pathname.split("/").filter(Boolean).slice(1);
    const method = req.method ?? "GET";
    const header = req.headers["paddock-author"];
    const author = typeof header === "string" ? (JSON.parse(header) as Write["author"]) : null;
    const authorization = req.headers.authorization;
    const write = method === "POST" ? JSON.parse((await readBody(req)) || "{}") : null;
    if (root === "projects" && id && sub === "tokens" && write !== null) {
      const token = `pdk_at_${issued.length}`;
      issued.push({ token, ownerKey: authorization, projectId: id, body: write });
      return reply(res, 200, {
        ...write,
        session: write.session ?? null,
        agents: write.agents ?? [sessions.get(write.session)?.agentId],
        projectId: id,
        token,
      });
    }
    if (write !== null && state.failNext !== null) {
      const failure = state.failNext;
      state.failNext = null;
      return reply(res, failure.status, paddockError(failure.code, failure.reason ?? null));
    }
    if (root === "agents" && id !== undefined) {
      const agent = agents.get(id);
      if (agent === undefined) return reply(res, 404, paddockError("not_found"));
      if (sub === undefined) {
        if (id === state.unavailableAgent) return reply(res, 503, paddockError("unavailable"));
        return reply(res, 200, {
          id,
          projectId: agent.projectId,
          metadata: agent.padcode ? { app: "padcode" } : {},
        });
      }
      if (sub === "sessions" && write !== null) {
        writes.push({ kind: "create", target: id, body: write, author, authorization });
        if (state.gate !== null) {
          state.entered();
          await state.gate;
        }
        const existing = sessions.get(`ses_${write.externalId}`);
        if (existing !== undefined)
          return reply(res, 200, { session: view(existing), created: false });
        const session: FakeSession = {
          id: `ses_${write.externalId}`,
          agentId: id,
          creator:
            author?.id ??
            issued.find(({ token }) => authorization === `Bearer ${token}`)?.body.author.id ??
            null,
          deleted: false,
          running: false,
        };
        sessions.set(session.id, session);
        messageIds.add(write.message.messageId);
        return reply(res, 200, { session: view(session), created: true });
      }
    }
    const session = root === "sessions" && id !== undefined ? sessions.get(id) : undefined;
    if (session === undefined || session.deleted) return reply(res, 404, paddockError("not_found"));
    if (sub === undefined && method === "GET") return reply(res, 200, view(session));
    if (sub === "history" && method === "GET") {
      return reply(res, 200, {
        turns: [{ ...view(session).summary.lastTurn, threadId: "main", index: 1 }],
        nextCursor: null,
      });
    }
    if (sub === "events") {
      return reply(res, 200, {
        data: [
          {
            type: "session.lifecycle.created",
            agentId: session.agentId,
            sessionId: session.id,
            threadId: null,
            turnId: null,
            actor:
              session.creator === null
                ? { kind: "agent", id: session.agentId, name: null }
                : { kind: "user", id: session.creator, name: null },
            cause: null,
            occurredAt: "2026-12-15T00:00:00.000Z",
            recordedAt: "2026-12-15T00:00:00.000Z",
            data: {},
          },
        ],
        nextCursor: null,
      });
    }
    if (sub === "messages" && write !== null) {
      writes.push({ kind: "send", target: session.id, body: write, author, authorization });
      if (messageIds.has(write.message.messageId)) {
        return reply(res, 409, paddockError("conflict", "message_id_exists"));
      }
      messageIds.add(write.message.messageId);
      return reply(res, 200, { messageId: write.message.messageId, sessionId: session.id });
    }
    return reply(res, 404, paddockError("not_found"));
  };

  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const created = NodeHttp.createServer((req, res) => void handler(req, res));
          created.listen(0, "127.0.0.1", () => resolve(created));
        }),
    ),
    (created) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            created.closeAllConnections();
            created.close(() => resolve());
          }),
      ),
  );
  const addAgent = (projectId = PROJECT) => {
    const id = `agt_${NodeCrypto.randomBytes(8).toString("hex")}`;
    agents.set(id, { padcode: true, projectId });
    return id;
  };
  const addSession = (agentId: string, creator: string | null, sessionId?: string) => {
    const id = sessionId ?? `ses_${NodeCrypto.randomBytes(8).toString("hex")}`;
    sessions.set(id, { id, agentId, creator, deleted: false, running: false });
    return id;
  };
  return {
    url: `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`,
    agents,
    sessions,
    writes,
    projects,
    issued,
    messageIds,
    state,
    addAgent,
    addSession,
  };
});

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/scheduledTasks.test/FakePaddock",
) {}

const layerApp = HttpRouter.serve(Server.layerRoutes).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(
    Layer.effect(Credentials.PaddockCredentials)(
      Effect.map(FakePaddock, (fake) =>
        Credentials.PaddockCredentials.of({
          forUser: (userId) =>
            fake.state.signedOut.has(userId)
              ? Effect.fail(
                  new ApiError({
                    status: 409,
                    code: "no_paddock_credential",
                    message: "Sign in again",
                  }),
                )
              : Effect.succeed({
                  baseUrl: fake.url,
                  projectId: fake.projects.get(userId) ?? PROJECT,
                  credential: async () => `pdk_sk_${userId}`,
                }),
        }),
      ),
    ),
  ),
  Layer.provideMerge(Db.layer),
  Layer.provideMerge(ApiConfig.layer),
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
  Layer.provideMerge(Layer.effect(FakePaddock)(makeFakePaddock)),
  Layer.provide(NodeServices.layer),
);

let users = 0;
const signIn = Effect.gen(function* () {
  const userId = `st_user_${run}_${++users}`;
  yield* Store.bindUser({ userId, email: null, projectId: PROJECT });
  const token = yield* Store.createSession({ userId, kind: "app" });
  return { userId, token };
});

const sharedSession = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fake = yield* FakePaddock;
  const owner = yield* signIn;
  const agentId = yield* seedServer(owner.userId, fake.addAgent());
  const sessionId = fake.addSession(agentId, owner.userId);
  const userId = `st_member_${run}_${++users}`;
  const email = `${userId}@example.org`;
  const projectId = `prj_${userId}`;
  fake.projects.set(userId, projectId);
  yield* Store.bindUser({ userId, email, projectId });
  const token = yield* Store.createSession({ userId, kind: "app" });
  yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${agentId}, ${userId})`;
  yield* sql`INSERT INTO stream_cursors (user_id, session_id, agent_id, seq)
    VALUES (${owner.userId}, ${sessionId}, ${agentId}, 1)`;
  return { owner, member: { userId, token, email, projectId }, agentId, sessionId };
});

const request = (
  token: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
) =>
  Effect.gen(function* () {
    const base = HttpClientRequest.make(method)(path).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
    );
    const response = yield* HttpClient.execute(
      body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(base, body),
    );
    const text = yield* response.text;
    return { status: response.status, body: text ? (JSON.parse(text) as any) : undefined };
  });

const taskInput = (agentId: string, overrides: Record<string, unknown> = {}) => ({
  agentId,
  cwd: "reports",
  sessionId: null,
  title: "Morning report",
  prompt: "Summarize yesterday's pull requests.",
  enabled: true,
  schedule: { type: "interval", everyMs: 300_000 },
  newSession: { config: { model: "claude-opus-5-5", permissionMode: "bypass" } },
  timeZone: "Asia/Tokyo",
  ...overrides,
});

const runDueFor = (...userIds: Array<string>) => Runner.runDue({ users: userIds });

/** The wall clock of `zone` at `at` as a fixed time's "HH:MM". */
const wallClock = (zone: string, at: number) => {
  const { hour, minute } = DateTime.toParts(DateTime.makeZonedUnsafe(at, { timeZone: zone }));
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
};

const makeDue = (taskId: string, ago = "1 minute") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE scheduled_tasks SET next_run_at = now() - ${ago}::interval
      WHERE task_id = ${taskId}
    `;
  });

const dueAt = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly due: Date }>`
      SELECT next_run_at AS due FROM scheduled_tasks WHERE task_id = ${taskId}
    `;
    return row!.due.getTime();
  });

const taskRow = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      readonly attempts: number;
      readonly failures: number;
      readonly retry_at: Date | null;
      readonly enabled: boolean;
      readonly claim: string | null;
      readonly claimed_until: Date | null;
      readonly last_run_status: string;
      readonly last_run_error: string | null;
      readonly next_run_at: Date | null;
    }>`
      SELECT attempts, failures, retry_at, enabled, claim, claimed_until, last_run_status,
        last_run_error, next_run_at
      FROM scheduled_tasks WHERE task_id = ${taskId}
    `;
    return row;
  });

const messageKey = Effect.map(ApiConfig.ApiConfig, (config) =>
  deriveKey(Redacted.value(config.voiceKeySecret), "padcode-scheduled-task-message"),
);

const userEvents = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly event: { type: string; [key: string]: any } }>`
      SELECT event FROM user_events WHERE user_id = ${userId} ORDER BY seq
    `;
    return rows.map(({ event }) => event);
  });

/** Holds the next creates until `open`; `entered` settles once one reached the fake. */
const holdCreates = (fake: Effect.Success<typeof makeFakePaddock>) => {
  let release = () => {};
  fake.state.gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    fake.state.entered = resolve;
  });
  return {
    entered: Effect.promise(() => entered),
    open: () => {
      fake.state.gate = null;
      release();
    },
  };
};

describe("scheduled tasks", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("creates, lists, edits, pauses and deletes only the user's own tasks", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const other = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());

        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        assert.strictEqual(created.status, 200);
        assert.match(created.body.id, /^sct_/);
        assert.strictEqual(created.body.lastRunStatus, "never");
        const now = yield* Clock.currentTimeMillis;
        assert.isTrue(Math.abs(Date.parse(created.body.nextRunAt) - (now + 300_000)) < 10_000);

        const listed = yield* request(owner.token, "GET", "/scheduled-tasks");
        assert.deepStrictEqual(
          listed.body.tasks.map((task: { id: string }) => task.id),
          [created.body.id],
        );
        assert.deepStrictEqual((yield* request(other.token, "GET", "/scheduled-tasks")).body, {
          tasks: [],
          timeZone: null,
        });

        const path = `/scheduled-tasks/${created.body.id}`;
        for (const [method, body] of [
          ["PUT", taskInput(yield* seedServer(other.userId, fake.addAgent()), { title: "Taken" })],
          ["PATCH", { enabled: false }],
          ["POST", undefined],
          ["DELETE", undefined],
        ] as const) {
          const foreign = yield* request(
            other.token,
            method,
            method === "POST" ? `${path}/run` : path,
            body,
          );
          assert.strictEqual(foreign.status, 404, `${method} by another user`);
        }
        assert.deepStrictEqual(fake.writes, [], "another user's run now sent nothing");

        const renamed = yield* request(
          owner.token,
          "PUT",
          path,
          taskInput(agentId, { title: "Daily report" }),
        );
        assert.strictEqual(renamed.body.title, "Daily report");
        assert.strictEqual(renamed.body.nextRunAt, created.body.nextRunAt);
        const paused = yield* request(owner.token, "PATCH", path, { enabled: false });
        assert.isFalse(paused.body.enabled);
        assert.isNull(paused.body.nextRunAt);
        assert.strictEqual((yield* request(owner.token, "DELETE", path)).status, 204);

        assert.deepStrictEqual(
          (yield* userEvents(owner.userId)).map((event) => [event.type, event.list.tasks.length]),
          [
            ["scheduledTasks.changed", 1],
            ["scheduledTasks.changed", 1],
            ["scheduledTasks.changed", 1],
            ["scheduledTasks.changed", 0],
          ],
        );
      }),
    );

    it.effect(
      "allows other creators' sessions but refuses mismatched servers and invalid input",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const owner = yield* signIn;
          const agentId = yield* seedServer(owner.userId, fake.addAgent());
          const save = (overrides: Record<string, unknown>) =>
            request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId, overrides));
          for (const sessionId of [
            fake.addSession(agentId, "someone_else"),
            fake.addSession(agentId, null),
          ]) {
            assert.strictEqual((yield* save({ sessionId })).status, 200);
          }
          const elsewhere = yield* save({
            sessionId: fake.addSession(
              yield* seedServer(owner.userId, fake.addAgent()),
              owner.userId,
            ),
          });
          assert.strictEqual(elsewhere.status, 422);
          assert.strictEqual(elsewhere.body.error.code, "invalid_request");
          assert.strictEqual(
            (yield* request(owner.token, "POST", "/scheduled-tasks", taskInput("agt_missing")))
              .status,
            422,
          );
          assert.strictEqual((yield* save({ prompt: "x".repeat(32 * 1024 + 1) })).status, 400);
          assert.strictEqual((yield* save({ prompt: "x".repeat(70 * 1024) })).status, 400);
          assert.strictEqual(
            (yield* save({ schedule: { type: "webhook", signature: null } })).status,
            400,
          );
          assert.strictEqual(
            (yield* save({ schedule: { type: "interval", everyMs: 30_000 } })).status,
            400,
          );
          assert.strictEqual(
            (yield* save({ schedule: { type: "once", runAt: "2020-01-01T00:00:00Z" } })).status,
            422,
          );
          assert.strictEqual((yield* save({ timeZone: "Mars/Olympus" })).status, 422);
        }),
    );

    it.effect(
      "runs a member's own tasks on a shared server, including queued and new sessions",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const { owner, member, agentId, sessionId } = yield* sharedSession;
          const save = (target: string | null) =>
            request(
              member.token,
              "POST",
              "/scheduled-tasks",
              taskInput(agentId, { sessionId: target }),
            );
          const bound = yield* save(sessionId);
          const create = yield* save(null);
          assert.strictEqual(bound.status, 200);
          assert.strictEqual(create.status, 200);
          const path = `/scheduled-tasks/${bound.body.id}`;
          assert.deepStrictEqual(
            (yield* request(owner.token, "GET", "/scheduled-tasks")).body.tasks,
            [],
          );
          assert.strictEqual((yield* request(owner.token, "POST", `${path}/run`)).status, 404);
          assert.strictEqual(
            (yield* request(owner.token, "PATCH", path, { enabled: false })).status,
            404,
          );
          assert.strictEqual(
            (yield* request(member.token, "POST", `${path}/run`)).body.lastRunStatus,
            "succeeded",
          );
          fake.sessions.get(sessionId)!.running = true;
          yield* makeDue(bound.body.id);
          const messageId = fireMessageId(
            yield* messageKey,
            bound.body.id,
            yield* dueAt(bound.body.id),
          );
          yield* makeDue(create.body.id);
          yield* runDueFor(member.userId);
          assert.strictEqual(
            (yield* Queue.read(member.userId, sessionId)).messages[0]!.messageId,
            messageId,
          );
          assert.deepStrictEqual((yield* Queue.read(owner.userId, sessionId)).messages, []);
          fake.sessions.get(sessionId)!.running = false;
          yield* Queue.dispatch(member.userId, sessionId);
          const writes = fake.writes.filter(
            ({ target }) => target === sessionId || target === agentId,
          );
          assert.deepStrictEqual(
            writes.map(({ target }) => target),
            [sessionId, agentId, sessionId],
          );
          assert.strictEqual(writes[2]!.body.message.messageId, messageId);
          for (const write of writes) {
            const mint = fake.issued.find(
              ({ token }) => write.authorization === `Bearer ${token}`,
            )!;
            assert.strictEqual(mint.ownerKey, `Bearer pdk_sk_${owner.userId}`);
            assert.strictEqual(mint.projectId, PROJECT);
            assert.deepStrictEqual(mint.body.author, { id: member.userId, name: member.email });
            assert.isNull(write.author);
            if (write.kind === "create") assert.deepStrictEqual(mint.body.agents, [agentId]);
            else assert.strictEqual(mint.body.session, sessionId);
          }
        }),
    );

    it.effect("lists healthy queues and tasks while a joined server is unavailable", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { member, agentId, sessionId } = yield* sharedSession;
        const ownAgent = yield* seedServer(member.userId, fake.addAgent(member.projectId));
        const ownSession = fake.addSession(ownAgent, member.userId);
        for (const [agent, session] of [
          [ownAgent, ownSession],
          [agentId, sessionId],
        ] as const) {
          fake.sessions.get(session)!.running = true;
          const task = yield* request(
            member.token,
            "POST",
            "/scheduled-tasks",
            taskInput(agent, { sessionId: session }),
          );
          yield* makeDue(task.body.id);
        }
        yield* runDueFor(member.userId);
        const lists = Effect.all([
          request(member.token, "GET", "/queue"),
          request(member.token, "GET", "/scheduled-tasks"),
        ]);
        const before = yield* lists;
        assert.lengthOf(before[0].body.queues, 2);
        assert.lengthOf(before[1].body.tasks, 2);

        fake.state.unavailableAgent = agentId;
        const partial = yield* lists;
        const single = yield* request(member.token, "GET", `/queue/${sessionId}`);
        fake.state.unavailableAgent = null;
        assert.deepStrictEqual(
          partial.map((response) => response.status),
          [200, 200],
        );
        assert.deepStrictEqual(
          partial[0].body.queues.map((queue: { sessionId: string }) => queue.sessionId),
          [ownSession],
        );
        assert.deepStrictEqual(
          partial[1].body.tasks.map((task: { sessionId: string }) => task.sessionId),
          [ownSession],
        );
        assert.strictEqual(single.status, 503);
        assert.strictEqual(single.body.error.code, "server_unavailable");
        assert.deepStrictEqual(yield* lists, before);

        fake.state.unavailableAgent = ownAgent;
        const errors = yield* lists;
        fake.state.unavailableAgent = null;
        for (const response of errors) {
          assert.strictEqual(response.status, 503);
          assert.strictEqual(response.body.error.code, "unavailable");
        }
      }),
    );

    it.effect("rechecks the saved target on reads, manual runs and background retries", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { owner, member, agentId, sessionId } = yield* sharedSession;
        const bound = yield* request(
          member.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { sessionId }),
        );
        const create = yield* request(member.token, "POST", "/scheduled-tasks", taskInput(agentId));
        const path = `/scheduled-tasks/${bound.body.id}`;
        yield* makeDue(bound.body.id);
        yield* makeDue(create.body.id);
        fake.state.signedOut.add(owner.userId);
        yield* runDueFor(member.userId);
        assert.strictEqual((yield* request(member.token, "POST", `${path}/run`)).status, 503);
        fake.state.signedOut.delete(owner.userId);
        for (const id of [bound.body.id, create.body.id]) {
          const waiting = yield* taskRow(id);
          assert.isTrue(waiting!.enabled);
          assert.isNotNull(waiting!.retry_at);
          assert.strictEqual(waiting!.attempts, 1);
        }
        assert.lengthOf((yield* request(member.token, "GET", "/scheduled-tasks")).body.tasks, 2);
        yield* sql`DELETE FROM server_members WHERE agent_id = ${agentId} AND user_id = ${member.userId}`;
        assert.deepStrictEqual(
          (yield* request(member.token, "GET", "/scheduled-tasks")).body.tasks,
          [],
        );
        for (const [method, url, body] of [
          ["POST", `${path}/run`],
          ["POST", `/scheduled-tasks/${create.body.id}/run`],
          ["PATCH", path, { enabled: false }],
          ["DELETE", path],
        ] as const) {
          assert.strictEqual((yield* request(member.token, method, url, body)).status, 404);
        }
        const events = (yield* userEvents(member.userId)).length;
        yield* sql`UPDATE scheduled_tasks SET retry_at = now() WHERE user_id = ${member.userId}`;
        yield* runDueFor(member.userId);
        assert.isFalse((yield* taskRow(create.body.id))!.enabled);
        assert.deepStrictEqual(
          fake.issued.filter(({ body }) => body.author.id === member.userId),
          [],
        );
        assert.deepStrictEqual(
          fake.writes.filter(({ target }) => target === sessionId || target === agentId),
          [],
        );
        for (const event of (yield* userEvents(member.userId)).slice(events)) {
          assert.deepStrictEqual(event.list.tasks, []);
        }
      }),
    );

    it.effect("never routes an old task to a session on another accessible server", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const sessionId = fake.addSession(agentId, owner.userId);
        const task = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { sessionId }),
        );
        fake.addSession(yield* seedServer(owner.userId, fake.addAgent()), owner.userId, sessionId);
        assert.deepStrictEqual(
          (yield* request(owner.token, "GET", "/scheduled-tasks")).body.tasks,
          [],
        );
        assert.strictEqual(
          (yield* request(owner.token, "POST", `/scheduled-tasks/${task.body.id}/run`)).status,
          404,
        );
        yield* makeDue(task.body.id);
        yield* runDueFor(owner.userId);
        assert.deepStrictEqual(
          fake.writes.filter(({ target }) => target === sessionId),
          [],
        );
      }),
    );

    it.effect("runs fixed times in the zone of the device that last saved one", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const daily = { type: "fixed_time", timeOfDay: "09:00" };
        const tokyo = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { schedule: daily, timeZone: "Asia/Tokyo" }),
        );
        assert.match(tokyo.body.nextRunAt, /T00:00:00\.000Z$/);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE scheduled_tasks SET claim = 'running', claimed_until = now() + interval '1 minute'
          WHERE task_id = ${tokyo.body.id}
        `;
        yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { timeZone: "Europe/London" }),
        );
        assert.strictEqual(
          (yield* request(owner.token, "GET", "/scheduled-tasks")).body.timeZone,
          "Asia/Tokyo",
          "an interval task leaves the zone alone",
        );
        yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { schedule: daily, timeZone: "Asia/Kolkata" }),
        );
        const listed = yield* request(owner.token, "GET", "/scheduled-tasks");
        assert.strictEqual(listed.body.timeZone, "Asia/Kolkata");
        const moved = listed.body.tasks.find((task: { id: string }) => task.id === tokyo.body.id);
        assert.match(moved.nextRunAt, /T03:30:00\.000Z$/, "09:00 in Kolkata, which has no DST");
        assert.isNull((yield* taskRow(tokyo.body.id))!.claim, "a zone move ends the claim");
      }),
    );

    it.effect("starts a new thread as the user with an id only the server can tell", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        yield* makeDue(created.body.id);
        const due = yield* dueAt(created.body.id);
        yield* runDueFor(owner.userId);

        const [write] = fake.writes.filter((each) => each.target === agentId);
        assert.deepStrictEqual(write!.author, { id: owner.userId, name: null });
        assert.strictEqual(write!.body.cwd, "reports");
        assert.deepStrictEqual(write!.body.config, {
          model: "claude-opus-5-5",
          permissionMode: "bypass",
        });
        assert.deepStrictEqual(write!.body.metadata, { title: "Morning report" });
        const messageId = fireMessageId(yield* messageKey, created.body.id, due);
        assert.strictEqual(write!.body.message.messageId, messageId);
        assert.strictEqual(write!.body.externalId, messageId);
        assert.deepStrictEqual(write!.body.message.metadata, { scheduledTask: created.body.id });
        const row = yield* taskRow(created.body.id);
        assert.strictEqual(row!.last_run_status, "succeeded");
        assert.strictEqual(row!.next_run_at!.getTime(), due + 300_000);

        const ran = (yield* userEvents(owner.userId)).at(-1)!;
        assert.strictEqual(ran.type, "scheduledTasks.run");
        assert.deepStrictEqual(Object.keys(ran.run).toSorted(), [
          "enabled",
          "id",
          "lastRunAt",
          "lastRunError",
          "lastRunStatus",
          "nextRunAt",
        ]);
      }),
    );

    it.effect("leaves a task another runner holds in a transaction to that runner", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        yield* makeDue(created.body.id);
        const sql = yield* SqlClient.SqlClient;
        const locked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT 1 FROM scheduled_tasks WHERE task_id = ${created.body.id} FOR UPDATE`;
              yield* Deferred.succeed(locked, undefined);
              yield* Deferred.await(release);
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(locked);
        yield* runDueFor(owner.userId).pipe(Effect.timeout("5 seconds"));
        assert.deepStrictEqual(
          fake.writes.filter((each) => each.target === agentId),
          [],
        );
        assert.isNull((yield* taskRow(created.body.id))!.claim);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);

        yield* Effect.all([runDueFor(owner.userId), runDueFor(owner.userId)], {
          concurrency: 2,
        });
        assert.strictEqual(fake.writes.filter((each) => each.target === agentId).length, 1);
      }),
    );

    it.effect("retries a transient failure with the same message until the next time", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        const sql = yield* SqlClient.SqlClient;
        yield* makeDue(created.body.id);
        const due = yield* dueAt(created.body.id);
        fake.state.failNext = { status: 503, code: "unavailable" };
        yield* runDueFor(owner.userId);
        const retrying = yield* taskRow(created.body.id);
        assert.strictEqual(retrying!.attempts, 1);
        assert.isNotNull(retrying!.retry_at);
        assert.strictEqual(retrying!.last_run_status, "never");

        yield* sql`UPDATE scheduled_tasks SET retry_at = now() WHERE task_id = ${created.body.id}`;
        yield* runDueFor(owner.userId);
        const messageId = fireMessageId(yield* messageKey, created.body.id, due);
        assert.deepStrictEqual(
          fake.writes
            .filter((each) => each.target === agentId)
            .map((each) => each.body.message.messageId),
          [messageId],
        );
        assert.strictEqual((yield* taskRow(created.body.id))!.last_run_status, "succeeded");

        yield* makeDue(created.body.id);
        yield* sql`UPDATE scheduled_tasks SET attempts = 4 WHERE task_id = ${created.body.id}`;
        fake.state.failNext = { status: 503, code: "unavailable" };
        yield* runDueFor(owner.userId);
        const exhausted = yield* taskRow(created.body.id);
        assert.strictEqual(exhausted!.last_run_status, "failed", "8 minutes is past the interval");
        assert.strictEqual(exhausted!.last_run_error, "unavailable by the test");
        assert.strictEqual(exhausted!.attempts, 0);

        yield* makeDue(created.body.id, "6 minutes");
        yield* sql`
          UPDATE scheduled_tasks SET attempts = 1, retry_at = now() - interval '1 second'
          WHERE task_id = ${created.body.id}
        `;
        const before = fake.writes.length;
        yield* runDueFor(owner.userId);
        assert.strictEqual(fake.writes.length, before, "a retry past its limit does not send");
        assert.strictEqual(
          (yield* taskRow(created.body.id))!.last_run_error,
          "Paddock did not take the message before the task's next time.",
        );

        yield* makeDue(created.body.id);
        fake.state.failNext = { status: 400, code: "invalid_request" };
        yield* runDueFor(owner.userId);
        const failed = yield* taskRow(created.body.id);
        assert.strictEqual(failed!.last_run_status, "failed");
        assert.strictEqual(failed!.last_run_error, "invalid_request by the test");
        assert.strictEqual(failed!.failures, 1);
      }),
    );

    it.effect("redoes a run whose claim lapsed with the same message, as one thread", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        yield* makeDue(created.body.id);
        const due = yield* dueAt(created.body.id);
        yield* runDueFor(owner.userId);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE scheduled_tasks SET next_run_at = ${isoOf(due)}::timestamptz,
            last_run_status = 'never'
          WHERE task_id = ${created.body.id}
        `;
        yield* runDueFor(owner.userId);
        const creates = fake.writes.filter((each) => each.target === agentId);
        assert.strictEqual(creates.length, 2);
        assert.strictEqual(creates[0]!.body.externalId, creates[1]!.body.externalId);
        assert.strictEqual(
          [...fake.sessions.values()].filter((each) => each.agentId === agentId).length,
          1,
        );
        assert.strictEqual((yield* taskRow(created.body.id))!.last_run_status, "succeeded");
      }),
    );

    it.effect("refuses a thread the external id names that someone else started", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        yield* makeDue(created.body.id);
        const messageId = fireMessageId(
          yield* messageKey,
          created.body.id,
          yield* dueAt(created.body.id),
        );
        fake.addSession(agentId, "intruder", `ses_${messageId}`);
        yield* runDueFor(owner.userId);
        const row = yield* taskRow(created.body.id);
        assert.strictEqual(row!.last_run_status, "failed");
        assert.strictEqual(
          row!.last_run_error,
          "Paddock answered with a thread someone else started.",
        );
      }),
    );

    it.effect("queues a run behind a busy thread's turn and skips times while it waits", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const sessionId = fake.addSession(agentId, owner.userId);
        const created = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { sessionId }),
        );
        fake.sessions.get(sessionId)!.running = true;
        yield* makeDue(created.body.id);
        const due = yield* dueAt(created.body.id);
        yield* runDueFor(owner.userId);
        assert.deepStrictEqual(
          fake.writes.filter((each) => each.target === sessionId),
          [],
        );
        const sql = yield* SqlClient.SqlClient;
        const queued = yield* sql<{ readonly message_id: string; readonly metadata: unknown }>`
          SELECT message_id, metadata FROM queued_messages WHERE session_id = ${sessionId}
        `;
        assert.deepStrictEqual(queued, [
          {
            message_id: fireMessageId(yield* messageKey, created.body.id, due),
            metadata: { scheduledTask: created.body.id },
          },
        ]);
        assert.strictEqual((yield* taskRow(created.body.id))!.last_run_status, "succeeded");

        yield* makeDue(created.body.id);
        yield* runDueFor(owner.userId);
        assert.strictEqual(
          (yield* sql`SELECT 1 FROM queued_messages WHERE session_id = ${sessionId}`).length,
          1,
          "a time while the last one waits is skipped",
        );

        yield* sql`UPDATE queue_sessions SET held = true WHERE session_id = ${sessionId}`;
        yield* makeDue(created.body.id);
        yield* runDueFor(owner.userId);
        assert.strictEqual(
          (yield* taskRow(created.body.id))!.last_run_error,
          "A previous run is held in the thread's queue. Resume or remove it to run this task again.",
        );

        yield* sql`DELETE FROM queue_sessions WHERE session_id = ${sessionId}`;
        fake.sessions.get(sessionId)!.running = false;
        yield* makeDue(created.body.id);
        yield* runDueFor(owner.userId);
        const sent = fake.writes.filter((each) => each.target === sessionId);
        assert.strictEqual(sent.length, 1, "an idle thread gets the message now");
        assert.deepStrictEqual(sent[0]!.author, { id: owner.userId, name: null });
      }),
    );

    it.effect("counts a message Paddock already has as sent", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const sessionId = fake.addSession(agentId, owner.userId);
        const created = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { sessionId }),
        );
        yield* makeDue(created.body.id);
        fake.messageIds.add(
          fireMessageId(yield* messageKey, created.body.id, yield* dueAt(created.body.id)),
        );
        yield* runDueFor(owner.userId);
        assert.strictEqual(fake.writes.filter((each) => each.target === sessionId).length, 1);
        assert.strictEqual((yield* taskRow(created.body.id))!.last_run_status, "succeeded");
      }),
    );

    it.effect("drops a deleted thread's tasks and pauses tasks whose agent left", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const kept = fake.addSession(agentId, owner.userId);
        const doomed = fake.addSession(agentId, owner.userId);
        const save = (overrides: Record<string, unknown>) =>
          request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId, overrides));
        const bound = yield* save({ sessionId: doomed });
        const watched = yield* save({ sessionId: kept });
        fake.sessions.get(doomed)!.deleted = true;
        yield* makeDue(bound.body.id);
        yield* runDueFor(owner.userId);
        assert.isUndefined(yield* taskRow(bound.body.id));
        yield* Runner.dropThreadTasks(owner.userId, kept);
        assert.isUndefined(yield* taskRow(watched.body.id));

        const gone = yield* save({});
        fake.agents.delete(agentId);
        yield* makeDue(gone.body.id);
        yield* runDueFor(owner.userId);
        const paused = yield* taskRow(gone.body.id);
        assert.isFalse(paused!.enabled);
        assert.strictEqual(paused!.last_run_error, "The agent no longer exists.");

        const unmarked = yield* seedServer(owner.userId, fake.addAgent());
        const detached = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(unmarked),
        );
        fake.agents.get(unmarked)!.padcode = false;
        yield* makeDue(detached.body.id);
        yield* runDueFor(owner.userId);
        assert.isFalse((yield* taskRow(detached.body.id))!.enabled);
        assert.deepStrictEqual(
          fake.writes.filter((write) => write.target === unmarked),
          [],
        );

        const otherAgent = yield* seedServer(owner.userId, fake.addAgent());
        const left = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(otherAgent));
        yield* Runner.pauseLeftAgents(
          owner.userId,
          new Set([yield* seedServer(owner.userId, fake.addAgent())]),
        );
        const leftRow = yield* taskRow(left.body.id);
        assert.isFalse(leftRow!.enabled);
        assert.strictEqual(
          leftRow!.last_run_error,
          "The agent is no longer one of your Padcode agents.",
        );
      }),
    );

    it.effect("pauses a task after three permanent send failures in a row", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        for (const expected of [true, true, false]) {
          fake.state.failNext = { status: 400, code: "invalid_request" };
          yield* makeDue(created.body.id);
          yield* runDueFor(owner.userId);
          assert.strictEqual((yield* taskRow(created.body.id))!.enabled, expected);
        }
        assert.deepStrictEqual(
          fake.writes.filter((each) => each.target === agentId),
          [],
        );
      }),
    );

    it.effect("waits while signed out, catches up once, and names why a time was missed", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const sql = yield* SqlClient.SqlClient;
        const interval = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId),
        );
        yield* sql`UPDATE users SET signed_out_at = now() WHERE user_id = ${owner.userId}`;
        yield* makeDue(interval.body.id, "50 minutes");
        const due = yield* dueAt(interval.body.id);
        yield* runDueFor(owner.userId);
        assert.strictEqual((yield* taskRow(interval.body.id))!.last_run_status, "never");
        const [parked] = yield* sql<{ readonly waiting_sign_in: boolean }>`
          SELECT waiting_sign_in FROM scheduled_tasks WHERE task_id = ${interval.body.id}
        `;
        assert.isTrue(parked!.waiting_sign_in);

        // Two hours from now in Tokyo, so no slot of it is still within the 10-minute grace.
        const timeOfDay = wallClock("Asia/Tokyo", (yield* Clock.currentTimeMillis) + 2 * 3_600_000);
        const daily = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { schedule: { type: "fixed_time", timeOfDay } }),
        );
        yield* makeDue(daily.body.id, "2 days");
        yield* runDueFor(owner.userId);
        yield* sql`UPDATE users SET signed_out_at = NULL WHERE user_id = ${owner.userId}`;
        yield* runDueFor(owner.userId);
        assert.strictEqual(
          fake.writes.filter((each) => each.target === agentId).length,
          1,
          "ten missed intervals run once",
        );
        const caughtUp = yield* taskRow(interval.body.id);
        assert.strictEqual(caughtUp!.last_run_status, "succeeded");
        const now = yield* Clock.currentTimeMillis;
        assert.strictEqual((caughtUp!.next_run_at!.getTime() - due) % 300_000, 0);
        assert.isTrue(caughtUp!.next_run_at!.getTime() > now);
        assert.strictEqual(
          (yield* taskRow(daily.body.id))!.last_run_error,
          "Missed a scheduled run because you were signed out at that time.",
        );

        yield* sql`UPDATE scheduled_tasks SET resumed_at = NULL WHERE task_id = ${daily.body.id}`;
        yield* sql`
          UPDATE scheduled_task_runner SET scanned_at = now() - interval '5 minutes'
        `;
        yield* makeDue(daily.body.id, "2 days");
        yield* runDueFor(owner.userId);
        assert.strictEqual(
          (yield* taskRow(daily.body.id))!.last_run_error,
          "Missed a scheduled run because Padcode was not running at that time.",
        );

        yield* sql`UPDATE scheduled_task_runner SET alive_since = now() - interval '3 days'`;
        yield* makeDue(daily.body.id, "2 days");
        yield* runDueFor(owner.userId);
        assert.strictEqual(
          (yield* taskRow(daily.body.id))!.last_run_error,
          "Missed a scheduled run because Padcode was more than 10 minutes behind.",
        );
        assert.strictEqual(fake.writes.filter((each) => each.target === agentId).length, 1);
      }),
    );

    it.effect("puts a run off without spending it when the user's credential is refused", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const created = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, {
            schedule: { type: "once", runAt: isoOf((yield* Clock.currentTimeMillis) + 3_600_000) },
          }),
        );
        yield* makeDue(created.body.id);
        const due = yield* dueAt(created.body.id);
        fake.state.signedOut.add(owner.userId);
        yield* runDueFor(owner.userId);
        const putOff = yield* taskRow(created.body.id);
        assert.strictEqual(putOff!.next_run_at!.getTime(), due);
        assert.strictEqual(putOff!.attempts, 0);
        assert.strictEqual(putOff!.last_run_status, "never");
        assert.isNull(putOff!.claim);
        assert.isTrue(putOff!.claimed_until!.getTime() > (yield* Clock.currentTimeMillis));

        fake.state.signedOut.delete(owner.userId);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE scheduled_tasks SET claimed_until = NULL WHERE task_id = ${created.body.id}`;
        yield* runDueFor(owner.userId);
        assert.isUndefined(yield* taskRow(created.body.id), "the one-time task ran, then went");
      }),
    );

    it.effect("drops a run's write-back once an edit or an interruption ends its claim", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        const creates = () => fake.writes.filter((each) => each.target === agentId).length;

        yield* makeDue(created.body.id);
        const first = holdCreates(fake);
        const edited = yield* runDueFor(owner.userId).pipe(Effect.forkChild);
        yield* first.entered;
        assert.strictEqual(creates(), 1);
        const renamed = yield* request(
          owner.token,
          "PUT",
          `/scheduled-tasks/${created.body.id}`,
          taskInput(agentId, { title: "Renamed" }),
        );
        assert.strictEqual(renamed.status, 200);
        assert.isNull((yield* taskRow(created.body.id))!.claim, "an edit ends the claim");
        first.open();
        yield* Fiber.join(edited);
        assert.strictEqual((yield* taskRow(created.body.id))!.last_run_status, "never");

        yield* makeDue(created.body.id);
        const second = holdCreates(fake);
        const interrupted = yield* runDueFor(owner.userId).pipe(Effect.forkChild);
        yield* second.entered;
        assert.strictEqual(creates(), 2);
        assert.isNotNull((yield* taskRow(created.body.id))!.claim);
        yield* Fiber.interrupt(interrupted);
        second.open();
        const released = yield* taskRow(created.body.id);
        assert.isNull(released!.claim);
        assert.isNull(released!.claimed_until);
      }),
    );

    it.effect("runs a task now without moving its next time, and spends a one-time task", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = yield* seedServer(owner.userId, fake.addAgent());
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        const ran = yield* request(owner.token, "POST", `/scheduled-tasks/${created.body.id}/run`);
        assert.strictEqual(ran.status, 200);
        assert.strictEqual(ran.body.lastRunStatus, "succeeded");
        assert.strictEqual(ran.body.nextRunAt, created.body.nextRunAt);
        const again = yield* request(
          owner.token,
          "POST",
          `/scheduled-tasks/${created.body.id}/run`,
        );
        assert.strictEqual(again.status, 200);
        const sent = fake.writes.filter((write) => write.target === agentId);
        assert.strictEqual(sent.length, 2);
        assert.notStrictEqual(sent[0]!.body.message.messageId, sent[1]!.body.message.messageId);

        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE scheduled_tasks SET claim = 'other', claimed_until = now() + interval '1 minute'
          WHERE task_id = ${created.body.id}
        `;
        const busy = yield* request(owner.token, "POST", `/scheduled-tasks/${created.body.id}/run`);
        assert.strictEqual(busy.status, 409);

        const once = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, {
            schedule: { type: "once", runAt: isoOf((yield* Clock.currentTimeMillis) + 3_600_000) },
          }),
        );
        assert.strictEqual(
          (yield* request(owner.token, "POST", `/scheduled-tasks/${once.body.id}/run`)).status,
          200,
        );
        assert.isDefined(yield* taskRow(once.body.id), "running a one-time task early keeps it");
        yield* makeDue(once.body.id);
        yield* runDueFor(owner.userId);
        assert.isUndefined(yield* taskRow(once.body.id));
      }),
    );
  });
});
