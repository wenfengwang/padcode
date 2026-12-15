// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import type { ScheduledTaskSchedule } from "../src/contract/scheduledTasks.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import * as Runner from "../src/scheduledTasks/runner.ts";
import {
  fireMessageId,
  fireTime,
  nextRunAt,
  sameSchedule,
  timeZoneOf,
} from "../src/scheduledTasks/schedule.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";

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

  it("counts an interval from the time it is asked after", () => {
    const interval = { type: "interval", everyMs: 300_000 } as const;
    assert.strictEqual(
      nextRunAt(interval, newYork, at("2026-12-15T10:00:00Z")),
      at("2026-12-15T10:05:00Z"),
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

  it("skips a fixed-time slot missed by more than ten minutes unless a later one is on time", () => {
    const due = at("2026-12-15T00:00:00Z");
    assert.strictEqual(fireTime(daily("09:00"), tokyo, due, due + 9 * 60_000), due);
    assert.isNull(fireTime(daily("09:00"), tokyo, due, due + 11 * 60_000));
    const twice = daily("09:00");
    assert.strictEqual(
      fireTime(twice, tokyo, due - 24 * 3_600_000, due + 5 * 60_000),
      due,
      "back in time for today's slot after missing yesterday's",
    );
    const interval = { type: "interval", everyMs: 60_000 } as const;
    assert.strictEqual(fireTime(interval, tokyo, due, due + 3_600_000), due);
  });

  it("keeps the next time for an edit that fires at the same times", () => {
    assert.isTrue(sameSchedule(daily("9:00", [5, 1, 1]), daily("09:00", [1, 5])));
    assert.isTrue(sameSchedule(daily("09:00", []), daily("09:00", [0, 1, 2, 3, 4, 5, 6])));
    assert.isFalse(sameSchedule(daily("09:00"), daily("09:30")));
  });

  it("derives one message id per task and time", () => {
    assert.strictEqual(fireMessageId("sct_a", 1000), fireMessageId("sct_a", 1000));
    assert.notStrictEqual(fireMessageId("sct_a", 1000), fireMessageId("sct_a", 2000));
    assert.notStrictEqual(fireMessageId("sct_a", 1000), fireMessageId("sct_b", 1000));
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
  queue: Array<Record<string, unknown>>;
}

interface Write {
  readonly kind: "create" | "send";
  readonly target: string;
  readonly body: any;
  readonly author: { readonly id: string; readonly name: string | null } | null;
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
  const agents = new Set<string>();
  const sessions = new Map<string, FakeSession>();
  const writes: Array<Write> = [];
  const messageIds = new Set<string>();
  const state = { failNext: null as { status: number; code: string } | null };

  const view = (session: FakeSession) => ({
    id: session.id,
    agentId: session.agentId,
    externalId: null,
    harness: "claude-code",
    cwd: null,
    metadata: {},
    createdAt: "2026-12-15T00:00:00.000Z",
    deleted: session.deleted,
  });

  const handler = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const [root, id, sub] = url.pathname.split("/").filter(Boolean).slice(1);
    const method = req.method ?? "GET";
    const author = req.headers["paddock-author"];
    const write = method === "POST" ? JSON.parse((await readBody(req)) || "{}") : null;
    if (write !== null && state.failNext !== null) {
      const failure = state.failNext;
      state.failNext = null;
      return reply(res, failure.status, paddockError(failure.code));
    }
    if (root === "agents" && id !== undefined) {
      if (!agents.has(id)) return reply(res, 404, paddockError("not_found"));
      if (sub === undefined) {
        return reply(res, 200, { id, projectId: PROJECT, metadata: { app: "padcode" } });
      }
      if (sub === "sessions" && write !== null) {
        const existing = [...sessions.values()].find(
          (session) => session.id === `ses_${write.externalId}`,
        );
        const creator = typeof author === "string" ? (JSON.parse(author) as Write["author"]) : null;
        writes.push({ kind: "create", target: id, body: write, author: creator });
        if (existing !== undefined) return reply(res, 200, { session: view(existing) });
        const session: FakeSession = {
          id: `ses_${write.externalId}`,
          agentId: id,
          creator: creator?.id ?? null,
          deleted: false,
          queue: [],
        };
        sessions.set(session.id, session);
        messageIds.add(write.message.messageId);
        return reply(res, 200, { session: view(session), created: true });
      }
    }
    const session = root === "sessions" && id !== undefined ? sessions.get(id) : undefined;
    if (session === undefined || session.deleted) return reply(res, 404, paddockError("not_found"));
    if (sub === undefined && method === "GET") return reply(res, 200, view(session));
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
    if (sub === "view") {
      return reply(res, 200, {
        ...view(session),
        queue: session.queue.map((metadata, index) => ({
          id: `inp_${index}`,
          kind: "input",
          state: "queued",
          message: { kind: "user.text", text: "queued", target: null, reason: null, metadata },
        })),
      });
    }
    if (sub === "messages" && write !== null) {
      if (messageIds.has(write.message.messageId)) {
        return reply(res, 409, paddockError("conflict", "message_id_exists"));
      }
      messageIds.add(write.message.messageId);
      writes.push({
        kind: "send",
        target: session.id,
        body: write,
        author: typeof author === "string" ? JSON.parse(author) : null,
      });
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
  const addAgent = () => {
    const id = `agt_${NodeCrypto.randomBytes(8).toString("hex")}`;
    agents.add(id);
    return id;
  };
  const addSession = (agentId: string, creator: string | null) => {
    const id = `ses_${NodeCrypto.randomBytes(8).toString("hex")}`;
    sessions.set(id, { id, agentId, creator, deleted: false, queue: [] });
    return id;
  };
  return {
    url: `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`,
    agents,
    sessions,
    writes,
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
            Effect.succeed({
              baseUrl: fake.url,
              projectId: PROJECT,
              credential: async () => `pdk_sk_${userId}`,
            }),
        }),
      ),
    ),
  ),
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

const makeDue = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE scheduled_tasks SET next_run_at = now() - interval '1 minute'
      WHERE task_id = ${taskId}
    `;
  });

const taskRow = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      readonly attempts: number;
      readonly retry_at: string | null;
      readonly enabled: boolean;
      readonly last_run_status: string;
      readonly last_run_error: string | null;
      readonly next_run_at: Date | null;
    }>`
      SELECT attempts, retry_at, enabled, last_run_status, last_run_error, next_run_at
      FROM scheduled_tasks WHERE task_id = ${taskId}
    `;
    return row;
  });

describe("scheduled tasks", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("creates, lists, edits, pauses and deletes the user's own tasks", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const other = yield* signIn;
        const agentId = fake.addAgent();

        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        assert.strictEqual(created.status, 200);
        assert.match(created.body.id, /^sct_/);
        assert.strictEqual(created.body.lastRunStatus, "never");
        const nextRun = Date.parse(created.body.nextRunAt);
        const now = yield* Clock.currentTimeMillis;
        assert.isTrue(Math.abs(nextRun - (now + 300_000)) < 10_000);

        const listed = yield* request(owner.token, "GET", "/scheduled-tasks");
        assert.deepStrictEqual(
          listed.body.tasks.map((task: { id: string }) => task.id),
          [created.body.id],
        );
        assert.isNull(listed.body.timeZone);
        assert.deepStrictEqual((yield* request(other.token, "GET", "/scheduled-tasks")).body, {
          tasks: [],
          timeZone: null,
        });

        const renamed = yield* request(
          owner.token,
          "PUT",
          `/scheduled-tasks/${created.body.id}`,
          taskInput(agentId, { title: "Daily report" }),
        );
        assert.strictEqual(renamed.body.title, "Daily report");
        assert.strictEqual(renamed.body.nextRunAt, created.body.nextRunAt);

        const paused = yield* request(owner.token, "PATCH", `/scheduled-tasks/${created.body.id}`, {
          enabled: false,
        });
        assert.isFalse(paused.body.enabled);
        assert.isNull(paused.body.nextRunAt);

        const foreign = yield* request(
          other.token,
          "DELETE",
          `/scheduled-tasks/${created.body.id}`,
        );
        assert.strictEqual(foreign.status, 404);
        const removed = yield* request(
          owner.token,
          "DELETE",
          `/scheduled-tasks/${created.body.id}`,
        );
        assert.strictEqual(removed.status, 204);

        const sql = yield* SqlClient.SqlClient;
        const events = yield* sql<{ readonly event: { type: string; list: { tasks: unknown[] } } }>`
          SELECT event FROM user_events WHERE user_id = ${owner.userId} ORDER BY seq
        `;
        assert.deepStrictEqual(
          events.map(({ event }) => [event.type, event.list.tasks.length]),
          [
            ["scheduledTasks.changed", 1],
            ["scheduledTasks.changed", 1],
            ["scheduledTasks.changed", 1],
            ["scheduledTasks.changed", 0],
          ],
        );
      }),
    );

    it.effect("refuses threads the user did not start, foreign agents and bad schedules", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = fake.addAgent();
        const theirs = fake.addSession(agentId, "someone_else");
        const byAgent = fake.addSession(agentId, null);
        for (const sessionId of [theirs, byAgent]) {
          const refused = yield* request(
            owner.token,
            "POST",
            "/scheduled-tasks",
            taskInput(agentId, { sessionId }),
          );
          assert.strictEqual(refused.status, 422);
          assert.strictEqual(
            refused.body.error.message,
            "You can only schedule into threads you started.",
          );
        }
        const foreignAgent = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput("agt_missing"),
        );
        assert.strictEqual(foreignAgent.status, 422);
        const webhook = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { schedule: { type: "webhook", signature: null } }),
        );
        assert.strictEqual(webhook.status, 400);
        const tooOften = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { schedule: { type: "interval", everyMs: 30_000 } }),
        );
        assert.strictEqual(tooOften.status, 400);
        const past = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { schedule: { type: "once", runAt: "2020-01-01T00:00:00Z" } }),
        );
        assert.strictEqual(past.status, 422);
        const zone = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { timeZone: "Mars/Olympus" }),
        );
        assert.strictEqual(zone.status, 422);
      }),
    );

    it.effect("runs fixed times in the zone of the device that last saved one", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = fake.addAgent();
        const daily = { type: "fixed_time", timeOfDay: "09:00" };
        const tokyo = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { schedule: daily, timeZone: "Asia/Tokyo" }),
        );
        assert.match(tokyo.body.nextRunAt, /T00:00:00\.000Z$/);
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
          taskInput(agentId, { schedule: daily, timeZone: "America/New_York" }),
        );
        const listed = yield* request(owner.token, "GET", "/scheduled-tasks");
        assert.strictEqual(listed.body.timeZone, "America/New_York");
        const moved = listed.body.tasks.find((task: { id: string }) => task.id === tokyo.body.id);
        assert.match(moved.nextRunAt, /T14:00:00\.000Z$/);
      }),
    );

    it.effect("starts a new thread as the user, once per time across concurrent runners", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = fake.addAgent();
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        yield* makeDue(created.body.id);
        yield* Effect.all([Runner.runDue(), Runner.runDue()], { concurrency: 2 });

        const writes = fake.writes.filter((write) => write.target === agentId);
        assert.strictEqual(writes.length, 1);
        const [write] = writes;
        assert.deepStrictEqual(write!.author, { id: owner.userId, name: null });
        assert.strictEqual(write!.body.cwd, "reports");
        assert.deepStrictEqual(write!.body.config, {
          model: "claude-opus-5-5",
          permissionMode: "bypass",
        });
        assert.deepStrictEqual(write!.body.metadata, { title: "Morning report" });
        assert.strictEqual(write!.body.externalId, write!.body.message.messageId);
        assert.deepStrictEqual(write!.body.message.metadata, { scheduledTask: created.body.id });
        const row = yield* taskRow(created.body.id);
        assert.strictEqual(row!.last_run_status, "succeeded");
        assert.isTrue(row!.next_run_at!.getTime() > (yield* Clock.currentTimeMillis) + 200_000);
      }),
    );

    it.effect("retries a transient failure with the same message, then records a final one", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = fake.addAgent();
        const created = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        const sql = yield* SqlClient.SqlClient;
        yield* makeDue(created.body.id);
        const [first] = yield* sql<{ readonly due: Date }>`
          SELECT next_run_at AS due FROM scheduled_tasks WHERE task_id = ${created.body.id}
        `;
        fake.state.failNext = { status: 503, code: "unavailable" };
        yield* Runner.runDue();
        const retrying = yield* taskRow(created.body.id);
        assert.strictEqual(retrying!.attempts, 1);
        assert.isNotNull(retrying!.retry_at);
        assert.strictEqual(retrying!.last_run_status, "never");

        yield* sql`UPDATE scheduled_tasks SET retry_at = now() WHERE task_id = ${created.body.id}`;
        yield* Runner.runDue();
        const [write] = fake.writes.filter((each) => each.target === agentId);
        assert.strictEqual(
          write!.body.message.messageId,
          fireMessageId(created.body.id, first!.due.getTime()),
        );
        assert.strictEqual((yield* taskRow(created.body.id))!.last_run_status, "succeeded");

        yield* makeDue(created.body.id);
        fake.state.failNext = { status: 400, code: "invalid_request" };
        yield* Runner.runDue();
        const failed = yield* taskRow(created.body.id);
        assert.strictEqual(failed!.last_run_status, "failed");
        assert.strictEqual(failed!.last_run_error, "invalid_request by the test");
        assert.strictEqual(failed!.attempts, 0);
      }),
    );

    it.effect("sends to the user's thread, skipping a time while its last message waits", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = fake.addAgent();
        const sessionId = fake.addSession(agentId, owner.userId);
        const created = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { sessionId }),
        );
        assert.strictEqual(created.status, 200);
        fake.sessions.get(sessionId)!.queue = [{ scheduledTask: created.body.id }];
        yield* makeDue(created.body.id);
        yield* Runner.runDue();
        assert.deepStrictEqual(
          fake.writes.filter((write) => write.target === sessionId),
          [],
        );
        const skipped = yield* taskRow(created.body.id);
        assert.strictEqual(skipped!.last_run_status, "never");
        assert.isTrue(skipped!.next_run_at!.getTime() > (yield* Clock.currentTimeMillis));

        fake.sessions.get(sessionId)!.queue = [{ other: true }];
        yield* makeDue(created.body.id);
        yield* Runner.runDue();
        const sent = fake.writes.filter((write) => write.target === sessionId);
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(sent[0]!.author, { id: owner.userId, name: null });
        assert.strictEqual(sent[0]!.body.message.text, "Summarize yesterday's pull requests.");
      }),
    );

    it.effect("drops a deleted thread's tasks and pauses the tasks of a deleted agent", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = fake.addAgent();
        const kept = fake.addSession(agentId, owner.userId);
        const doomed = fake.addSession(agentId, owner.userId);
        const bound = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { sessionId: doomed }),
        );
        const watched = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { sessionId: kept }),
        );
        fake.sessions.get(doomed)!.deleted = true;
        yield* makeDue(bound.body.id);
        yield* Runner.runDue();
        assert.isUndefined(yield* taskRow(bound.body.id));

        yield* Runner.dropThreadTasks(owner.userId, kept);
        assert.isUndefined(yield* taskRow(watched.body.id));

        const fresh = yield* request(owner.token, "POST", "/scheduled-tasks", taskInput(agentId));
        fake.agents.delete(agentId);
        yield* makeDue(fresh.body.id);
        yield* Runner.runDue();
        const paused = yield* taskRow(fresh.body.id);
        assert.isFalse(paused!.enabled);
        assert.isNull(paused!.next_run_at);
        assert.strictEqual(paused!.last_run_error, "The agent no longer exists.");
      }),
    );

    it.effect("waits while the user is signed out and skips a fixed time missed for long", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = fake.addAgent();
        const sql = yield* SqlClient.SqlClient;
        const interval = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId),
        );
        yield* sql`UPDATE users SET signed_out_at = now() WHERE user_id = ${owner.userId}`;
        yield* makeDue(interval.body.id);
        yield* Runner.runDue();
        assert.strictEqual((yield* taskRow(interval.body.id))!.last_run_status, "never");
        yield* sql`UPDATE users SET signed_out_at = NULL WHERE user_id = ${owner.userId}`;
        yield* Runner.runDue();
        assert.strictEqual((yield* taskRow(interval.body.id))!.last_run_status, "succeeded");

        const daily = yield* request(
          owner.token,
          "POST",
          "/scheduled-tasks",
          taskInput(agentId, { schedule: { type: "fixed_time", timeOfDay: "09:00" } }),
        );
        yield* sql`
          UPDATE scheduled_tasks SET next_run_at = next_run_at - interval '2 days'
          WHERE task_id = ${daily.body.id}
        `;
        const before = fake.writes.length;
        yield* Runner.runDue();
        assert.strictEqual(fake.writes.length, before);
        const missed = yield* taskRow(daily.body.id);
        assert.strictEqual(missed!.last_run_status, "failed");
        assert.strictEqual(
          missed!.last_run_error,
          "Missed a scheduled run because the server was not running at that time.",
        );
        assert.isTrue(missed!.next_run_at!.getTime() > (yield* Clock.currentTimeMillis));
      }),
    );

    it.effect("runs a task now without moving its next time, and spends a one-time task", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn;
        const agentId = fake.addAgent();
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
        yield* makeDue(once.body.id);
        yield* Runner.runDue();
        assert.isUndefined(yield* taskRow(once.body.id));
      }),
    );
  });
});
