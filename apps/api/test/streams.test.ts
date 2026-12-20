// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import { ApiError } from "../src/http.ts";
import * as Store from "../src/store.ts";
import * as Consumer from "../src/streams/consumer.ts";
import { handler, type StreamHandler, StreamHandlers } from "../src/streams/handlers.ts";
import * as Titles from "../src/streams/titles.ts";
import * as CreatedPullRequests from "../src/streams/createdPullRequests.ts";
import { githubPullRequestKey, pullRequestMetadataKey } from "../src/contract/github.ts";
import * as UserMessages from "../src/streams/userMessages.ts";
import { fakeSessionsPaddock, seedServer } from "./fakes.ts";

const prKey = (url: string) => pullRequestMetadataKey(githubPullRequestKey(url) ?? url);

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PREFIX = `s5_${run}_`;
const BEFORE_START = "2020-01-01T00:00:00.000Z";

const makeFakePaddock = fakeSessionsPaddock();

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
        PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100",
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
  leaseTtl: Duration.seconds(1),
  scanEvery: Duration.millis(100),
  agentsEvery: Duration.millis(200),
  retryCap: Duration.millis(500),
  retryEvery: Duration.millis(100),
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
  yield* seedServer(userId, agentId);
  fake.addAgent(projectId, agentId);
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
              baseUrl: `${fake.url}`,
              projectId: `prj_${PREFIX}${userId.slice(`${PREFIX}user_`.length)}`,
              credential: async () => "pdk_sk_test",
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

const cursorOf = (userId: string, sessionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly seq: string }>`
      SELECT seq FROM stream_cursors WHERE user_id = ${userId} AND session_id = ${sessionId}
    `.pipe(Effect.orDie);
    return row === undefined ? undefined : Number(row.seq);
  });

const watchCursorOf = (userId: string, agentId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly cursor: string }>`
      SELECT cursor FROM stream_agent_watches WHERE user_id = ${userId} AND agent_id = ${agentId}
    `.pipe(Effect.orDie);
    return row?.cursor;
  });

const QUOTE = `[Assistant quote](t3-citation://v1/agt_1/ses_1/msg_1?${new URLSearchParams({
  text: "the build fails",
  start: "0",
  end: "15",
  prefix: "",
  suffix: "",
  comment: "fix it",
})})`;

describe("agent session watch consumer", () => {
  it.layer(layerTest, { excludeTestServices: true })((it) => {
    it("derives a title from the written text as it reads, else from the message text", () => {
      const title = (
        text: string,
        metadata: Record<string, unknown> = {},
        attachments: ReadonlyArray<{ name: string; mediaType: string }> = [],
      ) => Titles.titleFromMessage({ content: { text, attachments }, metadata });
      assert.strictEqual(title("\n\n  Fix   the login bug \nmore"), "Fix the login bug more");
      assert.isUndefined(title(" \n "));
      assert.strictEqual(title("x".repeat(300)), `${"x".repeat(50)}...`);
      assert.strictEqual(title(`x${"\u0301".repeat(80)}`), `x${"\u0301".repeat(49)}...`);
      assert.strictEqual(
        title(
          `[assistant-quote-1] please\n\n<assistant_citations>\npreamble\n${JSON.stringify([
            { id: "assistant-quote-1", citation: { text: "the build fails" } },
          ])}\n</assistant_citations>`,
        ),
        "the build fails please",
      );
      assert.strictEqual(
        title(
          'Ultrathink: fix it\n\n<t3_context version="1">\n<context kind="terminal" id="c">npm ERR!</context>\n</t3_context>\nAttached file: /w/a.png',
        ),
        "fix it",
      );
      assert.strictEqual(title("(empty message)\nAttached file: /w/shot.png"), "Attached image");
      assert.strictEqual(title("Attached file: /w/notes.md"), "File: notes.md");
      assert.strictEqual(
        title("", {
          text: "![a.png](t3-context://v1/image/i_1) ![b.png](t3-context://v1/image/i_2)",
        }),
        "Attached images",
      );
      assert.strictEqual(
        title(`${"x".repeat(49)}\u{1F468}\u200D\u{1F469}`),
        `${"x".repeat(49)}...`,
      );
      assert.strictEqual(
        title("expanded", { text: `${QUOTE} why` }),
        "the build fails Comment: fix it why",
      );
      assert.strictEqual(
        title("Why does <Button>Save</Button> render"),
        "Why does <Button>Save</Button> render",
      );
      const png = { name: "a.png", mediaType: "image/png" };
      assert.strictEqual(title("prompt", { text: "" }, [png]), "Attached image");
      assert.strictEqual(title("prompt", { text: "" }, [png, png]), "Attached images");
      assert.strictEqual(
        title("prompt", { text: "" }, [{ name: "notes.md", mediaType: "text/markdown" }]),
        "File: notes.md",
      );
      assert.isUndefined(title("prompt", { text: "" }));
      const notes = "[s13-notes.txt](t3-context://v1/file/file_1)";
      const notesFile = { name: "s13-notes.txt", mediaType: "text/plain" };
      assert.strictEqual(
        title("prompt", { text: `${notes} Osprey dock audit` }, [notesFile]),
        "Osprey dock audit",
      );
      assert.strictEqual(title("prompt", { text: notes }, [notesFile]), "File: s13-notes.txt");
      assert.strictEqual(title("prompt", { text: notes }), "File: s13-notes.txt");
      assert.strictEqual(
        title("prompt", {
          text: "![a.md](t3-context://v1/file/f_1) [b.md](t3-context://v1/file/f_2)",
        }),
        "File: a.md",
      );
      assert.strictEqual(title("prompt", { text: `${notes}: summarize it` }), "summarize it");
      assert.strictEqual(
        title("prompt", { text: "[scan.png](t3-context://v1/file/f_scan)" }, [
          { name: "scan.png", mediaType: "image/png" },
        ]),
        "File: scan.png",
      );
      assert.strictEqual(
        title("prompt", { text: `${notes} ![a.png](t3-context://v1/image/i_1)` }, [
          notesFile,
          { name: "a.png", mediaType: "image/png" },
        ]),
        "Attached image",
      );
    });

    it.effect("titles a session from the written text in its first message's metadata", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { agentId } = yield* bindUser;
        const quoted = fake.startSession(
          agentId,
          "[assistant-quote-1] why\n\n<assistant_citations>\nquoted\n</assistant_citations>",
          {},
          undefined,
          { text: `${QUOTE} why` },
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("written");
            yield* fake.titled(quoted);
          }),
        );
        assert.strictEqual(
          fake.sessions.get(quoted)?.metadata.title,
          "the build fails Comment: fix it why",
        );
      }),
    );

    it.effect("titles a session once and resumes the watch from the stored cursor", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, agentId } = yield* bindUser;
        const first = fake.startSession(agentId, "Fix the login bug\nwith details");

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("one");
            yield* fake.titled(first);
            const follow = fake.message(first, "user.text", "And another thing");
            const second = fake.startSession(agentId, "Second thread");
            yield* fake.titled(second);
            yield* fake.signals.waitFor(`delivered:${follow.id}`);
          }),
        );
        assert.strictEqual(
          fake.sessions.get(first)?.metadata.title,
          "Fix the login bug with details",
        );
        assert.strictEqual(fake.patches.filter((patch) => patch.sessionId === first).length, 1);
        const stored = yield* watchCursorOf(userId, agentId);
        assert.isString(stored);
        assert.isAtLeast((yield* cursorOf(userId, first)) ?? 0, 3);

        const third = fake.startSession(agentId, "Third thread");
        const opened = fake.watches.length;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("two");
            yield* fake.titled(third);
          }),
        );
        const reopen = fake.watches.slice(opened).find((watch) => watch.agentId === agentId);
        assert.strictEqual(reopen?.since, Number(stored));
        assert.strictEqual(fake.sessions.get(third)?.metadata.title, "Third thread");
        assert.strictEqual(fake.patches.filter((patch) => patch.sessionId === first).length, 1);
      }),
    );

    it.effect("skips users Padcode signed out", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, agentId } = yield* bindUser;
        const other = yield* bindUser;
        yield* sql`UPDATE users SET signed_out_at = now() WHERE user_id = ${userId}`;
        const session = fake.startSession(agentId, "Never titled");
        const titled = fake.startSession(other.agentId, "Titled");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("signed-out");
            yield* fake.titled(titled);
            assert.isUndefined(yield* leaseOwner(userId));
          }),
        );
        assert.isUndefined(fake.sessions.get(session)?.metadata.title);
      }),
    );

    it.effect("stops a running user once Padcode signs them out", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, agentId } = yield* bindUser;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("signing-out");
            yield* fake.titled(fake.startSession(agentId, "Before sign-out"));
            const closed = fake.closes(agentId) + 1;
            yield* sql`UPDATE users SET signed_out_at = now() WHERE user_id = ${userId}`;
            yield* fake.signals.waitFor(`closed:${agentId}:${closed}`);
            assert.strictEqual(fake.openWatches(agentId), 0);
          }),
        );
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
        const marker = fake.startSession(agentId, "Through the watch");
        yield* fake.titled(marker);
        const holder = yield* leaseOwner(userId);
        assert.include(["left", "right"], holder);
        assert.strictEqual(fake.openWatches(agentId), 1);

        const survivor = holder === "left" ? "right" : "left";
        yield* Fiber.interrupt(holder === "left" ? left : right);
        const second = fake.startSession(agentId, "After shutdown");
        yield* fake.titled(second);
        assert.strictEqual(yield* leaseOwner(userId), survivor);

        const closed = fake.closes(agentId) + 1;
        yield* sql`UPDATE stream_leases SET owner = 'intruder' WHERE user_id = ${userId}`;
        const before = yield* watchCursorOf(userId, agentId);
        const third = fake.startSession(agentId, "After a lost lease");
        yield* fake.signals.waitFor(`closed:${agentId}:${closed}`);
        assert.strictEqual(yield* watchCursorOf(userId, agentId), before);
        yield* fake.titled(third);
        assert.strictEqual(fake.sessions.get(third)?.metadata.title, "After a lost lease");
        assert.strictEqual(yield* leaseOwner(userId), survivor);

        for (const session of [first, second, third]) {
          assert.strictEqual(fake.patches.filter((patch) => patch.sessionId === session).length, 1);
        }
        yield* Fiber.interrupt(holder === "left" ? right : left);
      }),
    );

    it.effect("events from before the user bound Padcode reach history handlers only", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { agentId } = yield* bindUser;
        const history: Array<string> = [];
        const archivist = handler({
          name: "archivist",
          types: ["message.queued"],
          history: true,
          handle: (event) => Effect.sync(() => history.push(event.id ?? "")),
        });
        const old = fake.startSession(agentId, "History", {}, BEFORE_START);
        const oldMessage = fake.lastEvent(old);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("four", [archivist]);
            const fresh = fake.startSession(agentId, "Fresh");
            yield* fake.titled(fresh);
            const later = fake.message(old, "user.text", "Back to the old thread");
            yield* fake.signals.waitFor(`delivered:${later.id}`);
          }),
        );
        assert.strictEqual(fake.sessions.get(old)?.metadata.title, "History");
        assert.isFalse(deliveries.some((delivery) => delivery.endsWith(`:${oldMessage?.id}`)));
        assert.include(history, oldMessage?.id);
      }),
    );

    it.effect(
      "a member does not receive live notifications for events between binding and joining",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const sql = yield* SqlClient.SqlClient;
          const owner = yield* bindUser;
          const member = yield* bindUser;
          yield* sql`UPDATE users SET bound_at = '2019-01-01' WHERE user_id = ${member.userId}`;
          const session = fake.startSession(owner.agentId, "Before joining", {}, BEFORE_START);
          yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${owner.agentId}, ${member.userId})`;
          const live = fake.message(session, "user.text", "After joining");
          const received: Array<string | undefined> = [];
          const notify = handler({
            name: "notify-member",
            types: ["message.queued"],
            handle: (event, context) =>
              Effect.sync(() => {
                if (context.userId !== member.userId) return;
                received.push(event.id);
                if (event.id === live.id) fake.signals.signal(`member:${live.id}`);
              }),
          });
          yield* startConsumer("joined", [notify]);
          yield* fake.signals.waitFor(`member:${live.id}`);
          assert.deepStrictEqual(received, [live.id]);
        }),
    );

    it.effect(
      "resumes existing cursors without adopting shared author time and backfills a new member",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const sql = yield* SqlClient.SqlClient;
          const owner = yield* bindUser;
          const member = yield* bindUser;
          const sessionId = fake.startSession(
            owner.agentId,
            "Old thread",
            {
              latestUserAuthoredMessageAt: "2099-01-01T00:00:00.000Z",
            },
            BEFORE_START,
          );
          const author = (id: string) => ({ kind: "user", id });
          const old = fake.message(
            sessionId,
            "user.text",
            "Old owner message",
            null,
            BEFORE_START,
            {},
            author(owner.userId),
          );
          const reply = fake.message(
            sessionId,
            "user.text",
            "Old reply",
            null,
            BEFORE_START,
            {},
            author(member.userId),
          );
          yield* sql`INSERT INTO stream_cursors (user_id, session_id, agent_id, seq)
          VALUES (${owner.userId}, ${sessionId}, ${owner.agentId}, ${reply.seq})`;
          yield* sql`INSERT INTO stream_agent_watches (user_id, agent_id, cursor)
          VALUES (${owner.userId}, ${owner.agentId}, '0')`;
          yield* sql`INSERT INTO read_state (user_id, session_id, agent_id, marked_unread)
          VALUES (${owner.userId}, ${sessionId}, ${owner.agentId}, true)`;
          yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${owner.agentId}, ${member.userId})`;
          const marker = fake.message(sessionId, "user.text", "From a service");
          const seen: Array<string | undefined> = [];
          const after = handler({
            name: "after-activity",
            types: ["message.queued"],
            history: true,
            handle: (event, { userId }) =>
              Effect.sync(() => {
                if (userId === owner.userId) seen.push(event.id);
                fake.signals.signal(`activity:${userId}:${event.id}`);
              }),
          });
          const activity = (userId: string) => sql<{ at: Date | null; marked_unread: boolean }>`
          SELECT latest_user_authored_message_at AS at, marked_unread FROM read_state
          WHERE user_id = ${userId} AND session_id = ${sessionId}
        `;
          yield* startConsumer("resume-activity", [yield* UserMessages.personal, after]);
          for (const { userId } of [owner, member]) {
            yield* fake.signals.waitFor(`activity:${userId}:${marker.id}`);
          }
          assert.notInclude(seen, old.id);
          assert.deepStrictEqual(yield* activity(owner.userId), [
            { at: null, marked_unread: true },
          ]);
          assert.strictEqual(
            (yield* activity(member.userId))[0]?.at?.toISOString(),
            reply.recordedAt,
          );
          const next = fake.message(
            sessionId,
            "user.text",
            "New message",
            null,
            undefined,
            {},
            author(owner.userId),
          );
          yield* fake.signals.waitFor(`activity:${owner.userId}:${next.id}`);
          const [saved] = yield* activity(owner.userId);
          assert.strictEqual(saved?.at?.toISOString(), next.recordedAt);
          assert.isTrue(saved?.marked_unread);
        }),
    );

    it.effect("transient handler failures redeliver the event; others skip it", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, agentId } = yield* bindUser;
        let flaky = 0;
        const session = fake.startSession(agentId, "Retry me");
        const handlers = [
          handler({
            name: "flaky",
            types: ["message.queued"],
            handle: (event) =>
              event.sessionId !== session
                ? Effect.void
                : ++flaky <= 3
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
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("five", handlers);
            yield* fake.signals.waitFor("flaky:ok:4");
            yield* fake.titled(session);
            const next = fake.startSession(agentId, "Next");
            yield* fake.titled(next);
            const again = fake.message(session, "user.text", "Again");
            yield* fake.signals.waitFor(`delivered:${again.id}`);
          }),
        );
        assert.strictEqual(flaky, 5);
        assert.isAtLeast((yield* cursorOf(userId, session)) ?? 0, 2);
      }),
    );

    it.effect("a step that times out is postponed and held back, not retried in place", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, agentId } = yield* bindUser;
        const session = fake.startSession(agentId, "Slow view");
        let calls = 0;
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const slow = handler({
          name: "slow",
          types: ["message.queued"],
          handle: (event) =>
            event.sessionId !== session
              ? Effect.void
              : ++calls === 1
                ? Effect.never
                : Effect.sync(() => fake.signals.signal("slow:again")).pipe(
                    Effect.andThen(Effect.promise(() => gate)),
                  ),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("twelve", [slow]);
            yield* fake.signals.waitFor("slow:again");
            const [row] = yield* sql<{ readonly attempts: number; readonly hinted: boolean }>`
              SELECT attempts, hinted FROM stream_retries
              WHERE user_id = ${userId} AND session_id = ${session}
            `;
            assert.strictEqual(row?.attempts, 1);
            assert.isTrue(row?.hinted);
            release();
          }),
        );
        assert.strictEqual(calls, 2);
      }),
    );

    it.effect("a session that cannot be read waits for its retry; the others go on", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, agentId } = yield* bindUser;
        const asleep = fake.startSession(agentId, "Sleeping sandbox");
        fake.unreadable.add(asleep);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("nine");
            const awake = fake.startSession(agentId, "Awake sandbox");
            yield* fake.titled(awake);
            const retry = () =>
              sql<{ readonly attempts: number; readonly error: string }>`
                SELECT attempts, error FROM stream_retries
                WHERE user_id = ${userId} AND session_id = ${asleep}
              `;
            const [first] = yield* retry();
            assert.include(first?.error, "ApiError");
            const later = fake.startSession(agentId, "Still going");
            yield* fake.titled(later);
            assert.isUndefined(fake.sessions.get(asleep)?.metadata.title);
            fake.unreadable.delete(asleep);
            yield* fake.titled(asleep);
          }),
        );
        assert.strictEqual(fake.sessions.get(asleep)?.metadata.title, "Sleeping sandbox");
      }),
    );

    it.effect("follows agents created later and ignores other apps' agents", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, projectId, agentId } = yield* bindUser;
        const other = `${agentId}_other`;
        fake.addAgent(projectId, other, "other-app");
        const foreignSession = fake.startSession(other, "Not a Padcode thread");
        const later = `${agentId}_later`;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("six");
            const first = fake.startSession(agentId, "Known agent");
            yield* fake.titled(first);
            yield* seedServer(userId, later);
            fake.addAgent(projectId, later);
            const session = fake.startSession(later, "Later agent");
            yield* fake.titled(session);
            const marker = fake.startSession(agentId, "Marker");
            yield* fake.titled(marker);
            yield* Effect.repeat(
              Effect.sync(() => fake.openWatches(later)),
              { until: (open) => open === 1 },
            );
          }),
        );
        assert.strictEqual(fake.watches.filter((watch) => watch.agentId === agentId).length, 1);
        assert.strictEqual(fake.watches.filter((watch) => watch.agentId === later).length, 1);
        assert.isFalse(fake.watches.some((watch) => watch.agentId === other));
        assert.isUndefined(fake.sessions.get(foreignSession)?.metadata.title);
      }),
    );

    it.effect("switching from the project watch reprocesses nothing and misses nothing", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, agentId } = yield* bindUser;
        const session = fake.startSession(agentId, "Consumed before the switch");
        const first = fake.lastEvent(session);
        const gone = fake.startSession(agentId, "Deleted while nobody watched");
        const idle = fake.startSession(agentId, "Idle across the switch");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("before-switch");
            yield* fake.titled(session);
            yield* fake.titled(gone);
            yield* fake.titled(idle);
            yield* fake.signals.waitFor(`delivered:${first?.id}`);
          }),
        );
        yield* sql`DELETE FROM stream_agent_watches WHERE user_id = ${userId}`;
        yield* sql`
          UPDATE stream_cursors SET agent_id = NULL WHERE user_id = ${userId} AND session_id <> ${gone}
        `;
        const missed = fake.message(session, "user.text", "Sent while nobody watched");
        const fresh = fake.startSession(agentId, "Created while nobody watched");
        fake.remove(gone);
        const before = deliveries.length;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("after-switch");
            yield* fake.titled(fresh);
            yield* fake.signals.waitFor(`delivered:${missed.id}`);
            yield* Effect.repeat(cursorOf(userId, gone), {
              until: (cursor) => cursor === undefined,
            });
          }),
        );
        const titledGone = yield* sql`
          SELECT 1 FROM session_titles WHERE user_id = ${userId} AND session_id = ${gone}
        `;
        assert.strictEqual(titledGone.length, 0);
        const [idleRow] = yield* sql<{ readonly agent_id: string | null }>`
          SELECT agent_id FROM stream_cursors WHERE user_id = ${userId} AND session_id = ${idle}
        `;
        assert.strictEqual(idleRow?.agent_id, agentId);
        const redelivered = deliveries
          .slice(before)
          .filter((delivery) => delivery.endsWith(`:${first?.id}`));
        assert.deepStrictEqual(redelivered, []);
        assert.strictEqual(fake.patches.filter((patch) => patch.sessionId === session).length, 1);
        const [row] = yield* sql<{ readonly agent_id: string | null }>`
          SELECT agent_id FROM stream_cursors WHERE user_id = ${userId} AND session_id = ${session}
        `;
        assert.strictEqual(row?.agent_id, agentId);
      }),
    );

    it.effect("a stored cursor the agent watch refuses lists the agent again, idempotently", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, agentId } = yield* bindUser;
        const session = fake.startSession(agentId, "Before the cursor format changed");
        const first = fake.lastEvent(session);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("old-cursor");
            yield* fake.titled(session);
            yield* Effect.repeat(watchCursorOf(userId, agentId), {
              until: (cursor) => cursor !== undefined,
            });
          }),
        );
        fake.refuseCursors(agentId);
        const later = fake.message(session, "user.text", "After the upgrade");
        const before = deliveries.length;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("new-cursor");
            yield* fake.signals.waitFor(`delivered:${later.id}`);
          }),
        );
        assert.isFalse(
          deliveries.slice(before).some((delivery) => delivery.endsWith(`:${first?.id}`)),
        );
        assert.strictEqual(fake.patches.filter((patch) => patch.sessionId === session).length, 1);
      }),
    );

    it.effect(
      "writes the shared time and title once, and personal times only for the actual authors",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const sql = yield* SqlClient.SqlClient;
          const owner = yield* bindUser;
          const member = yield* bindUser;
          const session = fake.startSession(owner.agentId, "Started by someone else");
          const own = { kind: "user", id: owner.userId };
          const other = { kind: "user", id: member.userId };
          const sent = fake.message(session, "user.text", "First", null, undefined, {}, own);
          const reply = fake.message(session, "user.text", "Second", null, undefined, {}, other);
          fake.message(session, "user.text", "From a subagent", "thr_child", undefined, {}, own);
          const agent = fake.message(
            session,
            "user.text",
            "Posted by an agent",
            null,
            undefined,
            {},
            {
              kind: "agent",
              id: "agt_other",
            },
          );
          yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${owner.agentId}, ${member.userId})`;
          const after = handler({
            name: "after",
            types: ["message.queued"],
            history: true,
            handle: (event, context) =>
              Effect.sync(() => {
                if (event.id === agent.id)
                  fake.signals.signal(`after:${context.userId}:${context.projectId}`);
              }),
          });
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* startConsumer("times", [
                yield* UserMessages.make,
                yield* UserMessages.personal,
                after,
              ]);
              for (const { userId } of [owner, member]) {
                yield* fake.signals.waitFor(`after:${userId}:${owner.projectId}`);
              }
            }),
          );
          const rows = yield* sql<{ user_id: string; at: Date }>`
          SELECT user_id, latest_user_authored_message_at AS at FROM read_state
          WHERE session_id = ${session}
        `;
          assert.deepStrictEqual(
            Object.fromEntries(rows.map((row) => [row.user_id, row.at.toISOString()])),
            {
              [owner.userId]: sent.recordedAt,
              [member.userId]: reply.recordedAt,
            },
          );
          assert.deepStrictEqual(
            fake.patches
              .filter((patch) => patch.sessionId === session)
              .map((patch) => patch.metadata),
            [{ title: "Started by someone else" }, { latestUserMessageAt: agent.recordedAt }],
          );
        }),
    );

    it.effect(
      "links each pull request a thread's own gh pr create opened, unless the log changed its link since",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const { userId, agentId } = yield* bindUser;
          const pr = (number: number) => `https://github.com/acme/app/pull/${number}`;
          const key = (number: number) => prKey(pr(number));
          const session = fake.startSession(agentId, "Open a PR");
          fake.shellRun(session, "gh pr view 7 --json url --jq .url", `${pr(7)}\n`);
          fake.shellRun(session, "gh pr create --fill", `${pr(12)}\n`, "thr_child");
          const created = fake.shellRun(
            session,
            "git push -u origin feature && gh pr create --fill",
            { output: `${pr(13)}\n`, exitCode: 0 },
          );
          for (let index = 0; index < 120; index++) {
            fake.message(session, "assistant.text", `Watching CI ${index}`);
          }
          const both = fake.shellRun(
            session,
            "gh pr create --fill && gh pr create --fill --base other",
            `${pr(18)}\n${pr(19)}\n`,
          );
          const linkedLater = fake.startSession(agentId, "Linked by hand after");
          const kept = fake.shellRun(linkedLater, "gh pr create --fill", `${pr(14)}\n`);
          fake.updateMetadata(linkedLater, {
            [key(14)]: { url: pr(14), source: "manual", linkedAt: "2000-01-01T00:00:00.000Z" },
          });
          const unlinkedLater = fake.startSession(agentId, "Unlinked by hand after");
          const unlinked = fake.shellRun(unlinkedLater, "gh pr create --fill", `${pr(15)}\n`);
          for (const title of ["One", "Two", "Three"])
            fake.updateMetadata(unlinkedLater, { title });
          fake.updateMetadata(unlinkedLater, {
            [key(15)]: { url: pr(15), source: "manual", linkedAt: "2000-01-01T00:00:00.000Z" },
          });
          fake.updateMetadata(unlinkedLater, { [key(15)]: null });
          const linkedBefore = fake.startSession(agentId, "Linked by hand before");
          fake.updateMetadata(linkedBefore, {
            [key(21)]: { url: pr(21), source: "manual", linkedAt: "2000-01-01T00:00:00.000Z" },
          });
          const before = fake.shellRun(linkedBefore, "gh pr create --fill", `${pr(21)}\n`);
          const crowded = fake.startSession(agentId, "No room left in its metadata");
          fake.full.add(crowded);
          const skipped = fake.shellRun(crowded, "gh pr create --fill", `${pr(20)}\n`);
          const lagged = fake.startSession(agentId, "Two PRs, one linked by hand");
          fake.shellRun(lagged, "gh pr create --fill", `${pr(16)}\n`);
          const second = fake.shellRun(lagged, "gh pr create --fill --base other", `${pr(17)}\n`);
          fake.updateMetadata(lagged, {
            [key(16)]: { url: pr(16), source: "manual", linkedAt: "2000-01-01T00:00:00.000Z" },
          });
          const createdPullRequests = yield* CreatedPullRequests.make;
          fake.paging.limit = 2;
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* startConsumer("created-prs", [createdPullRequests]);
              for (const [linked, number] of [
                [session, 19],
                [lagged, 17],
              ] as const) {
                yield* Effect.repeat(
                  Effect.sync(() => fake.sessions.get(linked)?.metadata[key(number)]),
                  { until: (link) => link !== undefined },
                );
              }
              for (const [sessionId, result] of [
                [linkedLater, kept],
                [unlinkedLater, unlinked],
                [crowded, skipped],
                [linkedBefore, before],
              ] as const) {
                yield* Effect.repeat(cursorOf(userId, sessionId), {
                  until: (cursor) => (cursor ?? 0) >= (result.seq ?? 0),
                });
              }
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                fake.paging.limit = undefined;
              }),
            ),
          );
          const createdLink = (number: number, linkedAt: string) => ({
            [key(number)]: { url: pr(number), source: "created", linkedAt },
          });
          assert.deepStrictEqual(
            fake.patches
              .filter((patch) =>
                Object.values(patch.metadata).some(
                  (value) =>
                    typeof value === "object" &&
                    value !== null &&
                    (value as { readonly source?: unknown }).source === "created",
                ),
              )
              .map((patch) => [patch.sessionId, patch.metadata]),
            [
              [session, createdLink(13, created.recordedAt)],
              [
                session,
                { ...createdLink(18, both.recordedAt), ...createdLink(19, both.recordedAt) },
              ],
              [lagged, createdLink(17, second.recordedAt)],
            ],
          );
        }),
    );

    it.effect("never moves the times back for an older message", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { userId, agentId } = yield* bindUser;
        const queuedLater = "2099-01-01T00:00:00.000Z";
        const session = fake.startSession(agentId, "Waiting in the queue", {
          latestUserMessageAt: queuedLater,
          latestUserAuthoredMessageAt: queuedLater,
        });
        const sent = fake.message(
          session,
          "user.text",
          "Sent",
          null,
          undefined,
          {},
          {
            kind: "user",
            id: userId,
          },
        );
        const userMessages = yield* UserMessages.make;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const after = handler({
              name: "after",
              types: ["message.queued"],
              handle: (event) => Effect.sync(() => fake.signals.signal(`after:${event.id}`)),
            });
            yield* startConsumer("monotonic", [userMessages, after]);
            yield* fake.signals.waitFor(`after:${sent.id}`);
          }),
        );
        const metadata = fake.sessions.get(session)?.metadata;
        assert.strictEqual(metadata?.latestUserMessageAt, queuedLater);
        assert.strictEqual(metadata?.latestUserAuthoredMessageAt, queuedLater);
      }),
    );

    it.effect("a deleted session or agent drops its cursor and its handlers' state", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, agentId } = yield* bindUser;
        const titledRows = (sessionId: string) =>
          sql`SELECT 1 FROM session_titles WHERE user_id = ${userId} AND session_id = ${sessionId}`;
        const session = fake.startSession(agentId, "Soon gone");
        const other = fake.startSession(agentId, "Gone with its agent");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("seven");
            yield* fake.titled(session);
            yield* fake.titled(other);
            fake.remove(session);
            const marker = fake.startSession(agentId, "Marker");
            yield* fake.titled(marker);
            assert.isUndefined(yield* cursorOf(userId, session));
            assert.strictEqual((yield* titledRows(session)).length, 0);
            fake.deleteAgent(agentId);
            yield* Effect.repeat(Effect.all([titledRows(other), cursorOf(userId, other)]), {
              until: ([rows, cursor]) => rows.length === 0 && cursor === undefined,
            });
            yield* Effect.repeat(watchCursorOf(userId, agentId), {
              until: (cursor) => cursor === undefined,
            });
            assert.strictEqual(fake.openWatches(agentId), 0);
          }),
        );
      }),
    );

    it.effect("an agent that stops being a Padcode agent loses its watch but keeps its state", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const { userId, projectId, agentId } = yield* bindUser;
        const session = fake.startSession(agentId, "Still mine");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("app-changed");
            yield* fake.titled(session);
            yield* Effect.repeat(watchCursorOf(userId, agentId), {
              until: (cursor) => cursor !== undefined,
            });
            const closed = fake.closes(agentId) + 1;
            fake.setApp(agentId, "other-app");
            yield* fake.signals.waitFor(`closed:${agentId}:${closed}`);
            const probe = `${agentId}_probe`;
            yield* seedServer(userId, probe);
            fake.addAgent(projectId, probe);
            yield* Effect.repeat(
              Effect.sync(() => fake.openWatches(probe)),
              { until: (open) => open === 1 },
            );
            assert.strictEqual(fake.openWatches(agentId), 0);
          }),
        );
        assert.isDefined(yield* cursorOf(userId, session));
        const titled = yield* sql`
          SELECT 1 FROM session_titles WHERE user_id = ${userId} AND session_id = ${session}
        `;
        assert.strictEqual(titled.length, 1);
      }),
    );

    it.effect("never lists or watches the project's sessions, nor filters agents by metadata", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { agentId } = yield* bindUser;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startConsumer("spy");
            yield* fake.titled(fake.startSession(agentId, "Per-agent only"));
          }),
        );
        assert.isAbove(fake.watches.length, 0);
        assert.deepStrictEqual(fake.projectSessionCalls, []);
        assert.isFalse(fake.agentListQueries.some((query) => query.includes("metadata")));
        assert.isAbove(fake.agentSessionQueries.length, 0);
        assert.isFalse(fake.agentSessionQueries.some((query) => /metadata|order/.test(query)));
      }),
    );
  });
});
