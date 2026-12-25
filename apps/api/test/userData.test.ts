// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import { EventMessage } from "../src/contract/events.ts";
import { SETTINGS_CURSOR_HEADER, Settings } from "../src/contract/settings.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import * as Events from "../src/events.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";
import { fakeSessionsPaddock, seedServer } from "./fakes.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const DEFAULTS = Schema.decodeSync(Settings)({});
const decodeEvent = Schema.decodeUnknownEffect(EventMessage);

const makeFakePaddock = fakeSessionsPaddock();
class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/userData.test/FakePaddock",
) {}

const layerApp = HttpRouter.serve(Server.layerRoutes).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provide(
    Layer.effect(Credentials.PaddockCredentials)(
      Effect.map(FakePaddock, (fake) =>
        Credentials.PaddockCredentials.of({
          forUser: (userId) =>
            Effect.succeed({
              baseUrl: fake.url,
              projectId: `prj_${userId}`,
              credential: async () => `pdk_sk_${userId}`,
            }),
        }),
      ),
    ),
  ),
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
const signUp = Effect.gen(function* () {
  const userId = `user_s4_${run}_${++users}`;
  yield* Store.bindUser({ userId, email: null, projectId: `prj_${userId}` });
  const token = yield* Store.createSession({ userId, kind: "app" });
  const fake = yield* FakePaddock;
  const agentId = yield* seedServer(userId, `agt_${userId}`);
  fake.addAgent(`prj_${userId}`, agentId);
  const sessionId = fake.startSession(agentId, "first");
  return { userId, agentId, sessionId, headers: { authorization: `Bearer ${token}` } };
});

const webSession = Effect.fn("webSession")(function* (userId: string) {
  const token = yield* Store.createSession({ userId, kind: "web" });
  return { cookie: `padcode_session=${token}`, origin: "http://web.test" };
});

const call = (
  method: "GET" | "PATCH" | "PUT" | "DELETE",
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) =>
  Effect.gen(function* () {
    const request = HttpClientRequest.make(method)(path).pipe(
      HttpClientRequest.setHeaders(headers),
      body === undefined ? (request) => request : HttpClientRequest.bodyJsonUnsafe(body),
    );
    const response = yield* HttpClient.execute(request);
    return {
      status: response.status,
      cursor: response.headers[SETTINGS_CURSOR_HEADER],
      body: response.status === 204 ? undefined : ((yield* response.json) as any),
    };
  });

interface Frame {
  readonly id: string | undefined;
  readonly data: any;
}

const subscribe = (headers: Record<string, string>, query = "") =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(
      HttpClientRequest.get(`/events${query}`).pipe(HttpClientRequest.setHeaders(headers)),
    );
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers["content-type"], "text/event-stream");
    const frames = yield* Queue.unbounded<Frame>();
    let buffer = "";
    yield* Stream.decodeText(response.stream).pipe(
      Stream.runForEach((text) =>
        Effect.sync(() => {
          buffer += text;
          let end = buffer.indexOf("\n\n");
          while (end !== -1) {
            const lines = buffer.slice(0, end).split("\n");
            buffer = buffer.slice(end + 2);
            end = buffer.indexOf("\n\n");
            const id = lines.find((line) => line.startsWith("id: "))?.slice(4);
            const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
            if (data !== undefined) Queue.offerUnsafe(frames, { id, data: JSON.parse(data) });
          }
        }),
      ),
      Effect.forkScoped,
    );
    return Queue.take(frames).pipe(Effect.timeout("5 seconds"));
  });

describe("user data", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("settings default, patch per key, reset with null and reject bad input", () =>
      Effect.gen(function* () {
        const { headers } = yield* signUp;
        const initial = yield* call("GET", "/settings", headers);
        assert.strictEqual(initial.status, 200);
        assert.strictEqual(initial.cursor, "0");
        assert.deepStrictEqual(initial.body, DEFAULTS);

        const keybindings = [{ key: "mod+k", command: "commandPalette.toggle" }];
        const usagePriceOverrides = {
          "claude-sonnet-4-5": { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 15 },
        };
        const patched = yield* call("PATCH", "/settings", headers, {
          chatWidth: "wide",
          keybindings,
          usagePriceOverrides,
          defaultTheme: "nightfall",
          defaultAppearance: "dark",
        });
        assert.strictEqual(patched.status, 200);
        const setAt = patched.body.defaultThemeSetAt;
        assert.ok(Date.parse(setAt) > 0);
        const themeDefaults = {
          defaultTheme: "nightfall",
          defaultThemeSetAt: setAt,
          defaultAppearance: "dark",
          defaultAppearanceSetAt: setAt,
        };
        assert.deepStrictEqual(patched.body, {
          ...DEFAULTS,
          chatWidth: "wide",
          keybindings,
          usagePriceOverrides,
          ...themeDefaults,
        });

        const repicked = yield* call("PATCH", "/settings", headers, { defaultTheme: "nightfall" });
        assert.ok(repicked.body.defaultThemeSetAt > setAt);
        assert.strictEqual(repicked.body.defaultAppearanceSetAt, setAt);
        themeDefaults.defaultThemeSetAt = repicked.body.defaultThemeSetAt;

        const reset = yield* call("PATCH", "/settings", headers, {
          chatWidth: DEFAULTS.chatWidth,
          sidebarAutoSettleAfterDays: null,
        });
        assert.deepStrictEqual(reset.body, {
          ...DEFAULTS,
          keybindings,
          usagePriceOverrides,
          ...themeDefaults,
          sidebarAutoSettleAfterDays: null,
        });
        assert.deepStrictEqual((yield* call("GET", "/settings", headers)).body, reset.body);

        for (const body of [
          { speechLanguage: "xx" },
          { speechLanguage: "!!" },
          { speechLanguage: null },
          { speechCustomWords: null },
          { speechCustomWords: [{ term: "missing aliases" }] },
          { speechCustomWords: [{ term: " ", aliases: [] }] },
          { speechCustomWords: [{ term: "word", aliases: [" "] }] },
          { speechCustomWords: [{ term: "word", aliases: ["\0"] }] },
          { speechCustomWords: [{ term: "\ud800", aliases: [] }] },
          { speechCustomWords: [{ term: "x".repeat(51), aliases: [] }] },
          { speechCustomWords: [{ term: "term", aliases: ["x".repeat(51)] }] },
          { speechCustomWords: [{ term: "term", aliases: [], extra: true }] },
          {
            speechCustomWords: [
              { term: "term", aliases: Array.from({ length: 9 }, (_, i) => `${i}`) },
            ],
          },
          {
            speechCustomWords: Array.from({ length: 101 }, (_, i) => ({
              term: `${i}`,
              aliases: [],
            })),
          },
          {
            speechCustomWords: [
              { term: "Café", aliases: [] },
              { term: "Coffee", aliases: [" CAFÉ "] },
            ],
          },
          { speechProjectCustomWords: [] },
          { speechMicrophoneId: "mic" },
          { chatWidth: "huge" },
          { nope: true },
          [1],
          { fontSizeCode: 99 },
          { chatWidth: null },
          { keybindings: [{ key: "a", command: "b", extra: "x" }] },
          { hiddenThreadTags: Array.from({ length: 10_000 }, (_, i) => `tag-${i}`) },
          { favorites: [{ provider: "claude-code" }] },
          { favorites: [{ provider: "claude-code", model: "" }] },
          { defaultModelSelection: { instanceId: "claude-code" } },
          {
            defaultModelSelection: { instanceId: "claude-code", model: "m", options: [{ id: "" }] },
          },
          { providerModelPreferences: { "claude-code": { hiddenModels: [1] } } },
          {
            usagePriceOverrides: {
              m: { inputCostPerMillionTokens: -1, outputCostPerMillionTokens: 1 },
            },
          },
          { usageModelAliases: { m: "" } },
          { usageModelAliases: { " m": "n" } },
          { defaultThemeSetAt: "2026-12-15T10:00:00.000Z" },
        ]) {
          const refused = yield* call("PATCH", "/settings", headers, body);
          assert.strictEqual(refused.status, 400);
          assert.strictEqual(refused.body.error.code, "invalid_settings");
        }
      }),
    );

    it.effect("syncs recognition preferences between web and app sessions, not other users", () =>
      Effect.gen(function* () {
        const { userId, headers: app } = yield* signUp;
        const web = yield* webSession(userId);
        const appNext = yield* subscribe(app);
        const webNext = yield* subscribe(web);
        for (const next of [appNext, webNext]) assert.strictEqual((yield* next).data.type, "ready");

        const words = [{ term: "Postgres", aliases: ["post gress", "波斯特"] }];
        const saved = yield* call("PATCH", "/settings", web, { speechCustomWords: words });
        assert.strictEqual(saved.status, 200);
        assert.strictEqual(saved.body.speechLanguage, "auto");
        assert.deepStrictEqual((yield* appNext).data, {
          type: "settings.changed",
          settings: saved.body,
        });
        const changed = yield* call("PATCH", "/settings", app, { speechLanguage: "zh" });
        assert.deepStrictEqual(changed.body, {
          ...DEFAULTS,
          speechLanguage: "zh",
          speechCustomWords: words,
        });
        assert.strictEqual((yield* webNext).id, saved.cursor);
        assert.deepStrictEqual(yield* webNext, {
          id: changed.cursor,
          data: { type: "settings.changed", settings: changed.body },
        });
        assert.deepStrictEqual((yield* call("GET", "/settings", web)).body, changed.body);
        const other = yield* signUp;
        const untouched = yield* call("GET", "/settings", other.headers);
        assert.strictEqual(untouched.cursor, "0");
        assert.strictEqual(untouched.body.speechLanguage, "auto");
        assert.deepStrictEqual(untouched.body.speechCustomWords, []);
        const cleared = yield* call("PATCH", "/settings", web, {
          speechLanguage: "auto",
          speechCustomWords: [],
        });
        assert.deepStrictEqual(cleared.body, DEFAULTS);
        assert.deepStrictEqual((yield* call("GET", "/settings", app)).body, DEFAULTS);
      }),
    );

    it.effect("stores and replays a full dictionary without expanding other settings' budget", () =>
      Effect.gen(function* () {
        const { headers } = yield* signUp;
        const spelling = (n: number) => "\u0001".repeat(47) + String(n).padStart(3, "0");
        const words = Array.from({ length: 100 }, (_, i) => ({
          term: spelling(i * 9),
          aliases: Array.from({ length: 8 }, (_, j) => spelling(i * 9 + j + 1)),
        }));
        const saved = yield* call("PATCH", "/settings", headers, {
          hiddenThreadTags: ["界".repeat(20_000)],
          speechCustomWords: words,
        });
        assert.strictEqual(saved.status, 200);
        const workspace = { "agt_1:/app": { title: "App" } };
        const updated = yield* call("PATCH", "/settings/workspaces", headers, workspace);
        assert.strictEqual(updated.status, 200);
        const next = yield* subscribe(headers, `?since=${saved.cursor}`);
        const replay = yield* decodeEvent((yield* next).data);
        assert.deepStrictEqual(replay, { type: "settings.changed", settings: updated.body });
        assert.deepStrictEqual(updated.body.speechCustomWords, words);
        assert.deepStrictEqual(updated.body.workspaces, workspace);

        for (const speechCustomWords of [[], [{ term: "界", aliases: [] }], words]) {
          const refused = yield* call("PATCH", "/settings", headers, {
            hiddenThreadTags: ["界".repeat(22_000)],
            speechCustomWords,
          });
          assert.strictEqual(refused.status, 400);
          assert.strictEqual(refused.body.error.code, "invalid_settings");
        }
        const overflow = yield* call("PATCH", "/settings", headers, {
          threadDetailsOrder: ["x".repeat(50_000)],
        });
        assert.strictEqual(overflow.status, 400);
        const stored = yield* call("GET", "/settings", headers);
        assert.strictEqual(stored.cursor, updated.cursor);
        assert.deepStrictEqual(stored.body, updated.body);
      }),
    );

    it.effect("invalidates voice config only for the owner's web and app sessions", () =>
      Effect.gen(function* () {
        const { userId, headers: app } = yield* signUp;
        const web = yield* webSession(userId);
        const { headers: other } = yield* signUp;
        const appNext = yield* subscribe(app);
        const webNext = yield* subscribe(web);
        const otherNext = yield* subscribe(other);
        for (const next of [appNext, webNext, otherNext])
          assert.strictEqual((yield* next).data.type, "ready");

        const save = (headers: Record<string, string>) =>
          call("PUT", "/voice/config", headers, {
            provider: "openai",
            apiKey: `${NodeCrypto.randomBytes(16).toString("hex")}same`,
          });
        const first = yield* save(web);
        assert.strictEqual(first.status, 200);
        assert.deepStrictEqual((yield* call("GET", "/voice/config", app)).body, first.body);
        assert.strictEqual((yield* call("GET", "/settings", app)).cursor, "1");
        const rotated = yield* save(app);
        assert.strictEqual(rotated.status, 200);
        assert.strictEqual(rotated.body.maskedKey, first.body.maskedKey);
        assert.notStrictEqual(rotated.body.revision, first.body.revision);
        assert.deepStrictEqual((yield* call("GET", "/voice/config", web)).body, rotated.body);
        assert.strictEqual((yield* call("GET", "/voice/config", other)).body.configured, false);
        assert.strictEqual((yield* call("DELETE", "/voice/config", web)).status, 204);
        assert.strictEqual((yield* call("GET", "/voice/config", app)).body.configured, false);
        for (const next of [appNext, webNext]) {
          for (const id of ["1", "2", "3"]) {
            const frame = yield* next;
            assert.deepStrictEqual(frame, { id, data: { type: "voice.changed" } });
            assert.deepStrictEqual(yield* decodeEvent(frame.data), frame.data);
          }
        }
        const untouched = yield* call("GET", "/settings", other);
        assert.strictEqual(untouched.cursor, "0");
        const own = yield* call("PATCH", "/settings", other, { wordWrap: false });
        assert.deepStrictEqual(yield* otherNext, {
          id: "1",
          data: { type: "settings.changed", settings: own.body },
        });
      }),
    );

    it.effect("turning an auto-settle rule off clears its clock and on again restarts it", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { userId, headers } = yield* signUp;
        yield* sql`
          UPDATE users SET auto_settle_idle_since = now() - interval '90 days',
            auto_settle_merge_since = now() - interval '90 days'
          WHERE user_id = ${userId}
        `;
        const clocks = Effect.gen(function* () {
          const [row] = yield* sql<{
            readonly idle: string | null;
            readonly merge: string | null;
          }>`
            SELECT
              CASE WHEN auto_settle_idle_since IS NULL THEN 'off'
                WHEN auto_settle_idle_since > now() - interval '1 minute' THEN 'restarted'
                ELSE 'kept' END AS idle,
              CASE WHEN auto_settle_merge_since IS NULL THEN 'off'
                WHEN auto_settle_merge_since > now() - interval '1 minute' THEN 'restarted'
                ELSE 'kept' END AS merge
            FROM users WHERE user_id = ${userId}
          `;
          return row;
        });

        yield* call("PATCH", "/settings", headers, { sidebarAutoSettleAfterDays: 3 });
        assert.deepStrictEqual(yield* clocks, { idle: "kept", merge: "kept" });
        yield* call("PATCH", "/settings", headers, { sidebarAutoSettleAfterDays: null });
        assert.deepStrictEqual(yield* clocks, { idle: "off", merge: "kept" });
        yield* call("PATCH", "/settings", headers, { sidebarAutoSettleAfterDays: 5 });
        yield* call("PATCH", "/settings", headers, { sidebarAutoSettleOnMerge: false });
        assert.deepStrictEqual(yield* clocks, { idle: "restarted", merge: "off" });
        yield* call("PATCH", "/settings", headers, { sidebarAutoSettleOnMerge: true });
        assert.deepStrictEqual(yield* clocks, { idle: "restarted", merge: "restarted" });
      }),
    );

    it.effect("default model, model favorites, hidden models and order are kept per user", () =>
      Effect.gen(function* () {
        const { headers } = yield* signUp;
        const favorites = [{ provider: "claude-code", model: "claude-opus-5-5" }];
        const defaultModelSelection = {
          instanceId: "claude-code",
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "high" }],
        };
        const patched = yield* call("PATCH", "/settings", headers, {
          defaultModelSelection,
          favorites,
          providerModelPreferences: { "claude-code": { hiddenModels: ["claude-haiku-5-5"] } },
        });
        assert.strictEqual(patched.status, 200);
        const expected = {
          ...DEFAULTS,
          defaultModelSelection,
          favorites,
          providerModelPreferences: {
            "claude-code": { hiddenModels: ["claude-haiku-5-5"], modelOrder: [] },
          },
        };
        assert.deepStrictEqual(patched.body, expected);
        assert.deepStrictEqual((yield* call("GET", "/settings", headers)).body, expected);

        const other = yield* signUp;
        assert.deepStrictEqual((yield* call("GET", "/settings", other.headers)).body, DEFAULTS);
      }),
    );

    it.effect("keeps workspace records by agent and folder, and refuses malformed ones", () =>
      Effect.gen(function* () {
        const { headers } = yield* signUp;
        const workspaces = {
          "agt_1:/home/user/workspace/app": {
            title: "App",
            pinnedAt: "2026-12-15T10:00:00.000Z",
            projectIcon: { kind: "emoji", emoji: "🚀" },
            scripts: [{ id: "test", name: "Test", command: "pnpm test", icon: "test" }],
            defaultThreadEnvMode: "local",
          },
        };
        const patched = yield* call("PATCH", "/settings/workspaces", headers, workspaces);
        assert.strictEqual(patched.status, 200);
        assert.deepStrictEqual(patched.body.workspaces, workspaces);
        assert.deepStrictEqual(
          (yield* call("GET", "/settings", headers)).body.workspaces,
          workspaces,
        );

        for (const bad of [
          { "agt_1/home/user/x": {} },
          { "agt_1:relative": {} },
          { "agt_1:/home/user/x": { title: " App " } },
          { "agt_1:/home/user/x": { pinnedAt: "yesterday" } },
          { "agt_1:/home/user/x": { defaultThreadEnvMode: "cloud" } },
          { "agt_1:/home/user/x": { color: "red" } },
          { "agt_1:/home/user/x": { defaultModelSelection: { instanceId: "x", model: "y" } } },
        ]) {
          const refused = yield* call("PATCH", "/settings/workspaces", headers, bad);
          assert.strictEqual(refused.status, 400);
        }
        const whole = yield* call("PATCH", "/settings", headers, { workspaces: {} });
        assert.strictEqual(whole.status, 400);
      }),
    );

    it.effect("merges workspace changes field by field, so edits from two devices both land", () =>
      Effect.gen(function* () {
        const { headers } = yield* signUp;
        const app = "agt_1:/home/user/workspace/app";
        const api = "agt_1:/home/user/workspace/api";
        yield* call("PATCH", "/settings/workspaces", headers, {
          [app]: { title: "App", scripts: [{ id: "x", future: true }] },
          [api]: { title: "Api" },
        });
        yield* Effect.all(
          [
            call("PATCH", "/settings/workspaces", headers, {
              [app]: { pinnedAt: "2026-12-15T10:00:00.000Z" },
            }),
            call("PATCH", "/settings/workspaces", headers, { [app]: { title: "Renamed" } }),
            call("PATCH", "/settings/workspaces", headers, {
              [api]: { archivedAt: "2026-12-15T11:00:00.000Z" },
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual((yield* call("GET", "/settings", headers)).body.workspaces, {
          [app]: {
            title: "Renamed",
            scripts: [{ id: "x", future: true }],
            pinnedAt: "2026-12-15T10:00:00.000Z",
          },
          [api]: { title: "Api", archivedAt: "2026-12-15T11:00:00.000Z" },
        });

        const cleared = yield* call("PATCH", "/settings/workspaces", headers, {
          [app]: { title: null, scripts: null, pinnedAt: null },
          [api]: null,
        });
        assert.deepStrictEqual(cleared.body.workspaces, {});
      }),
    );

    it.effect("concurrent patches of different keys both land", () =>
      Effect.gen(function* () {
        const { headers } = yield* signUp;
        yield* Effect.all(
          [
            call("PATCH", "/settings", headers, { diffLayout: "split" }),
            call("PATCH", "/settings", headers, { wordWrap: false }),
            call("PATCH", "/settings", headers, { timestampFormat: "24-hour" }),
          ],
          { concurrency: "unbounded" },
        );
        const { body } = yield* call("GET", "/settings", headers);
        assert.strictEqual(body.diffLayout, "split");
        assert.strictEqual(body.wordWrap, false);
        assert.strictEqual(body.timestampFormat, "24-hour");
      }),
    );

    it.effect("read state records visits and unread marks per user", () =>
      Effect.gen(function* () {
        const alice = yield* signUp;
        const bob = yield* signUp;
        const visited = yield* call("PUT", `/read-state/${alice.sessionId}`, alice.headers, {
          lastVisitedAt: "2026-12-01T10:00:00.000000Z",
          markedUnread: false,
        });
        assert.strictEqual(visited.status, 200);
        assert.deepStrictEqual(visited.body, {
          sessionId: alice.sessionId,
          lastVisitedAt: "2026-12-01T10:00:00.000000Z",
          markedUnread: false,
        });

        const unread = yield* call("PUT", `/read-state/${alice.sessionId}`, alice.headers, {
          markedUnread: true,
        });
        assert.deepStrictEqual(unread.body, { ...visited.body, markedUnread: true });

        const older = yield* call("PUT", `/read-state/${alice.sessionId}`, alice.headers, {
          lastVisitedAt: "2026-11-01T10:00:00+02:00",
        });
        assert.strictEqual(older.body.lastVisitedAt, "2026-12-01T10:00:00.000000Z");

        const second = (yield* FakePaddock).startSession(alice.agentId, "second");
        const future = yield* call("PUT", `/read-state/${second}`, alice.headers, {
          lastVisitedAt: "2999-01-01T00:00:00Z",
        });
        assert.isTrue(future.body.lastVisitedAt < "2999-01-01");

        const listed = yield* call("GET", "/read-state", alice.headers);
        assert.deepStrictEqual(
          listed.body.readState.map((entry: { sessionId: string }) => entry.sessionId),
          [alice.sessionId, second].sort(),
        );
        assert.deepStrictEqual((yield* call("GET", "/read-state", bob.headers)).body, {
          readState: [],
        });

        const badId = yield* call("PUT", "/read-state/a.b", alice.headers, { markedUnread: true });
        assert.strictEqual(badId.status, 400);
        for (const lastVisitedAt of ["yesterday", "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z"]) {
          const badBody = yield* call("PUT", `/read-state/${alice.sessionId}`, alice.headers, {
            lastVisitedAt,
          });
          assert.strictEqual(badBody.status, 400);
        }
      }),
    );

    it.effect("keeps each member's list placement of a shared session to themselves", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const alice = yield* signUp;
        const bob = yield* signUp;
        yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${alice.agentId}, ${bob.userId})`;
        const path = `/read-state/${alice.sessionId}`;
        const visit = { lastVisitedAt: "2026-12-01T10:00:00.000000Z", markedUnread: false };
        yield* call("PUT", path, alice.headers, visit);
        yield* call("PUT", path, bob.headers, visit);

        const pinned = yield* call("PUT", path, alice.headers, {
          pinned: true,
          pinOrder: "m",
          settled: false,
          snoozedUntil: null,
          unsettled: true,
        });
        assert.strictEqual(pinned.status, 200);
        const { pinnedAt, unsettledAt, ...rest } = pinned.body;
        assert.deepStrictEqual(rest, { sessionId: alice.sessionId, ...visit, pinOrder: "m" });
        assert.strictEqual(pinnedAt, unsettledAt);
        const [stamped] = yield* sql<{ readonly fresh: boolean }>`
          SELECT ${pinnedAt}::timestamptz BETWEEN now() - interval '1 minute' AND now() AS fresh
        `;
        assert.isTrue(stamped?.fresh);

        const bobs = yield* call("PUT", path, bob.headers, {
          settled: true,
          activeOrder: "c",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
          autoSettle: false,
        });
        assert.strictEqual(bobs.body.pinnedAt, undefined);
        assert.strictEqual(bobs.body.activeOrder, "c");
        assert.strictEqual(bobs.body.snoozedUntil, "2999-01-01T00:00:00.000Z");
        assert.isString(bobs.body.settledAt);
        assert.isString(bobs.body.autoSettleDisabledAt);

        const listed = (headers: Record<string, string>) =>
          Effect.map(call("GET", "/read-state", headers), ({ body }) => body.readState[0]);
        assert.deepStrictEqual(yield* listed(alice.headers), pinned.body);
        assert.deepStrictEqual(yield* listed(bob.headers), bobs.body);

        const visited = yield* call("PUT", path, alice.headers, {
          lastVisitedAt: "2026-12-02T10:00:00.000000Z",
          markedUnread: true,
        });
        assert.deepStrictEqual(visited.body, {
          ...pinned.body,
          lastVisitedAt: "2026-12-02T10:00:00.000000Z",
          markedUnread: true,
        });
        const unpinned = yield* call("PUT", path, alice.headers, {
          pinned: false,
          pinOrder: null,
          autoSettle: true,
        });
        assert.strictEqual(unpinned.body.pinnedAt, undefined);
        assert.strictEqual(unpinned.body.pinOrder, undefined);
        assert.strictEqual(unpinned.body.unsettledAt, unsettledAt);
        assert.deepStrictEqual(yield* listed(bob.headers), bobs.body);

        for (const key of ["n", "aan", "gn", "0lhqzrkdmbcn", "0n"]) {
          const reordered = yield* call("PUT", path, alice.headers, {
            pinOrder: key,
            activeOrder: key,
          });
          assert.deepStrictEqual([reordered.body.pinOrder, reordered.body.activeOrder], [key, key]);
        }
        const carol = yield* signUp;
        for (const [headers, sessionId] of [
          [carol.headers, alice.sessionId],
          [bob.headers, carol.sessionId],
        ] as const) {
          const refused = yield* call("PUT", `/read-state/${sessionId}`, headers, { pinned: true });
          assert.strictEqual(refused.status, 404);
        }
        assert.deepStrictEqual(
          (yield* call("GET", "/read-state", carol.headers)).body.readState,
          [],
        );
        assert.deepStrictEqual(yield* listed(bob.headers), bobs.body);

        for (const body of [
          { userId: bob.userId, pinned: true },
          { latestUserAuthoredMessageAt: "2026-12-02T10:00:00.000Z" },
          { pinnedAt: "2026-12-02T10:00:00.000Z" },
          { settledAt: "2026-12-02T10:00:00.000Z" },
          { unsettled: false },
          { pinOrder: "M" },
          { pinOrder: "ba" },
          { pinOrder: "0" },
          { activeOrder: "00n" },
          { activeOrder: "" },
          { snoozedUntil: "tomorrow" },
        ]) {
          assert.strictEqual(
            (yield* call("PUT", path, bob.headers, body)).status,
            400,
            JSON.stringify(body),
          );
        }
        assert.deepStrictEqual(yield* listed(bob.headers), bobs.body);
      }),
    );

    it.effect("keeps visits personal and resyncs instead of replaying revoked session state", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const alice = yield* signUp;
        const bob = yield* signUp;
        const mark = call("PUT", `/read-state/${alice.sessionId}`, bob.headers, {
          markedUnread: true,
        });
        assert.strictEqual((yield* mark).status, 404);
        yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${alice.agentId}, ${bob.userId})`;
        assert.strictEqual((yield* mark).status, 200);
        assert.deepStrictEqual(
          (yield* call("GET", "/read-state", alice.headers)).body.readState,
          [],
        );
        const replay = Effect.scoped(Effect.flatten(subscribe(bob.headers, "?since=0")));
        assert.strictEqual((yield* replay).data.readState.sessionId, alice.sessionId);
        yield* Events.publish(bob.userId, {
          type: "queue.changed",
          queue: {
            sessionId: alice.sessionId,
            held: true,
            revision: 1,
            messages: [],
          },
        });
        yield* sql`DELETE FROM server_members WHERE user_id = ${bob.userId}`;
        assert.strictEqual((yield* mark).status, 404);
        assert.deepStrictEqual((yield* call("GET", "/read-state", bob.headers)).body.readState, []);
        for (const since of [0, 1]) {
          const frame = yield* Effect.scoped(
            Effect.flatten(subscribe(bob.headers, `?since=${since}`)),
          );
          assert.deepStrictEqual(frame.data, { type: "resync", cursor: 2 });
        }
      }),
    );

    it.effect(
      "resyncs a long authorized backlog or large task list without delaying server changes",
      () =>
        Effect.gen(function* () {
          const user = yield* signUp;
          const fake = yield* FakePaddock;
          const sessions = Array.from({ length: 12 }, (_, i) =>
            fake.startSession(user.agentId, `session ${i}`),
          );
          for (const sessionId of sessions) {
            yield* Events.publish(user.userId, {
              type: "readState.changed",
              readState: { sessionId, lastVisitedAt: null, markedUnread: true },
            });
          }
          const since = yield* Events.publish(user.userId, { type: "servers.changed" });
          const backlog = yield* Effect.scoped(Effect.flatten(subscribe(user.headers, "?since=0")));
          assert.deepStrictEqual(backlog.data, { type: "resync", cursor: since });
          const cursor = yield* Events.publish(user.userId, {
            type: "scheduledTasks.changed",
            list: {
              timeZone: null,
              tasks: sessions.map((sessionId) => ({
                id: `task_${sessionId}`,
                agentId: user.agentId,
                sessionId,
                cwd: null,
                title: "Follow up",
                prompt: "Check status",
                enabled: false,
                schedule: { type: "interval", everyMs: 60_000 },
                newSession: { config: {} },
                nextRunAt: null,
                lastRunAt: null,
                lastRunStatus: "never",
                lastRunError: null,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
              })),
            },
          });
          const list = yield* Effect.scoped(
            Effect.flatten(subscribe(user.headers, `?since=${since}`)),
          );
          assert.deepStrictEqual(list.data, { type: "resync", cursor });
        }),
    );

    it.effect("two subscribers of a user get each change, other users do not", () =>
      Effect.gen(function* () {
        const alice = yield* signUp;
        const bob = yield* signUp;
        const first = yield* subscribe(alice.headers);
        const second = yield* subscribe(alice.headers);
        const other = yield* subscribe(bob.headers);
        for (const next of [first, second, other]) {
          assert.deepStrictEqual((yield* next).data, { type: "ready", cursor: 0 });
        }

        const patched = yield* call("PATCH", "/settings", alice.headers, { chatWidth: "full" });
        assert.strictEqual(patched.cursor, "1");
        yield* call("PUT", `/read-state/${bob.sessionId}`, bob.headers, { markedUnread: true });
        const pinned = yield* call("PUT", `/read-state/${alice.sessionId}`, alice.headers, {
          pinned: true,
          pinOrder: "m",
        });
        assert.strictEqual((yield* call("GET", "/settings", alice.headers)).cursor, "2");

        for (const next of [first, second]) {
          const frame = yield* next;
          assert.strictEqual(frame.id, patched.cursor);
          assert.strictEqual(frame.data.type, "settings.changed");
          assert.strictEqual(frame.data.settings.chatWidth, "full");
          const placed = yield* next;
          assert.strictEqual(placed.data.type, "readState.changed");
          assert.deepStrictEqual(placed.data.readState, pinned.body);
        }
        const bobs = yield* other;
        assert.strictEqual(bobs.data.type, "readState.changed");
        assert.strictEqual(bobs.data.readState.sessionId, bob.sessionId);
      }),
    );

    it.effect("an event published outside a request reaches subscribers through NOTIFY", () =>
      Effect.gen(function* () {
        const alice = yield* signUp;
        const next = yield* subscribe(alice.headers);
        yield* next;
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Events.publish(alice.userId, {
            type: "readState.changed",
            readState: { sessionId: alice.sessionId, lastVisitedAt: null, markedUnread: true },
          }),
        );
        const frame = yield* next;
        assert.strictEqual(frame.id, "1");
        assert.strictEqual(frame.data.readState.sessionId, alice.sessionId);
      }),
    );

    it.effect("another replica's hub is woken through Postgres", () =>
      Effect.gen(function* () {
        const alice = yield* signUp;
        const replica = Context.get(yield* Layer.build(Events.layerHub), Events.EventHub);
        const wakeups = yield* replica.subscribe(alice.userId);
        assert.strictEqual(replica.streams(alice.userId), 1);
        yield* call("PATCH", "/settings", alice.headers, { wordWrap: false });
        yield* Queue.take(wakeups).pipe(Effect.timeout("5 seconds"));
      }),
    );

    it.effect("streams survive a lost LISTEN connection", () =>
      Effect.gen(function* () {
        const alice = yield* signUp;
        const next = yield* subscribe(alice.headers);
        yield* next;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND query LIKE 'LISTEN%'
        `;
        yield* call("PATCH", "/settings", alice.headers, { wordWrap: false });
        const frame = yield* next;
        assert.strictEqual(frame.data.type, "settings.changed");
      }),
    );

    it.effect("a reconnect resumes after the last seen cursor", () =>
      Effect.gen(function* () {
        const alice = yield* signUp;
        const seen = yield* Effect.scoped(
          Effect.gen(function* () {
            const next = yield* subscribe(alice.headers);
            yield* call("PATCH", "/settings", alice.headers, { wordWrap: false });
            yield* next;
            return yield* next;
          }),
        );
        assert.strictEqual(seen.id, "1");

        yield* call("PATCH", "/settings", alice.headers, { fontSizeCode: 15 });
        yield* call("PUT", `/read-state/${alice.sessionId}`, alice.headers, { markedUnread: true });

        for (const headersOrQuery of [
          { headers: { ...alice.headers, "last-event-id": "1" }, query: "" },
          { headers: alice.headers, query: "?since=1" },
        ]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const next = yield* subscribe(headersOrQuery.headers, headersOrQuery.query);
              const settings = yield* next;
              assert.strictEqual(settings.id, "2");
              assert.strictEqual(settings.data.settings.fontSizeCode, 15);
              const readState = yield* next;
              assert.strictEqual(readState.id, "3");
              assert.strictEqual(readState.data.readState.sessionId, alice.sessionId);
              assert.deepStrictEqual((yield* next).data, { type: "ready", cursor: 3 });
            }),
          );
        }
      }),
    );

    it.effect("a cursor the log no longer covers asks the client to resync", () =>
      Effect.gen(function* () {
        const alice = yield* signUp;
        for (const fontSizeCode of [11, 12, 13]) {
          yield* call("PATCH", "/settings", alice.headers, { fontSizeCode });
        }
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM user_events WHERE user_id = ${alice.userId} AND seq <= 2`;

        for (const since of ["0", "1", "9"]) {
          const frame = yield* Effect.scoped(
            Effect.flatten(subscribe(alice.headers, `?since=${since}`)),
          );
          assert.deepStrictEqual(frame, { id: "3", data: { type: "resync", cursor: 3 } });
        }
        const covered = yield* Effect.scoped(Effect.flatten(subscribe(alice.headers, "?since=2")));
        assert.strictEqual(covered.id, "3");
        assert.strictEqual(covered.data.settings.fontSizeCode, 13);
      }),
    );

    it.effect("requires a signed-in user and a numeric cursor", () =>
      Effect.gen(function* () {
        for (const path of ["/settings", "/read-state", "/events"]) {
          const response = yield* HttpClient.execute(HttpClientRequest.get(path));
          assert.strictEqual(response.status, 401);
        }
        const alice = yield* signUp;
        const bad = yield* call("GET", "/events?since=abc", alice.headers);
        assert.strictEqual(bad.status, 400);
        assert.strictEqual(bad.body.error.code, "invalid_cursor");
      }),
    );
  });
});
