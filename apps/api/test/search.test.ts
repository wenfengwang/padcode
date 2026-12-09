// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type Event, Paddock } from "@paddockai/server";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import type { SearchResult } from "../src/contract/search.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import { ApiError } from "../src/http.ts";
import * as Search from "../src/search/indexer.ts";
import { queryWords, snippetOf } from "../src/search/routes.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";
import * as Consumer from "../src/streams/consumer.ts";
import {
  type StreamContext,
  type StreamHandler,
  StreamHandlers,
  type UserContext,
} from "../src/streams/handlers.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PREFIX = `s6_${run}_`;
const BEFORE_START = "2020-01-01T00:00:00.000Z";
const AFTER_START = "2100-01-01T00:00:00.000Z";
const FAKE_PAGE = 3;

const send = (res: NodeHttp.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const frame = (event: Event) =>
  `event: event\nid: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;

const newId = (prefix: string) => `${prefix}_${NodeCrypto.randomBytes(6).toString("hex")}`;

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
  const agents = new Map<string, Array<string>>();
  const created = new Map<string, string>();
  const logs = new Map<string, Array<Event>>();
  const listeners = new Map<string, Set<NodeHttp.ServerResponse>>();
  const lists: Array<{ readonly agentId: string; readonly after: number }> = [];
  let clock = Date.parse("2026-12-09T00:00:00.000Z");

  const handler = (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).slice(1);
    if (parts[0] === "projects" && parts[2] === "agents") {
      const ids = agents.get(parts[1] ?? "") ?? [];
      return send(res, 200, {
        data: ids.map((id) => ({ id, projectId: parts[1], metadata: { app: "padcode" } })),
        nextCursor: null,
      });
    }
    const agentId = parts[1] ?? "";
    const log = logs.get(agentId) ?? [];
    if (parts[0] === "agents" && parts.length === 2) {
      return send(res, 200, {
        id: agentId,
        metadata: { app: "padcode" },
        createdAt: created.get(agentId) ?? AFTER_START,
      });
    }
    if (parts[0] === "agents" && parts[2] === "events") {
      if (url.searchParams.get("before") === "head") {
        return send(res, 200, { data: log.slice(-1), nextCursor: null });
      }
      const after = Number(url.searchParams.get("after") ?? 0);
      const types = url.searchParams.get("types")?.split(",");
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), FAKE_PAGE);
      lists.push({ agentId, after });
      const matching = log.filter(
        (event) => (event.seq ?? 0) > after && (types === undefined || types.includes(event.type)),
      );
      return send(res, 200, {
        data: matching.slice(0, limit),
        nextCursor: matching.length > limit ? "more" : null,
      });
    }
    if (parts[0] === "agents" && parts[2] === "stream") {
      const after = Number(req.headers["last-event-id"] ?? url.searchParams.get("after") ?? 0);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of log) if ((event.seq ?? 0) > after) res.write(frame(event));
      res.write(`event: synced\ndata: ${JSON.stringify({ seq: log.length })}\n\n`);
      const set = listeners.get(agentId) ?? new Set();
      set.add(res);
      listeners.set(agentId, set);
      req.on("close", () => set.delete(res));
      return;
    }
    send(res, 404, { error: { code: "not_found", message: url.pathname, details: {} } });
  };

  const url = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const server = NodeHttp.createServer(handler);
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

  const append = (
    agentId: string,
    type: string,
    sessionId: string,
    data: unknown,
    threadId: string | null = null,
  ) => {
    const log = logs.get(agentId) ?? [];
    logs.set(agentId, log);
    clock += 1000;
    const at = DateTime.formatIso(DateTime.makeUnsafe(clock));
    const event = {
      id: `evt_${agentId}_${log.length + 1}`,
      seq: log.length + 1,
      type,
      agentId,
      sessionId,
      threadId,
      turnId: null,
      actor: { type: "user", id: "usr_test" },
      cause: null,
      occurredAt: at,
      recordedAt: at,
      data,
    } as unknown as Event;
    log.push(event);
    for (const res of listeners.get(agentId) ?? []) res.write(frame(event));
    return event;
  };

  const message = (
    agentId: string,
    sessionId: string,
    kind: "user.text" | "assistant.text",
    text: string,
    threadId: string | null = kind === "user.text" ? null : "main",
  ) => {
    const id = newId("msg");
    append(
      agentId,
      kind === "user.text" ? "message.queued" : "message.created",
      sessionId,
      {
        message: {
          id,
          kind,
          content: kind === "user.text" ? { text } : { text, phase: null, stopReason: null },
          replyTo: null,
          metadata: {},
        },
      },
      threadId,
    );
    return id;
  };

  const session = (agentId: string, text: string, metadata: Record<string, unknown> = {}) => {
    const id = newId("ses");
    append(agentId, "session.lifecycle.created", id, {
      harness: "claude-code",
      config: {},
      metadata,
      key: null,
      cwd: null,
    });
    message(agentId, id, "user.text", text);
    return id;
  };

  const retitle = (agentId: string, sessionId: string, title: string | null) =>
    append(agentId, "session.metadata.updated", sessionId, {
      changes: { title: { from: null, to: title } },
    });

  const cancel = (agentId: string, sessionId: string, messageId: string) =>
    append(agentId, "message.cancelled", sessionId, { messageId, reason: "stopped" });

  const remove = (agentId: string, sessionId: string) =>
    append(agentId, "session.lifecycle.deleted", sessionId, {});

  const indexed = (agentId: string) =>
    signals.waitFor(`handled:${logs.get(agentId)?.at(-1)?.id ?? ""}`);

  return {
    url,
    signals,
    indexed,
    agents,
    created,
    lists,
    session,
    message,
    retitle,
    cancel,
    remove,
  };
});

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/search.test/FakePaddock",
) {}

const layerCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM users WHERE user_id LIKE ${"s6\\_%"}`;
  }),
);

const layerTest = Layer.mergeAll(
  HttpRouter.serve(Server.layerRoutes).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide(Credentials.layer),
  ),
  Layer.effect(FakePaddock)(makeFakePaddock),
  layerCleanup,
).pipe(
  Layer.provideMerge(Db.layer),
  Layer.provide(ApiConfig.layer),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        DATABASE_URL: databaseUrl,
        PADCODE_SECRETS_DIR: "/nonexistent",
        PADCODE_PUBLIC_URL: "http://api.test",
        PADCODE_WEB_URL: "http://web.test",
        PADCODE_WEB_ORIGINS: "http://web.test",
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

let users = 0;
const signUp = (options: { readonly createdAt?: string } = {}) =>
  Effect.gen(function* () {
    const fake = yield* FakePaddock;
    const n = ++users;
    const userId = `${PREFIX}user_${n}`;
    const projectId = `prj_${PREFIX}${n}`;
    const agentId = `agt_${PREFIX}${n}`;
    yield* Store.bindUser({ userId, email: null, projectId });
    fake.agents.set(projectId, [agentId]);
    fake.created.set(agentId, options.createdAt ?? AFTER_START);
    const token = yield* Store.createSession({ userId, kind: "app" });
    return { userId, projectId, agentId, headers: { authorization: `Bearer ${token}` } };
  });

const startConsumer = Effect.gen(function* () {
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
  const search = yield* Search.make;
  const { signal } = fake.signals;
  const observed = {
    ...search,
    handle: (event: Event, context: StreamContext) =>
      search
        .handle(event, context)
        .pipe(Effect.tap(() => Effect.sync(() => signal(`handled:${event.id}`)))),
    backfill: (context: StreamContext, until: number) =>
      (search.backfill?.(context, until) ?? Effect.void).pipe(
        Effect.tap(() => Effect.sync(() => signal(`backfilled:${context.agentId}`))),
      ),
    agents: (context: UserContext, agentIds: ReadonlySet<string>) =>
      (search.agents?.(context, agentIds) ?? Effect.void).pipe(
        Effect.tap(() => Effect.sync(() => signal(`agents:${context.userId}:${agentIds.size}`))),
      ),
  } satisfies StreamHandler;
  yield* Consumer.run({
    owner: `s6-${run}`,
    maxUsers: 50,
    maxStreams: 500,
    maxBackfills: 4,
    leaseTtl: Duration.seconds(2),
    scanEvery: Duration.millis(100),
    agentsEvery: Duration.millis(200),
    retryCap: Duration.millis(500),
    handlerTimeout: Duration.seconds(5),
  }).pipe(
    Effect.provideService(Credentials.PaddockCredentials, credentials),
    Effect.provideService(StreamHandlers, [observed]),
    Effect.forkScoped,
  );
});

const docCount = (userId: string, sessionId?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* (
      sessionId === undefined
        ? sql<{ readonly n: number }>`
            SELECT count(*)::int AS n FROM search_docs WHERE user_id = ${userId} AND body <> ''
          `
        : sql<{ readonly n: number }>`
            SELECT count(*)::int AS n FROM search_docs
            WHERE user_id = ${userId} AND session_id = ${sessionId} AND body <> ''
          `
    ).pipe(Effect.orDie);
    return row?.n ?? 0;
  });

const search = (headers: Record<string, string>, query: string) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(
      HttpClientRequest.get(`/search?${query}`).pipe(HttpClientRequest.setHeaders(headers)),
    );
    return { status: response.status, body: (yield* response.json) as any };
  });

const searchOk = (headers: Record<string, string>, query: string) =>
  search(headers, query).pipe(
    Effect.map(({ status, body }) => {
      assert.strictEqual(status, 200);
      return body as SearchResult;
    }),
  );

describe("thread search", () => {
  it("splits queries into distinct words and marks every match in the snippet", () => {
    assert.deepStrictEqual(queryWords("  Login  redirect login "), ["Login", "redirect"]);
    const long = `${"filler ".repeat(80)}the Redirect loop and another redirect`;
    const { snippet, ranges } = snippetOf(long, ["redirect"]);
    assert.isAtMost(snippet.length, 240);
    assert.isTrue(snippet.startsWith("…"));
    assert.strictEqual(ranges.length, 2);
    for (const [start, end] of ranges) {
      assert.strictEqual(snippet.slice(start, end).toLowerCase(), "redirect");
    }
  });

  it.layer(layerTest, { excludeTestServices: true })((it) => {
    it.effect("indexes titles and messages as they stream; each user sees only their own", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const alice = yield* signUp();
        const bob = yield* signUp();
        yield* startConsumer;

        const login = fake.session(alice.agentId, "Fix the flaky login redirect");
        fake.message(
          alice.agentId,
          login,
          "assistant.text",
          "The redirect loop comes from the cookie",
        );
        fake.message(alice.agentId, login, "assistant.text", "redirect in a subagent", "thread_1");
        fake.retitle(alice.agentId, login, "Login redirect bug");
        const dark = fake.session(alice.agentId, "Add a dark mode toggle");
        const other = fake.session(bob.agentId, "Bob also has a redirect problem");
        yield* fake.indexed(alice.agentId);
        yield* fake.indexed(bob.agentId);
        assert.strictEqual(yield* docCount(alice.userId), 4);
        assert.strictEqual(yield* docCount(bob.userId), 1);

        const found = yield* searchOk(alice.headers, "q=redirect");
        assert.deepStrictEqual(
          found.sessions.map((session) => session.sessionId),
          [login],
        );
        const [session] = found.sessions;
        assert.strictEqual(session?.agentId, alice.agentId);
        assert.strictEqual(session?.title, "Login redirect bug");
        assert.strictEqual(session?.hitCount, 3);
        assert.deepStrictEqual(
          session?.hits.map((hit) => hit.kind),
          ["title", "assistant", "user"],
        );
        assert.isNull(session?.hits[0]?.messageId);
        assert.strictEqual(session?.hits[0]?.quality, 1.25);
        const user = session?.hits[2];
        assert.strictEqual(user?.snippet, "Fix the flaky login redirect");
        assert.deepStrictEqual(user?.ranges, [[20, 28]]);
        assert.isNull(found.nextCursor);

        const both = yield* searchOk(alice.headers, "q=dark%20TOGGLE");
        assert.deepStrictEqual(
          both.sessions.map((session) => session.sessionId),
          [dark],
        );
        const none = yield* searchOk(alice.headers, "q=dark%20redirect");
        assert.strictEqual(none.sessions.length, 0);

        const bobs = yield* searchOk(bob.headers, "q=redirect");
        assert.deepStrictEqual(
          bobs.sessions.map((session) => session.sessionId),
          [other],
        );
        assert.isFalse(fake.lists.some((list) => list.agentId === alice.agentId));
      }),
    );

    it.effect("ranks whole words over word starts over inner matches, then newer first", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const carol = yield* signUp();
        yield* startConsumer;
        const inner = fake.session(carol.agentId, "the misconfigured server");
        const prefix = fake.session(carol.agentId, "configuration drift");
        const older = fake.session(carol.agentId, "config file one");
        const newer = fake.session(carol.agentId, "config file two");
        yield* fake.indexed(carol.agentId);

        const ranked = yield* searchOk(carol.headers, "q=config");
        assert.deepStrictEqual(
          ranked.sessions.map((session) => session.sessionId),
          [newer, older, prefix, inner],
        );
        assert.deepStrictEqual(
          ranked.sessions.map((session) => session.score),
          [1, 1, 0.8, 0.3],
        );

        const first = yield* searchOk(carol.headers, "q=config&limit=3");
        assert.strictEqual(first.sessions.length, 3);
        assert.isString(first.nextCursor);
        const rest = yield* searchOk(carol.headers, `q=config&limit=3&cursor=${first.nextCursor}`);
        assert.deepStrictEqual(
          rest.sessions.map((session) => session.sessionId),
          [inner],
        );
        assert.isNull(rest.nextCursor);
      }),
    );

    it.effect("drops cancelled messages, cleared titles, deleted sessions and gone agents", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const dan = yield* signUp();
        yield* startConsumer;
        const kept = fake.session(dan.agentId, "keep this widget", { title: "Widget work" });
        const queued = fake.message(dan.agentId, kept, "user.text", "widget follow-up");
        const gone = fake.session(dan.agentId, "delete this widget");
        yield* fake.indexed(dan.agentId);
        assert.strictEqual(yield* docCount(dan.userId), 4);

        fake.cancel(dan.agentId, kept, queued);
        fake.retitle(dan.agentId, kept, null);
        fake.remove(dan.agentId, gone);
        yield* fake.indexed(dan.agentId);
        assert.strictEqual(yield* docCount(dan.userId), 1);
        const left = yield* searchOk(dan.headers, "q=widget");
        assert.deepStrictEqual(
          left.sessions.map((session) => [session.sessionId, session.title, session.hitCount]),
          [[kept, null, 1]],
        );

        fake.agents.set(dan.projectId, []);
        yield* fake.signals.waitFor(`agents:${dan.userId}:0`);
        assert.strictEqual(yield* docCount(dan.userId), 0);
      }),
    );

    it.effect("keeps the newest write per text and hides deleted sessions; matches literally", () =>
      Effect.gen(function* () {
        const search = yield* Search.make;
        const grace = yield* signUp();
        const context = {
          userId: grace.userId,
          projectId: grace.projectId,
          agentId: grace.agentId,
          paddock: new Paddock({ credential: "pdk_sk_unused", baseUrl: "http://127.0.0.1:1/v1" }),
        };
        const event = (seq: number, type: string, sessionId: string, data: unknown) =>
          ({
            id: `evt_${grace.agentId}_${seq}`,
            seq,
            type,
            agentId: grace.agentId,
            sessionId,
            threadId: null,
            turnId: null,
            actor: { type: "user", id: "usr_test" },
            cause: null,
            occurredAt: "2026-12-09T00:00:00.000Z",
            recordedAt: "2026-12-09T00:00:00.000Z",
            data,
          }) as unknown as Event;
        const titled = (seq: number, sessionId: string, title: string) =>
          event(seq, "session.metadata.updated", sessionId, {
            changes: { title: { from: null, to: title } },
          });
        const queued = (seq: number, sessionId: string, text: string) =>
          event(seq, "message.queued", sessionId, {
            message: {
              id: `msg_${sessionId}_${seq}`,
              kind: "user.text",
              content: { text },
              replyTo: null,
              metadata: {},
            },
          });
        const kept = "ses_kept_" + run;
        const gone = "ses_gone_" + run;
        for (const late of [
          titled(10, kept, "Newer title"),
          titled(5, kept, "Older title"),
          queued(11, kept, "Ship 100% of path_a.b (done)"),
          event(20, "session.lifecycle.deleted", gone, {}),
          queued(15, gone, "Ship the deleted thread"),
        ]) {
          yield* search.handle(late, context);
        }

        const titles = yield* searchOk(grace.headers, "q=title");
        assert.deepStrictEqual(
          titles.sessions.map((session) => [session.sessionId, session.title]),
          [[kept, "Newer title"]],
        );
        const ship = yield* searchOk(grace.headers, "q=ship");
        assert.deepStrictEqual(
          ship.sessions.map((session) => session.sessionId),
          [kept],
        );
        for (const literal of ["100%", "path_a.b", "(done)"]) {
          const found = yield* searchOk(grace.headers, `q=${encodeURIComponent(literal)}`);
          assert.strictEqual(found.sessions.length, 1, literal);
        }
        for (const miss of ["1000", "path_ab", "pathXa"]) {
          const found = yield* searchOk(grace.headers, `q=${encodeURIComponent(miss)}`);
          assert.strictEqual(found.sessions.length, 0, miss);
        }
      }),
    );

    it.effect("backfills an agent's history from before the stream started, once", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const erin = yield* signUp({ createdAt: BEFORE_START });
        const sessions = [1, 2, 3, 4].map((n) => fake.session(erin.agentId, `history item ${n}`));
        fake.remove(erin.agentId, sessions[3] ?? "");

        const live = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer;
            yield* fake.signals.waitFor(`backfilled:${erin.agentId}`);
            const [progress] = yield* sql<{ readonly done: boolean }>`
              SELECT done FROM search_backfills
              WHERE user_id = ${erin.userId} AND agent_id = ${erin.agentId}
            `;
            assert.isTrue(progress?.done);
            const live = fake.session(erin.agentId, "history item live");
            yield* fake.indexed(erin.agentId);
            return live;
          }),
        );
        const found = yield* searchOk(erin.headers, "q=history%20item");
        assert.deepStrictEqual(
          found.sessions.map((session) => session.sessionId),
          [live, ...sessions.slice(0, 3).reverse()],
        );
        const reads = fake.lists.filter((list) => list.agentId === erin.agentId);
        assert.isAtLeast(reads.length, 3);

        const before = reads.length;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer;
            const marker = fake.session(erin.agentId, "after restart");
            yield* fake.indexed(erin.agentId);
            assert.strictEqual(yield* docCount(erin.userId, marker), 1);
          }),
        );
        assert.strictEqual(
          fake.lists.filter((list) => list.agentId === erin.agentId).length,
          before,
        );
      }),
    );

    it.effect("rejects bad input and unauthenticated calls", () =>
      Effect.gen(function* () {
        const frank = yield* signUp();
        for (const query of ["", "q=%20", "q=abc&limit=0", "q=abc&limit=51", "q=abc&cursor=x"]) {
          const { status, body } = yield* search(frank.headers, query);
          assert.strictEqual(status, 400, query);
          assert.isString(body.error.code);
        }
        const short = yield* searchOk(frank.headers, "q=ab");
        assert.deepStrictEqual(short, { sessions: [], nextCursor: null });
        const anonymous = yield* search({}, "q=redirect");
        assert.strictEqual(anonymous.status, 401);
      }),
    );
  });
});
