// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { Event } from "@paddockai/server";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import { ApiError } from "../src/http.ts";
import * as Store from "../src/store.ts";
import * as Consumer from "../src/streams/consumer.ts";
import { handler, type StreamHandler, StreamHandlers } from "../src/streams/handlers.ts";
import * as Titles from "../src/streams/titles.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PREFIX = `s5_${run}_`;
const OCCURRED_AT = "2026-12-09T00:00:00.000Z";
const BEFORE_START = "2020-01-01T00:00:00.000Z";
const AFTER_START = "2100-01-01T00:00:00.000Z";

interface FakeSession {
  readonly id: string;
  readonly agentId: string;
  metadata: Record<string, unknown>;
}

const send = (res: NodeHttp.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const readBody = (req: NodeHttp.IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

const frame = (event: Event) =>
  `event: event\nid: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;

const makeSignals = Effect.gen(function* () {
  const seen = new Set<string>();
  const queue = yield* Queue.unbounded<string>();
  const signal = (key: string) => {
    seen.add(key);
    Queue.offerUnsafe(queue, key);
  };
  const waitFor = (key: string): Effect.Effect<void> =>
    Effect.suspend(() =>
      seen.has(key) ? Effect.void : Queue.take(queue).pipe(Effect.andThen(waitFor(key))),
    );
  return { signal, waitFor };
});

const makeFakePaddock = Effect.gen(function* () {
  const signals = yield* makeSignals;
  const closes = new Map<string, number>();
  const agents = new Map<string, Array<string>>();
  const created = new Map<string, string>();
  const logs = new Map<string, Array<Event>>();
  const sessions = new Map<string, FakeSession>();
  const listeners = new Map<string, Set<NodeHttp.ServerResponse>>();
  const opens: Array<{ readonly agentId: string; readonly after: number }> = [];
  const patches: Array<{ readonly sessionId: string; readonly metadata: Record<string, unknown> }> =
    [];

  const handler = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).slice(1);
    const method = req.method ?? "GET";
    if (parts[0] === "projects" && parts[2] === "agents" && method === "GET") {
      const ids = agents.get(parts[1] ?? "") ?? [];
      return send(res, 200, {
        data: ids.map((id) => ({ id, projectId: parts[1], metadata: { app: "padcode" } })),
        nextCursor: null,
      });
    }
    if (parts[0] === "agents" && parts.length === 2 && method === "GET") {
      const agentId = parts[1] ?? "";
      return send(res, 200, {
        id: agentId,
        metadata: { app: "padcode" },
        createdAt: created.get(agentId) ?? AFTER_START,
      });
    }
    if (parts[0] === "agents" && parts[2] === "events" && method === "GET") {
      const log = logs.get(parts[1] ?? "") ?? [];
      return send(res, 200, { data: log.slice(-1), nextCursor: null });
    }
    if (parts[0] === "agents" && parts[2] === "stream" && method === "GET") {
      const agentId = parts[1] ?? "";
      const after = Number(req.headers["last-event-id"] ?? url.searchParams.get("after") ?? 0);
      opens.push({ agentId, after });
      signals.signal(`opened:${agentId}`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const log = logs.get(agentId) ?? [];
      for (const event of log) if ((event.seq ?? 0) > after) res.write(frame(event));
      res.write(`event: synced\ndata: ${JSON.stringify({ seq: log.length })}\n\n`);
      const set = listeners.get(agentId) ?? new Set();
      set.add(res);
      listeners.set(agentId, set);
      req.on("close", () => {
        set.delete(res);
        const count = (closes.get(agentId) ?? 0) + 1;
        closes.set(agentId, count);
        signals.signal(`closed:${agentId}:${count}`);
      });
      return;
    }
    if (parts[0] === "sessions" && parts.length === 2) {
      const session = sessions.get(parts[1] ?? "");
      if (session === undefined) {
        return send(res, 404, {
          error: { code: "not_found", message: "no such session", reason: null, details: {} },
        });
      }
      if (method === "GET") {
        return send(res, 200, { ...session, turns: [], markers: [] });
      }
      if (method === "PATCH") {
        const body = JSON.parse(await readBody(req)) as { metadata: Record<string, unknown> };
        patches.push({ sessionId: session.id, metadata: body.metadata });
        session.metadata = { ...session.metadata, ...body.metadata };
        signals.signal(`titled:${session.id}`);
        return send(res, 200, session);
      }
    }
    send(res, 404, {
      error: { code: "not_found", message: url.pathname, reason: null, details: {} },
    });
  };

  const url = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const server = NodeHttp.createServer((req, res) => void handler(req, res));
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
  ).pipe(
    Effect.map((server) => `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`),
  );

  const append = (agentId: string, type: string, sessionId: string, data: unknown) => {
    const log = logs.get(agentId) ?? [];
    logs.set(agentId, log);
    const event = {
      id: `evt_${agentId}_${log.length + 1}`,
      seq: log.length + 1,
      type,
      agentId,
      sessionId,
      threadId: null,
      turnId: null,
      actor: { type: "user", id: "usr_test" },
      cause: null,
      occurredAt: OCCURRED_AT,
      recordedAt: OCCURRED_AT,
      data,
    } as unknown as Event;
    log.push(event);
    for (const res of listeners.get(agentId) ?? []) res.write(frame(event));
    return event;
  };

  const startSession = (agentId: string, text: string, metadata: Record<string, unknown> = {}) => {
    const id = `ses_${NodeCrypto.randomBytes(6).toString("hex")}`;
    sessions.set(id, { id, agentId, metadata });
    append(agentId, "session.lifecycle.created", id, { harness: "claude", cwd: null });
    message(agentId, id, text);
    return id;
  };

  const message = (agentId: string, sessionId: string, text: string) =>
    append(agentId, "message.queued", sessionId, {
      message: {
        id: `msg_${NodeCrypto.randomBytes(6).toString("hex")}`,
        kind: "user.text",
        content: { text },
        replyTo: null,
        metadata: {},
      },
    });

  const deleteAgent = (projectId: string, agentId: string) => {
    agents.set(
      projectId,
      (agents.get(projectId) ?? []).filter((id) => id !== agentId),
    );
    for (const res of listeners.get(agentId) ?? []) {
      res.write(`event: end\ndata: ${JSON.stringify({ reason: "deleted" })}\n\n`);
    }
  };

  return {
    signals,
    created,
    deleteAgent,
    closes: (agentId: string) => closes.get(agentId) ?? 0,
    titled: (sessionId: string) => signals.waitFor(`titled:${sessionId}`),
    url,
    agents,
    sessions,
    patches,
    opens,
    listeners,
    startSession,
    message,
    openStreams: (agentId: string) => listeners.get(agentId)?.size ?? 0,
  };
});

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/streams.test/FakePaddock",
) {}

const layerCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM users WHERE user_id LIKE ${"s5\\_%"}`;
  }),
);

const layerTest = Layer.mergeAll(Layer.effect(FakePaddock)(makeFakePaddock), layerCleanup).pipe(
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
        PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100/v1",
        PADCODE_DEV_PADDOCK_PROJECT: "prj_dev_test",
        PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev_static",
        PADCODE_VOICE_KEY_SECRET: "00".repeat(32),
      }),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

const options = (owner: string): Consumer.ConsumerOptions => ({
  owner,
  maxUsers: 50,
  maxStreams: 500,
  maxBackfills: 4,
  leaseTtl: Duration.seconds(1),
  scanEvery: Duration.millis(100),
  agentsEvery: Duration.millis(200),
  retryCap: Duration.millis(500),
  handlerTimeout: Duration.seconds(5),
});

let users = 0;
const bindUser = Effect.gen(function* () {
  const fake = yield* FakePaddock;
  const n = ++users;
  const userId = `${PREFIX}user_${n}`;
  const projectId = `prj_${PREFIX}${n}`;
  const agentId = `agt_${PREFIX}${n}`;
  yield* Store.bindUser({ userId, email: null, projectId });
  fake.agents.set(projectId, [agentId]);
  return { userId, projectId, agentId };
});

const deliveries: Array<string> = [];

const startConsumer = (owner: string, extra: ReadonlyArray<StreamHandler> = []) =>
  Effect.gen(function* () {
    const fake = yield* FakePaddock;
    const credentials = Credentials.PaddockCredentials.of({
      forUser: (userId) =>
        userId.startsWith(PREFIX)
          ? Effect.succeed({
              baseUrl: `${fake.url}/v1`,
              projectId: `prj_${PREFIX}${userId.slice(`${PREFIX}user_`.length)}`,
              credential: Redacted.make("pdk_sk_test"),
            })
          : Effect.fail(new ApiError({ status: 409, code: "no_paddock_credential", message: "" })),
    });
    const titles = yield* Titles.make;
    const recorder = handler({
      name: "recorder",
      types: ["message.queued"],
      handle: (event) =>
        Effect.sync(() => {
          deliveries.push(`${owner}:${event.id}`);
          fake.signals.signal(`delivered:${event.id}`);
        }),
    });
    return yield* Consumer.run(options(owner)).pipe(
      Effect.provideService(Credentials.PaddockCredentials, credentials),
      Effect.provideService(StreamHandlers, [titles, recorder, ...extra]),
      Effect.forkScoped,
    );
  });

const leaseOwner = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly owner: string }>`
      SELECT owner FROM stream_leases WHERE user_id = ${userId} AND expires_at > now()
    `.pipe(Effect.orDie);
    return row?.owner;
  });

const cursorOf = (userId: string, agentId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly seq: string }>`
      SELECT seq FROM stream_cursors WHERE user_id = ${userId} AND agent_id = ${agentId}
    `.pipe(Effect.orDie);
    return row === undefined ? undefined : Number(row.seq);
  });

describe("project stream consumer", () => {
  it.layer(layerTest, { excludeTestServices: true })((it) => {
    it("derives a title from the first non-empty line", () => {
      assert.strictEqual(
        Titles.titleFromMessage("\n\n  Fix   the login bug \nmore"),
        "Fix the login bug",
      );
      assert.strictEqual(Titles.titleFromMessage('"quoted"'), "quoted");
      assert.isUndefined(Titles.titleFromMessage(" \n "));
      const long = Titles.titleFromMessage("x".repeat(300)) ?? "";
      assert.strictEqual(long.length, 120);
      assert.isTrue(long.endsWith("..."));
    });

    it.effect("titles a session once and resumes from the stored cursor", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, agentId } = yield* bindUser;
        const delivered = (seq: number) => fake.signals.waitFor(`delivered:evt_${agentId}_${seq}`);
        const first = fake.startSession(agentId, "Fix the login bug\nwith details");

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("one");
            yield* fake.titled(first);
            fake.message(agentId, first, "And another thing");
            const second = fake.startSession(agentId, "Second thread");
            yield* fake.titled(second);
            yield* delivered(5);
          }),
        );
        assert.strictEqual(fake.sessions.get(first)?.metadata.title, "Fix the login bug");
        assert.strictEqual(fake.patches.filter((patch) => patch.sessionId === first).length, 1);
        const stored = yield* cursorOf(userId, agentId);
        assert.isAtLeast(stored ?? 0, 4);

        const third = fake.startSession(agentId, "Third thread");
        const opened = fake.opens.length;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("two");
            yield* fake.titled(third);
            yield* delivered(7);
          }),
        );
        const reopen = fake.opens.slice(opened).find((open) => open.agentId === agentId);
        assert.strictEqual(reopen?.after, stored);
        assert.strictEqual(fake.sessions.get(third)?.metadata.title, "Third thread");
        assert.strictEqual(fake.patches.filter((patch) => patch.sessionId === first).length, 1);
        assert.isTrue(deliveries.includes(`one:evt_${agentId}_3`));
      }),
    );

    it.effect("never overwrites a title the user set", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, agentId } = yield* bindUser;
        const session = fake.startSession(agentId, "Generated title", { title: "Mine" });
        const marker = fake.startSession(agentId, "Marker");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("three");
            yield* fake.titled(marker);
          }),
        );
        assert.strictEqual(fake.sessions.get(session)?.metadata.title, "Mine");
        assert.isFalse(fake.patches.some((patch) => patch.sessionId === session));
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql`
          SELECT 1 FROM session_titles WHERE user_id = ${userId} AND session_id = ${session}
        `;
        assert.strictEqual(rows.length, 1);
      }),
    );

    it.effect("one replica consumes a user; the other takes over on shutdown and lost lease", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, agentId } = yield* bindUser;
        const replica = (owner: string) =>
          Effect.forkChild(Effect.scoped(Effect.andThen(startConsumer(owner), Effect.never)));

        const first = fake.startSession(agentId, "Before handover");
        const left = yield* replica("left");
        const right = yield* replica("right");
        yield* fake.titled(first);
        const holder = yield* leaseOwner(userId);
        assert.include(["left", "right"], holder);
        assert.strictEqual(fake.openStreams(agentId), 1);

        const survivor = holder === "left" ? "right" : "left";
        yield* Fiber.interrupt(holder === "left" ? left : right);
        const second = fake.startSession(agentId, "After shutdown");
        yield* fake.titled(second);
        assert.strictEqual(yield* leaseOwner(userId), survivor);

        const closed = fake.closes(agentId) + 1;
        yield* sql`UPDATE stream_leases SET owner = 'intruder' WHERE user_id = ${userId}`;
        const before = yield* cursorOf(userId, agentId);
        const third = fake.startSession(agentId, "After a lost lease");
        yield* fake.signals.waitFor(`closed:${agentId}:${closed}`);
        assert.strictEqual(yield* cursorOf(userId, agentId), before);
        yield* fake.titled(third);
        assert.strictEqual(fake.sessions.get(third)?.metadata.title, "After a lost lease");
        assert.strictEqual(yield* leaseOwner(userId), survivor);

        for (const session of [first, second, third]) {
          assert.strictEqual(fake.patches.filter((patch) => patch.sessionId === session).length, 1);
        }
        yield* Fiber.interrupt(holder === "left" ? right : left);
      }),
    );

    it.effect("an agent created before the user bound Padcode is read from its head", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { agentId } = yield* bindUser;
        fake.created.set(agentId, BEFORE_START);
        const old = fake.startSession(agentId, "History");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("four");
            yield* fake.signals.waitFor(`opened:${agentId}`);
            const fresh = fake.startSession(agentId, "Fresh");
            yield* fake.titled(fresh);
          }),
        );
        assert.strictEqual(fake.opens.find((open) => open.agentId === agentId)?.after, 2);
        assert.isUndefined(fake.sessions.get(old)?.metadata.title);
      }),
    );

    it.effect("transient handler failures redeliver the event; others skip it", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, agentId } = yield* bindUser;
        let flaky = 0;
        const handlers = [
          handler({
            name: "flaky",
            types: ["message.queued"],
            handle: () =>
              ++flaky <= 3
                ? Effect.fail(
                    new ApiError({ status: 502, code: "paddock_unavailable", message: "" }),
                  )
                : Effect.sync(() => fake.signals.signal(`flaky:ok:${flaky}`)),
          }),
          handler({
            name: "broken",
            types: ["message.queued"],
            handle: () => Effect.fail(new ApiError({ status: 400, code: "bad", message: "" })),
          }),
        ];
        const session = fake.startSession(agentId, "Retry me");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("five", handlers);
            yield* fake.signals.waitFor("flaky:ok:4");
            yield* fake.titled(session);
            yield* fake.signals.waitFor(`delivered:evt_${agentId}_2`);
            const next = fake.startSession(agentId, "Next");
            yield* fake.titled(next);
            yield* fake.signals.waitFor("flaky:ok:5");
          }),
        );
        assert.isAtLeast(flaky, 5);
        assert.isAtLeast((yield* cursorOf(userId, agentId)) ?? 0, 2);
        assert.isAtLeast(fake.opens.filter((open) => open.agentId === agentId).length, 2);
      }),
    );

    it.effect("a deleted agent's stream ends and its cursor is dropped", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, projectId, agentId } = yield* bindUser;
        const session = fake.startSession(agentId, "Soon gone");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("six");
            yield* fake.titled(session);
            yield* fake.signals.waitFor(`delivered:evt_${agentId}_2`);
            const closed = fake.closes(agentId) + 1;
            fake.deleteAgent(projectId, agentId);
            yield* fake.signals.waitFor(`closed:${agentId}:${closed}`);
          }),
        );
        assert.isUndefined(yield* cursorOf(userId, agentId));
      }),
    );
  });
});
