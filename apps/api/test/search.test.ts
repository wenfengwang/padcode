// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type Event, Paddock } from "@paddockai/server";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
import { fakeSessionsPaddock, seedServer } from "./fakes.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PREFIX = `s6_${run}_`;
const BEFORE_START = "2020-01-01T00:00:00.000Z";

const makeFakePaddock = fakeSessionsPaddock({ pageLimit: 3 });

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/search.test/FakePaddock",
) {}

const layerCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM users WHERE user_id LIKE ${"s6\\_%"}`;
  }),
);

const layerCredentials = Layer.effect(Credentials.PaddockCredentials)(
  Effect.gen(function* () {
    const fake = yield* FakePaddock;
    return Credentials.PaddockCredentials.of({
      forUser: (userId) =>
        userId.startsWith(PREFIX)
          ? Effect.succeed({
              baseUrl: `${fake.url}`,
              projectId: `prj_${PREFIX}${userId.slice(`${PREFIX}user_`.length)}`,
              credential: async () => `pdk_sk_${userId}`,
            })
          : Effect.fail(new ApiError({ status: 409, code: "no_paddock_credential", message: "" })),
    });
  }),
);

const layerTest = Layer.mergeAll(
  HttpRouter.serve(Server.layerRoutes).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
  layerCleanup,
).pipe(
  Layer.provideMerge(layerCredentials),
  Layer.provideMerge(Layer.effect(FakePaddock)(makeFakePaddock)),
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
        PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100",
        PADCODE_DEV_PADDOCK_PROJECT: "prj_dev_test",
        PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev_static",
        PADCODE_VOICE_KEY_SECRET: "00".repeat(32),
      }),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

let users = 0;
const signUp = () =>
  Effect.gen(function* () {
    const fake = yield* FakePaddock;
    const n = ++users;
    const userId = `${PREFIX}user_${n}`;
    const projectId = `prj_${PREFIX}${n}`;
    const agentId = `agt_${PREFIX}${n}`;
    yield* Store.bindUser({ userId, email: null, projectId });
    yield* seedServer(userId, agentId);
    fake.addAgent(projectId, agentId);
    const token = yield* Store.createSession({ userId, kind: "app" });
    return { userId, projectId, agentId, headers: { authorization: `Bearer ${token}` } };
  });

const startConsumer = Effect.gen(function* () {
  const fake = yield* FakePaddock;
  const search = yield* Search.make;
  const { signal } = fake.signals;
  const observed = {
    ...search,
    handle: (event: Event, context: StreamContext) =>
      (search.handle?.(event, context) ?? Effect.void).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            signal(`handled:${event.id}`);
            signal(`handled:${context.userId}:${event.id}`);
          }),
        ),
      ),
    deleted: (sessionId: string, context: StreamContext) =>
      (search.deleted?.(sessionId, context) ?? Effect.void).pipe(
        Effect.tap(() => Effect.sync(() => signal(`deleted:${sessionId}`))),
      ),
    agents: (context: UserContext, agentIds: ReadonlySet<string>) =>
      (search.agents?.(context, agentIds) ?? Effect.void).pipe(
        Effect.tap(() => Effect.sync(() => signal(`agents:${context.userId}:${agentIds.size}`))),
      ),
  } satisfies StreamHandler;
  yield* Consumer.run({
    owner: `s6-${run}`,
    maxUsers: 50,
    leaseTtl: Duration.seconds(2),
    scanEvery: Duration.millis(100),
    agentsEvery: Duration.millis(200),
    retryCap: Duration.millis(500),
    retryEvery: Duration.millis(100),
    handlerTimeout: Duration.seconds(5),
  }).pipe(Effect.provideService(StreamHandlers, [observed]), Effect.forkScoped);
});

const indexed = (...sessionIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fake = yield* FakePaddock;
    for (const sessionId of sessionIds) {
      yield* fake.signals.waitFor(`handled:${fake.lastEvent(sessionId)?.id ?? ""}`);
    }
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

        const login = fake.startSession(alice.agentId, "Fix the flaky login redirect");
        fake.message(login, "assistant.text", "The redirect loop comes from the cookie");
        fake.message(login, "assistant.text", "redirect in a subagent", "thread_1");
        fake.retitle(login, "Login redirect bug");
        const dark = fake.startSession(alice.agentId, "Add a dark mode toggle");
        const other = fake.startSession(bob.agentId, "Bob also has a redirect problem");
        yield* indexed(login, dark, other);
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
      }),
    );

    it.effect("checks current server access before returning stale search documents", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const alice = yield* signUp();
        const bob = yield* signUp();
        const other = `${bob.agentId}_same_project`;
        fake.addAgent(bob.projectId, other);
        const guest = `${bob.userId}_guest`;
        yield* Store.bindUser({ userId: guest, email: null, projectId: bob.projectId });
        yield* seedServer(guest, other);
        const hidden = fake.startSession(other, "confidential");
        const shared = fake.startSession(alice.agentId, "confidential");
        for (const [agentId, sessionId] of [
          [alice.agentId, shared],
          [other, hidden],
        ] as const) {
          yield* sql`
            INSERT INTO search_docs (user_id, agent_id, session_id, doc_id, kind, body, at, seq)
            VALUES (${bob.userId}, ${agentId}, ${sessionId}, 'title', 'title', 'confidential', now(), 1)
          `;
        }
        const visible = searchOk(bob.headers, "q=confidential").pipe(
          Effect.map(({ sessions }) => sessions.map((entry) => entry.sessionId)),
        );
        assert.deepStrictEqual(yield* visible, []);
        yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${alice.agentId}, ${bob.userId})`;
        assert.deepStrictEqual(yield* visible, [shared]);
        yield* sql`DELETE FROM server_members WHERE user_id = ${bob.userId}`;
        assert.deepStrictEqual(yield* visible, []);
        assert.strictEqual(yield* docCount(bob.userId), 2);
      }),
    );

    it.effect(
      "backfills a joined server, follows it with its owner's grant and isolates outages and removal",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const sql = yield* SqlClient.SqlClient;
          const alice = yield* signUp();
          const bob = yield* signUp();
          const other = `${bob.agentId}_unverified`;
          fake.addAgent(bob.projectId, other);
          const hidden = fake.startSession(other, "needle unverified");
          const shared = fake.startSession(alice.agentId, "needle old", {}, BEFORE_START);
          const own = fake.startSession(bob.agentId, "needle mine");
          const bobSaw = (sessionId: string) =>
            fake.signals.waitFor(`handled:${bob.userId}:${fake.lastEvent(sessionId)?.id}`);
          const visible = searchOk(bob.headers, "q=needle").pipe(
            Effect.map(({ sessions }) => sessions.map((entry) => entry.sessionId)),
          );
          yield* startConsumer;
          yield* bobSaw(own);
          yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${alice.agentId}, ${bob.userId})`;
          yield* bobSaw(shared);
          assert.deepStrictEqual(yield* visible, [own, shared]);
          fake.message(shared, "assistant.text", "needle recent");
          yield* bobSaw(shared);
          assert.deepStrictEqual(yield* visible, [shared, own]);
          assert.isFalse(fake.reads.some((read) => read.sessionId === hidden));
          for (const read of fake.reads.filter((read) => read.sessionId === shared)) {
            assert.strictEqual(read.auth, `Bearer pdk_sk_${alice.userId}`);
          }
          fake.unavailableAgents.add(alice.agentId);
          assert.deepStrictEqual(yield* visible, [own]);
          fake.message(own, "assistant.text", "still online");
          yield* bobSaw(own);
          assert.strictEqual(yield* docCount(bob.userId, shared), 2);
          fake.unavailableAgents.delete(alice.agentId);
          assert.deepStrictEqual(yield* visible, [shared, own]);
          yield* sql`DELETE FROM server_members WHERE user_id = ${bob.userId}`;
          fake.message(shared, "assistant.text", "needle after removal");
          yield* fake.signals.waitFor(`handled:${alice.userId}:${fake.lastEvent(shared)?.id}`);
          assert.deepStrictEqual(yield* visible, [own]);
          assert.strictEqual(yield* docCount(alice.userId, shared), 3);
          assert.isAtMost(yield* docCount(bob.userId, shared), 2);
        }),
    );

    it.effect("ranks whole words over word starts over inner matches, then newer first", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const carol = yield* signUp();
        yield* startConsumer;
        const inner = fake.startSession(carol.agentId, "the misconfigured server");
        const prefix = fake.startSession(carol.agentId, "configuration drift");
        const older = fake.startSession(carol.agentId, "config file one");
        const newer = fake.startSession(carol.agentId, "config file two");
        yield* indexed(inner, prefix, older, newer);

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

    it.effect("drops cancelled messages, cleared titles, deleted sessions and deleted agents", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const dan = yield* signUp();
        yield* startConsumer;
        const kept = fake.startSession(dan.agentId, "keep this widget", { title: "Widget work" });
        const queued = fake.message(kept, "user.text", "widget follow-up");
        const gone = fake.startSession(dan.agentId, "delete this widget");
        yield* indexed(kept, gone);
        assert.strictEqual(yield* docCount(dan.userId), 4);

        fake.cancel(kept, (queued.data as { message: { id: string } }).message.id);
        fake.retitle(kept, null);
        fake.remove(gone);
        yield* indexed(kept);
        yield* fake.signals.waitFor(`deleted:${gone}`);
        assert.strictEqual(yield* docCount(dan.userId), 1);
        const left = yield* searchOk(dan.headers, "q=widget");
        assert.deepStrictEqual(
          left.sessions.map((session) => [session.sessionId, session.title, session.hitCount]),
          [[kept, null, 1]],
        );

        fake.deleteAgent(dan.agentId);
        yield* fake.signals.waitFor(`deleted:${kept}`);
        assert.strictEqual(yield* docCount(dan.userId), 0);
      }),
    );

    it.effect("indexes a message's written text and leaves archived threads out", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const hana = yield* signUp();
        yield* startConsumer;
        const quote = `[Assistant quote](t3-citation://v1/agt_1/ses_1/msg_1?${new URLSearchParams({
          text: "the build fails",
          start: "0",
          end: "15",
          prefix: "",
          suffix: "",
          comment: "fix it",
        })})`;
        const quoted = fake.startSession(
          hana.agentId,
          "[assistant-quote-1] gadget\n\n<assistant_citations>\nquasar\n</assistant_citations>",
          {},
          undefined,
          { text: `${quote} gadget` },
        );
        const archived = fake.startSession(hana.agentId, "gadget archived", { archived: "true" });
        const later = fake.startSession(hana.agentId, "gadget later");
        yield* indexed(quoted, archived, later);
        const sessions = (query: string) =>
          searchOk(hana.headers, `q=${query}`).pipe(
            Effect.map((found) => found.sessions.map((session) => session.sessionId).toSorted()),
          );

        const found = yield* searchOk(hana.headers, "q=build%20fails");
        assert.deepStrictEqual(
          found.sessions.map((session) => [session.sessionId, session.hits[0]?.snippet]),
          [[quoted, "the build fails Comment: fix it gadget"]],
        );
        for (const provider of ["quasar", "assistant_citations", "assistant-quote"]) {
          assert.deepStrictEqual(yield* sessions(provider), [], provider);
        }
        assert.deepStrictEqual(yield* sessions("gadget"), [quoted, later].toSorted());

        fake.updateMetadata(later, { archived: "true" });
        fake.updateMetadata(archived, { archived: null });
        yield* indexed(later, archived);
        assert.deepStrictEqual(yield* sessions("gadget"), [quoted, archived].toSorted());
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
          paddock: new Paddock({ credential: "pdk_sk_unused", baseUrl: "http://127.0.0.1:1" }),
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
        ]) {
          yield* search.handle!(late, context);
        }
        yield* search.deleted!(gone, context);
        yield* search.handle!(queued(15, gone, "Ship the deleted thread"), context);
        const archived = (seq: number, sessionId: string, to: string | null) =>
          event(seq, "session.metadata.updated", sessionId, {
            changes: { archived: { from: null, to } },
          });
        yield* search.handle!(archived(16, gone, "true"), context);
        yield* search.handle!(archived(13, kept, "true"), context);
        yield* search.handle!(archived(12, kept, null), context);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly session_id: string; readonly archived: boolean }>`
          SELECT session_id, archived FROM search_sessions WHERE user_id = ${grace.userId}
        `;
        assert.deepStrictEqual(
          rows.map((row) => [row.session_id, row.archived]),
          [[kept, true]],
        );
        yield* search.handle!(archived(14, kept, null), context);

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

    it.effect("indexes sessions from before the user bound Padcode once, from their start", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const erin = yield* signUp();
        const sessions = [1, 2, 3, 4].map((n) =>
          fake.startSession(erin.agentId, `history item ${n}`, {}, BEFORE_START),
        );
        fake.remove(sessions[3] ?? "");

        const live = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer;
            yield* indexed(...sessions.slice(0, 3));
            const live = fake.startSession(erin.agentId, "history item live");
            yield* indexed(live);
            return live;
          }),
        );
        const found = yield* searchOk(erin.headers, "q=history%20item");
        assert.deepStrictEqual(
          found.sessions.map((session) => session.sessionId),
          [live, ...sessions.slice(0, 3).reverse()],
        );
        const fromStart = () =>
          fake.reads.filter((read) => sessions.includes(read.sessionId) && read.after === 0);
        assert.strictEqual(fromStart().length, 3);

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer;
            const marker = fake.startSession(erin.agentId, "after restart");
            yield* indexed(marker);
            assert.strictEqual(yield* docCount(erin.userId, marker), 1);
          }),
        );
        assert.strictEqual(fromStart().length, 3);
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
