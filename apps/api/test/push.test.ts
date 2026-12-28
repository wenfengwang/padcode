// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import type * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type Event, Paddock } from "@paddockai/server";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import { makeApns } from "../src/push/apns.ts";
import * as Push from "../src/push/handler.ts";
import * as PushSenders from "../src/push/senders.ts";
import * as Queue from "../src/queue/queue.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";
import type { StreamContext } from "../src/streams/handlers.ts";
import { seedServer } from "./fakes.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PREFIX = `s7_${run}_`;
const OWNER = `${PREFIX}owner`;
const BUNDLE_ID = "dev.padcode.app";
const PACKAGE = "dev.padcode.android";
const FCM_PROJECT = "padcode-test";
const FCM_EMAIL = "push@padcode-test.iam.gserviceaccount.com";
const FCM_ERROR = "type.googleapis.com/google.firebase.fcm.v1.FcmError";

const apnsKeys = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const fcmKeys = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = (key: NodeCrypto.KeyObject) => key.export({ format: "pem", type: "pkcs8" }).toString();

const verifyJwt = (jwt: string, key: NodeCrypto.KeyObject, ecdsa: boolean) => {
  const [header, claims, signature] = jwt.split(".");
  const valid = NodeCrypto.verify(
    "sha256",
    Buffer.from(`${header}.${claims}`),
    ecdsa ? { key, dsaEncoding: "ieee-p1363" } : key,
    Buffer.from(signature ?? "", "base64url"),
  );
  return {
    valid,
    header: JSON.parse(Buffer.from(header ?? "", "base64url").toString()),
    claims: JSON.parse(Buffer.from(claims ?? "", "base64url").toString()),
  };
};

interface ApnsRequest {
  readonly environment: "sandbox" | "production";
  readonly token: string;
  readonly headers: NodeHttp2.IncomingHttpHeaders;
  readonly body: any;
}

interface FcmRequest {
  readonly authorization: string | undefined;
  readonly body: any;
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

const listen = <S extends NodeHttp.Server | NodeHttp2.Http2Server>(server: S) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<S>((resolve) => {
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
  ).pipe(
    Effect.map((server) => `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`),
  );

const makeFakes = Effect.gen(function* () {
  const apnsRequests: Array<ApnsRequest> = [];
  const apnsReplies = new Map<string, { readonly status: number; readonly reason: string }>();
  const fcmRequests: Array<FcmRequest> = [];
  const fcmAssertions: Array<string> = [];
  const fcmReplies = new Map<string, { readonly status: number; readonly body: unknown }>();
  const sessions = new Map<string, Record<string, unknown>>();
  const paddockRequests: Array<string> = [];
  const failing = new Map<string, number>();
  const refused = new Set<string>();
  const beforeView = new Map<string, () => Promise<unknown>>();
  // Child threads and tasks a snapshot leaves out (ended, started before its page), by
  // `${sessionId}/threads|tasks/${id}`: only a read by id gets them.
  const offPage = new Map<string, Record<string, unknown>>();

  const apnsServer = (environment: "sandbox" | "production") => {
    const server = NodeHttp2.createServer();
    const open = new Set<NodeHttp2.ServerHttp2Session>();
    server.on("session", (session) => {
      open.add(session);
      session.on("close", () => open.delete(session));
    });
    server.on("close", () => {
      for (const session of open) session.destroy();
    });
    server.on("stream", (stream, headers) => {
      const chunks: Array<Buffer> = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () => {
        const token = String(headers[":path"]).split("/").pop() ?? "";
        apnsRequests.push({
          environment,
          token,
          headers,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
        const reply = apnsReplies.get(token);
        stream.respond({ ":status": reply?.status ?? 200, "apns-id": "apns-test" });
        stream.end(reply === undefined ? "" : JSON.stringify({ reason: reply.reason }));
      });
    });
    return server;
  };
  const sandbox = yield* listen(apnsServer("sandbox"));
  const production = yield* listen(apnsServer("production"));

  const fcm = yield* listen(
    NodeHttp.createServer(async (req, res) => {
      const body = await readBody(req);
      if (req.url === "/token") {
        fcmAssertions.push(new URLSearchParams(body).get("assertion") ?? "");
        return send(res, 200, { access_token: "ya29.test", expires_in: 3600 });
      }
      if (req.url === `/v1/projects/${FCM_PROJECT}/messages:send`) {
        const parsed = JSON.parse(body);
        fcmRequests.push({ authorization: req.headers.authorization, body: parsed });
        const reply = fcmReplies.get(parsed.message.token);
        return send(res, reply?.status ?? 200, reply?.body ?? { name: "projects/x/messages/1" });
      }
      send(res, 404, {});
    }),
  );

  const paddock = yield* listen(
    NodeHttp.createServer(async (req, res) => {
      paddockRequests.push(req.url ?? "");
      const parts = (req.url ?? "").split("?")[0]?.split("/").filter(Boolean) ?? [];
      const sessionId = parts[2] ?? "";
      if (parts[1] === "agents" && sessionId === `agt_${PREFIX}`) {
        return send(res, 200, {
          id: sessionId,
          projectId: `prj_${OWNER}`,
          metadata: { app: "padcode" },
        });
      }
      if (parts[1] === "projects" && parts[3] === "tokens") {
        return send(res, 200, {
          ...JSON.parse(await readBody(req)),
          projectId: `prj_${OWNER}`,
          agents: [`agt_${PREFIX}`],
          token: "pdk_at_test",
        });
      }
      const session = sessions.get(sessionId);
      if (session !== undefined && req.method === "POST" && parts[3] === "messages") {
        return refused.has(sessionId)
          ? send(res, 422, {
              error: { code: "invalid", message: "refused", reason: "bad_message", details: {} },
            })
          : send(res, 200, {});
      }
      if (session !== undefined && parts.length === 3) return send(res, 200, session);
      if (session !== undefined && parts.length === 5 && req.method === "GET") {
        const held = (session[parts[3] ?? ""] as Array<{ id: string }> | undefined)?.find(
          (child) => child.id === parts[4],
        );
        const child = held ?? offPage.get(`${sessionId}/${parts[3]}/${parts[4]}`);
        return child === undefined
          ? send(res, 404, {
              error: { code: "not_found", message: "no such child", reason: null, details: {} },
            })
          : send(res, 200, child);
      }
      const hook = parts[3] === "view" ? beforeView.get(sessionId) : undefined;
      if (hook !== undefined) {
        beforeView.delete(sessionId);
        await hook();
      }
      if ((failing.get(sessionId) ?? 0) > 0) {
        failing.set(sessionId, (failing.get(sessionId) ?? 0) - 1);
        return send(res, 500, {
          error: { code: "internal", message: "view failed", reason: null, details: {} },
        });
      }
      if (session === undefined || parts[3] !== "view") {
        return send(res, 404, {
          error: { code: "not_found", message: "no such session", reason: null, details: {} },
        });
      }
      send(res, 200, session);
    }),
  );

  return {
    urls: { sandbox, production, fcm, paddock },
    apnsRequests,
    apnsReplies,
    fcmRequests,
    fcmAssertions,
    fcmReplies,
    sessions,
    paddockRequests,
    failing,
    refused,
    beforeView,
    offPage,
  };
});

class Fakes extends Context.Service<Fakes, Effect.Success<typeof makeFakes>>()(
  "@t3tools/padcode-api/test/push.test/Fakes",
) {}

const layerFakes = Layer.effect(Fakes)(makeFakes);

const layerCredentials = Layer.effect(Credentials.PaddockCredentials)(
  Effect.map(Fakes, (fakes) =>
    Credentials.PaddockCredentials.of({
      forUser: (userId) =>
        Effect.succeed({
          baseUrl: fakes.urls.paddock,
          projectId: `prj_${userId}`,
          credential: () => Promise.resolve("pdk_sk_test"),
        }),
    }),
  ),
);

const layerEndpoints = Layer.effect(PushSenders.PushEndpoints)(
  Effect.map(Fakes, (fakes) => ({
    apns: { sandbox: fakes.urls.sandbox, production: fakes.urls.production },
    fcm: { token: `${fakes.urls.fcm}/token`, api: fakes.urls.fcm },
  })),
);

const layerCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM users WHERE user_id LIKE ${"s7\\_%"}`;
    yield* Store.bindUser({ userId: OWNER, email: null, projectId: `prj_${OWNER}` });
    yield* seedServer(OWNER, `agt_${PREFIX}`);
  }),
);

const layerApp = Layer.mergeAll(
  HttpRouter.serve(Server.layerRoutes).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
  PushSenders.layer,
  layerCleanup,
).pipe(
  Layer.provideMerge(layerEndpoints),
  Layer.provideMerge(layerCredentials),
  Layer.provideMerge(layerFakes),
  Layer.provideMerge(Db.layer),
  Layer.provideMerge(ApiConfig.layer),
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
        APNS_KEY_ID: "KEY1234567",
        APNS_TEAM_ID: "TEAM123456",
        APNS_PRIVATE_KEY: pem(apnsKeys.privateKey),
        APNS_BUNDLE_IDS: `${BUNDLE_ID}, dev.padcode.app.dev`,
        FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
          type: "service_account",
          project_id: FCM_PROJECT,
          client_email: FCM_EMAIL,
          private_key: pem(fcmKeys.privateKey),
        }),
      }),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

let users = 0;
const signUp = Effect.gen(function* () {
  const userId = `${PREFIX}user_${++users}`;
  yield* Store.bindUser({ userId, email: null, projectId: `prj_${userId}` });
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${`agt_${PREFIX}`}, ${userId})`;
  const token = yield* Store.createSession({ userId, kind: "app" });
  return { userId, headers: { authorization: `Bearer ${token}` } };
});

const request = (
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(
      HttpClientRequest.make(method)(path).pipe(
        HttpClientRequest.setHeaders(headers),
        body === undefined ? (r) => r : HttpClientRequest.bodyJsonUnsafe(body),
      ),
    );
    const text = yield* response.text;
    return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as any) };
  });

const apnsToken = () => NodeCrypto.randomBytes(32).toString("hex");
const fcmToken = () => `fcm_${NodeCrypto.randomBytes(24).toString("base64url")}:APA91b`;

const registerIos = (headers: Record<string, string>, token = apnsToken(), extra = {}) =>
  request("POST", "/push/devices", headers, {
    platform: "ios",
    token,
    appId: BUNDLE_ID,
    environment: "sandbox",
    deviceName: "Test iPhone",
    appVersion: "1.2.3",
    ...extra,
  });

const registerAndroid = (headers: Record<string, string>, token = fcmToken()) =>
  request("POST", "/push/devices", headers, { platform: "android", token, appId: PACKAGE });

let counter = 0;
const startSession = (title: string | null, resultText: string | null) =>
  Effect.gen(function* () {
    const fakes = yield* Fakes;
    const n = ++counter;
    const sessionId = `ses_${PREFIX}${n}`;
    const turnId = `trn_${PREFIX}${n}`;
    fakes.sessions.set(sessionId, {
      id: sessionId,
      agentId: `agt_${PREFIX}`,
      externalId: null,
      harness: "claude",
      cwd: null,
      metadata: title === null ? {} : { title },
      createdAt: "2026-12-09T00:00:00.000Z",
      deleted: false,
      threads: [{ id: "main", kind: "main", state: "idle" }],
      turns: [
        { id: turnId, threadId: "main", results: [{ id: "evt_r", data: { text: resultText } }] },
      ],
      tasks: [],
      queue: [],
      markers: [],
      summary: {
        running: false,
        queued: 0,
        pendingQuestions: [],
        background: [],
        turns: 0,
        turnsDurationMs: 0,
        lastTurn: {
          id: turnId,
          state: "completed",
          reason: null,
          startedAt: {
            occurredAt: "2026-12-09T00:00:00.000Z",
            recordedAt: "2026-12-09T00:00:00.000Z",
          },
          endedAt: {
            occurredAt: "2026-12-09T00:00:01.000Z",
            recordedAt: "2026-12-09T00:00:01.000Z",
          },
        },
        lastActivityAt: "2026-12-09T00:00:01.000Z",
      },
    });
    return { sessionId, turnId, threadId: "main" };
  });

let events = 0;
const occurredAt = (ageMs: number) =>
  Effect.map(DateTime.now, (now) =>
    DateTime.formatIso(DateTime.subtract(now, { milliseconds: ageMs })),
  );

const turnEnded = (
  session: { readonly sessionId: string; readonly turnId: string; readonly threadId: string },
  outcome: "completed" | "stopped" | "failed" | "interrupted",
  ageMs = 0,
  reason: string | null = null,
) =>
  Effect.map(
    occurredAt(ageMs),
    (at) =>
      ({
        id: `evt_${PREFIX}${++events}`,
        seq: events,
        type: "session.turn.ended",
        agentId: `agt_${PREFIX}`,
        sessionId: session.sessionId,
        threadId: session.threadId,
        turnId: session.turnId,
        actor: { type: "system", id: null },
        cause: null,
        occurredAt: at,
        recordedAt: at,
        data: { outcome, reason, error: "raw harness error", summary: null },
      }) as unknown as Event,
  );

const backgroundEnded = (
  session: { readonly sessionId: string; readonly threadId: string },
  type:
    | "session.task.ended"
    | "session.task.killed"
    | "session.thread.ended"
    | "session.thread.killed",
  data: Record<string, unknown>,
  threadId = session.threadId,
) =>
  Effect.map(
    occurredAt(0),
    (at) =>
      ({
        id: `evt_${PREFIX}${++events}`,
        seq: events,
        type,
        agentId: `agt_${PREFIX}`,
        sessionId: session.sessionId,
        threadId,
        turnId: null,
        actor: { type: "system", id: null },
        cause: null,
        occurredAt: at,
        recordedAt: at,
        data,
      }) as unknown as Event,
  );

const questionAsked = (
  session: { readonly sessionId: string; readonly threadId: string },
  ageMs = 0,
) =>
  Effect.map(
    occurredAt(ageMs),
    (at) =>
      ({
        id: `evt_${PREFIX}${++events}`,
        seq: events,
        type: "session.question.asked",
        agentId: `agt_${PREFIX}`,
        sessionId: session.sessionId,
        threadId: session.threadId,
        turnId: null,
        actor: { type: "system", id: null },
        cause: null,
        occurredAt: at,
        recordedAt: at,
        data: {
          questions: [
            {
              id: "q1",
              header: null,
              prompt: "Deploy to staging?",
              options: [],
              multiSelect: false,
              freeText: true,
            },
          ],
        },
      }) as unknown as Event,
  );

const contextFor = (userId: string) =>
  Effect.map(Fakes, (fakes): StreamContext => ({
    userId,
    projectId: `prj_${userId}`,
    agentId: `agt_${PREFIX}`,
    paddock: new Paddock({ credential: "pdk_sk_test", baseUrl: `${fakes.urls.paddock}` }),
  }));

const handle = (event: Event, userId: string) =>
  Effect.gen(function* () {
    const push = yield* Push.make;
    return yield* push.handle!(event, yield* contextFor(userId));
  });

const deviceIds = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly device_id: string }>`
      SELECT device_id FROM push_devices WHERE user_id = ${userId} ORDER BY device_id
    `;
    return rows.map((row) => row.device_id);
  });

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

const queueFollowUp = (userId: string, sessionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const messageId = `msg_${Array.from(NodeCrypto.randomBytes(26), (byte) => CROCKFORD[byte % 32]).join("")}`;
    yield* sql`
      INSERT INTO queue_sessions (user_id, session_id, handled_seq, checked_at)
      VALUES (${userId}, ${sessionId}, 1, now())
      ON CONFLICT DO NOTHING
    `;
    yield* sql`
      INSERT INTO queued_messages (message_id, user_id, session_id, position, text, metadata)
      VALUES (${messageId}, ${userId}, ${sessionId}, 1, 'next', '{}')
    `;
    return messageId;
  });

const holdQueue = (sessionId: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`UPDATE queue_sessions SET held = true WHERE session_id = ${sessionId}`,
  );

const deferredTurn = (sessionId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{ readonly deferred_turn: string | null }>`
      SELECT deferred_turn FROM queue_sessions WHERE session_id = ${sessionId}
    `.pipe(Effect.map(([row]) => row?.deferred_turn ?? null)),
  );

describe("push", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("registers, lists, refreshes, moves and deletes devices", () =>
      Effect.gen(function* () {
        const alice = yield* signUp;
        const bob = yield* signUp;
        const token = apnsToken();

        const created = yield* registerIos(alice.headers, token);
        assert.strictEqual(created.status, 200);
        assert.strictEqual(created.body.platform, "ios");
        assert.strictEqual(created.body.appId, BUNDLE_ID);
        assert.strictEqual(created.body.environment, "sandbox");
        assert.strictEqual(created.body.deviceName, "Test iPhone");
        assert.strictEqual(created.body.appVersion, "1.2.3");
        assert.isUndefined(created.body.token);
        assert.match(created.body.id, /^pdv_/);

        const refreshed = yield* registerIos(alice.headers, token.toUpperCase(), {
          environment: "production",
          appVersion: "1.2.4",
        });
        assert.strictEqual(refreshed.body.id, created.body.id);
        assert.strictEqual(refreshed.body.environment, "production");
        assert.strictEqual(refreshed.body.appVersion, "1.2.4");

        const android = yield* registerAndroid(alice.headers);
        assert.strictEqual(android.status, 200);
        assert.isNull(android.body.environment);

        const listed = yield* request("GET", "/push/devices", alice.headers);
        assert.deepStrictEqual(
          listed.body.devices.map((device: any) => device.id).sort(),
          [created.body.id, android.body.id].sort(),
        );

        const moved = yield* registerIos(bob.headers, token);
        assert.strictEqual(moved.status, 200);
        assert.strictEqual(moved.body.id, created.body.id);
        assert.deepStrictEqual(yield* deviceIds(alice.userId), [android.body.id]);
        assert.deepStrictEqual(yield* deviceIds(bob.userId), [created.body.id]);

        const foreign = yield* request("DELETE", `/push/devices/${moved.body.id}`, alice.headers);
        assert.strictEqual(foreign.status, 404);
        const deleted = yield* request("DELETE", `/push/devices/${android.body.id}`, alice.headers);
        assert.strictEqual(deleted.status, 204);
        const again = yield* request("DELETE", `/push/devices/${android.body.id}`, alice.headers);
        assert.strictEqual(again.status, 404);
        assert.deepStrictEqual(yield* deviceIds(alice.userId), []);
      }),
    );

    it.effect("rejects bad registrations and unauthenticated calls", () =>
      Effect.gen(function* () {
        const { headers } = yield* signUp;
        const notHex = yield* registerIos(headers, "not-a-token");
        assert.strictEqual(notHex.status, 400);
        assert.strictEqual(notHex.body.error.code, "invalid_push_device");
        const noEnvironment = yield* request("POST", "/push/devices", headers, {
          platform: "ios",
          token: apnsToken(),
          appId: BUNDLE_ID,
        });
        assert.strictEqual(noEnvironment.status, 400);
        const androidEnvironment = yield* request("POST", "/push/devices", headers, {
          platform: "android",
          token: fcmToken(),
          appId: PACKAGE,
          environment: "production",
        });
        assert.strictEqual(androidEnvironment.status, 400);
        const badApp = yield* registerIos(headers, apnsToken(), { appId: "no spaces allowed" });
        assert.strictEqual(badApp.status, 400);
        const otherApp = yield* registerIos(headers, apnsToken(), { appId: "com.example.other" });
        assert.strictEqual(otherApp.status, 400);
        assert.strictEqual(otherApp.body.error.code, "unsupported_app");
        const anonymous = yield* request("GET", "/push/devices", {});
        assert.strictEqual(anonymous.status, 401);
      }),
    );

    it.effect("keeps the 20 most recently registered devices", () =>
      Effect.gen(function* () {
        const { userId, headers } = yield* signUp;
        const first = yield* registerAndroid(headers);
        for (let i = 0; i < 20; i++) yield* registerAndroid(headers);
        const ids = yield* deviceIds(userId);
        assert.strictEqual(ids.length, 20);
        assert.notInclude(ids, first.body.id);
      }),
    );

    it.effect("pushes a finished turn to APNs and FCM once per event", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const iosToken = apnsToken();
        const androidToken = fcmToken();
        yield* registerIos(headers, iosToken);
        yield* registerAndroid(headers, androidToken);
        const session = yield* startSession("Fix the login bug", "All done.\nTests pass.");
        const event = yield* turnEnded(session, "completed");

        yield* handle(event, userId);
        const ios = fakes.apnsRequests.filter((r) => r.token === iosToken);
        assert.strictEqual(ios.length, 1);
        const apns = ios[0]!;
        assert.strictEqual(apns.environment, "sandbox");
        assert.strictEqual(apns.headers["apns-topic"], BUNDLE_ID);
        assert.strictEqual(apns.headers["apns-push-type"], "alert");
        assert.strictEqual(apns.headers["apns-collapse-id"], session.sessionId);
        const jwt = verifyJwt(
          String(apns.headers.authorization).replace(/^bearer /, ""),
          apnsKeys.publicKey,
          true,
        );
        assert.isTrue(jwt.valid);
        assert.deepStrictEqual(jwt.header, { alg: "ES256", kid: "KEY1234567" });
        assert.strictEqual(jwt.claims.iss, "TEAM123456");
        assert.deepStrictEqual(apns.body, {
          aps: {
            alert: { title: "Fix the login bug", body: "All done. Tests pass." },
            sound: "default",
            "thread-id": session.sessionId,
          },
          body: { kind: "turn.completed", agentId: `agt_${PREFIX}`, sessionId: session.sessionId },
        });

        const android = fakes.fcmRequests.filter((r) => r.body.message.token === androidToken);
        assert.strictEqual(android.length, 1);
        assert.strictEqual(android[0]!.authorization, "Bearer ya29.test");
        assert.deepStrictEqual(android[0]!.body.message, {
          token: androidToken,
          data: {
            title: "Fix the login bug",
            message: "All done. Tests pass.",
            body: JSON.stringify({
              kind: "turn.completed",
              agentId: `agt_${PREFIX}`,
              sessionId: session.sessionId,
            }),
          },
          android: {
            priority: "HIGH",
            ttl: "3600s",
            collapse_key: session.sessionId,
            restricted_package_name: PACKAGE,
          },
        });
        const assertion = verifyJwt(fakes.fcmAssertions[0]!, fcmKeys.publicKey, false);
        assert.isTrue(assertion.valid);
        assert.strictEqual(assertion.claims.iss, FCM_EMAIL);
        assert.strictEqual(assertion.claims.aud, `${fakes.urls.fcm}/token`);

        yield* handle(event, userId);
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === iosToken).length, 1);
        assert.strictEqual(
          fakes.fcmRequests.filter((r) => r.body.message.token === androidToken).length,
          1,
        );

        const next = { ...session, turnId: `${session.turnId}_next` };
        const snapshot = fakes.sessions.get(session.sessionId)! as Record<string, any>;
        snapshot.summary = {
          ...snapshot.summary,
          lastTurn: { ...snapshot.summary.lastTurn, id: next.turnId },
        };
        yield* handle(yield* turnEnded(next, "completed"), userId);
        const second = fakes.apnsRequests.filter((r) => r.token === iosToken);
        assert.strictEqual(second.length, 2);
        assert.strictEqual(second[1]!.headers.authorization, apns.headers.authorization);
        assert.strictEqual(fakes.fcmAssertions.length, 1);
      }),
    );

    it.effect("names Paddock's own sessions, and keeps an agent's template updates quiet", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const started = Effect.fnUntraced(function* (externalId: string, origin: string) {
          const session = yield* startSession(null, null);
          const snapshot = fakes.sessions.get(session.sessionId)! as Record<string, any>;
          snapshot.externalId = externalId;
          snapshot.turns[0].origin = origin;
          return session;
        });
        const inbox = yield* started("inbox-daily", "system");
        const followed = yield* started("template", "system");
        const talked = yield* started("template", "user");

        yield* handle(yield* turnEnded(inbox, "completed"), userId);
        yield* handle(yield* turnEnded(followed, "completed"), userId);
        yield* handle(yield* turnEnded(followed, "failed", 0, "rate_limited"), userId);
        yield* handle(yield* questionAsked(followed), userId);
        yield* handle(yield* turnEnded(talked, "completed"), userId);
        assert.deepStrictEqual(
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.aps.alert.title, r.body.aps.alert.body]),
          [
            ["Inbox: daily", "Finished"],
            ["Template updates", "Deploy to staging?"],
            ["Template updates", "Finished"],
          ],
        );
      }),
    );

    it.effect("words failed and question pushes; skips interrupted, stopped and stale", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession(null, null);
        const bodies = () =>
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.body.kind, r.body.aps.alert.title, r.body.aps.alert.body]);

        yield* handle(yield* turnEnded(session, "failed", 0, "rate_limited"), userId);
        yield* handle(yield* turnEnded(session, "failed", 0, "something_new"), userId);
        yield* handle(yield* turnEnded(session, "interrupted"), userId);
        yield* handle(yield* questionAsked(session), userId);
        yield* handle(yield* turnEnded(session, "completed"), userId);
        yield* handle(yield* turnEnded(session, "stopped"), userId);
        yield* handle(yield* turnEnded(session, "completed", 10 * 60_000), userId);
        assert.deepStrictEqual(bodies(), [
          ["turn.failed", "Padcode", "Failed: Usage limit reached"],
          ["turn.failed", "Padcode", "Failed"],
          ["question", "Padcode", "Deploy to staging?"],
          ["turn.completed", "Padcode", "Finished"],
        ]);
      }),
    );

    it.effect(
      "skips a turn Paddock continues after an interruption, then pushes the continuing turn; a lost sandbox fails",
      () =>
        Effect.gen(function* () {
          const fakes = yield* Fakes;
          const { userId, headers } = yield* signUp;
          const token = apnsToken();
          yield* registerIos(headers, token);
          const bodies = () =>
            fakes.apnsRequests
              .filter((r) => r.token === token)
              .map((r) => [r.body.body.kind, r.body.aps.alert.title, r.body.aps.alert.body]);
          const continueWith = (
            session: {
              readonly sessionId: string;
              readonly turnId: string;
              readonly threadId: string;
            },
            turnId: string,
          ) => {
            const stored = fakes.sessions.get(session.sessionId)! as Record<string, any>;
            fakes.sessions.set(session.sessionId, {
              ...stored,
              turns: [...stored.turns, { id: turnId, threadId: session.threadId, results: [] }],
              summary: { ...stored.summary, lastTurn: { ...stored.summary.lastTurn!, id: turnId } },
            });
            return { ...session, turnId };
          };

          for (const reason of [
            "daemon_restart",
            "daemon_crash",
            "daemon_update",
            "daemon_hung",
            "cold_boot",
          ]) {
            yield* handle(
              yield* turnEnded(yield* startSession(null, null), "interrupted", 0, reason),
              userId,
            );
          }
          assert.deepStrictEqual(bodies(), []);

          const restarted = yield* startSession(null, "Fixed after the restart");
          yield* handle(yield* turnEnded(restarted, "interrupted", 0, "daemon_restart"), userId);
          yield* handle(
            yield* turnEnded(continueWith(restarted, `${restarted.turnId}_c`), "completed"),
            userId,
          );
          const crashed = yield* startSession(null, null);
          yield* handle(yield* turnEnded(crashed, "interrupted", 0, "daemon_crash"), userId);
          yield* handle(
            yield* turnEnded(
              continueWith(crashed, `${crashed.turnId}_c`),
              "failed",
              0,
              "harness_failed",
            ),
            userId,
          );
          yield* handle(
            yield* turnEnded(yield* startSession(null, null), "interrupted", 0, "sandbox_lost"),
            userId,
          );
          assert.deepStrictEqual(bodies(), [
            ["turn.completed", "Padcode", "Finished"],
            ["turn.failed", "Padcode", "Failed: Agent failed"],
            ["turn.failed", "Padcode", "Failed"],
          ]);
        }),
    );

    it.effect("holds a finished turn while background work runs, then pushes it once", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession("Build", "Main done");
        const snapshot = fakes.sessions.get(session.sessionId)! as Record<string, any>;
        const bodies = () =>
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.body.kind, r.body.aps.alert.body]);
        const subagent = {
          id: "thr_sub",
          kind: "subagent",
          state: "running",
          description: "x",
          startedAt: {
            occurredAt: "2026-12-09T00:00:00.500Z",
            recordedAt: "2026-12-09T00:00:00.500Z",
          },
        };
        const task = {
          id: "tsk_1",
          kind: "other",
          state: "running",
          command: null,
          description: null,
          startedAt: {
            occurredAt: "2026-12-09T00:00:00.500Z",
            recordedAt: "2026-12-09T00:00:00.500Z",
          },
        };
        snapshot.threads = [...snapshot.threads, subagent];
        snapshot.tasks = [task];
        const taskEnded = () =>
          backgroundEnded(session, "session.task.ended", {
            taskId: "tsk_1",
            outcome: "completed",
            exitCode: null,
            output: null,
          });

        yield* handle(yield* turnEnded(session, "completed"), userId);
        task.state = "completed";
        yield* handle(yield* taskEnded(), userId);
        assert.deepStrictEqual(bodies(), []);

        subagent.state = "completed";
        const last = yield* backgroundEnded(
          session,
          "session.thread.ended",
          { outcome: "completed" },
          "thr_sub",
        );
        yield* handle(last, userId);
        yield* handle(last, userId);
        yield* handle(yield* taskEnded(), userId);
        yield* handle(yield* turnEnded(session, "completed"), userId);
        assert.deepStrictEqual(bodies(), [["turn.completed", "Main done"]]);
      }),
    );

    it.effect("does not hold for dev servers; failed turns push; an idle subagent releases", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const bodies = () =>
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.body.kind, r.body.aps.alert.body]);

        const dev = yield* startSession(null, "Server up");
        (fakes.sessions.get(dev.sessionId)! as Record<string, any>).tasks = [
          {
            id: "tsk_dev",
            kind: "shell",
            state: "running",
            command: "npm run dev",
            description: null,
          },
        ];
        yield* handle(yield* turnEnded(dev, "completed"), userId);

        const failing = yield* startSession(null, null);
        const failingSnapshot = fakes.sessions.get(failing.sessionId)! as Record<string, any>;
        failingSnapshot.threads = [
          ...failingSnapshot.threads,
          { id: "thr_bg", kind: "subagent", state: "running", description: null },
        ];
        yield* handle(yield* turnEnded(failing, "failed", 0, "harness_failed"), userId);

        const idle = yield* startSession(null, "Reviewed");
        const idleSnapshot = fakes.sessions.get(idle.sessionId)! as Record<string, any>;
        const helper = {
          id: "thr_help",
          kind: "subagent",
          state: "running",
          description: null,
          startedAt: {
            occurredAt: "2026-12-09T00:00:00.500Z",
            recordedAt: "2026-12-09T00:00:00.500Z",
          },
        };
        idleSnapshot.threads = [...idleSnapshot.threads, helper];
        yield* handle(yield* turnEnded(idle, "completed"), userId);
        helper.state = "idle";
        yield* handle(yield* turnEnded({ ...idle, threadId: "thr_help" }, "completed"), userId);

        assert.deepStrictEqual(bodies(), [
          ["turn.completed", "Server up"],
          ["turn.failed", "Failed: Agent failed"],
          ["turn.completed", "Reviewed"],
        ]);
      }),
    );

    it.effect("a killed subagent or task releases a held finished turn", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const bodies = () =>
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.body.kind, r.body.aps.alert.body]);
        const startedAt = {
          occurredAt: "2026-12-09T00:00:00.500Z",
          recordedAt: "2026-12-09T00:00:00.500Z",
        };

        const threaded = yield* startSession(null, "Thread done");
        const subagent = {
          id: "thr_lost",
          kind: "subagent",
          state: "running",
          description: null,
          startedAt,
        };
        const threadedSnapshot = fakes.sessions.get(threaded.sessionId)! as Record<string, any>;
        threadedSnapshot.threads = [...threadedSnapshot.threads, subagent];
        yield* handle(yield* turnEnded(threaded, "completed"), userId);
        assert.deepStrictEqual(bodies(), []);
        subagent.state = "killed";
        const killed = {
          ...(yield* backgroundEnded(
            threaded,
            "session.thread.killed",
            { reason: "not_running" },
            "thr_lost",
          )),
          turnId: "trn_lost_open",
        } as Event;
        yield* handle(killed, userId);
        yield* handle(
          yield* backgroundEnded(
            threaded,
            "session.thread.ended",
            { outcome: "completed" },
            "thr_lost",
          ),
          userId,
        );
        assert.deepStrictEqual(bodies(), [["turn.completed", "Thread done"]]);

        const tasked = yield* startSession(null, "Task done");
        const task = {
          id: "tsk_lost",
          kind: "other",
          state: "running",
          command: null,
          description: null,
          startedAt,
        };
        (fakes.sessions.get(tasked.sessionId)! as Record<string, any>).tasks = [task];
        yield* handle(yield* turnEnded(tasked, "completed"), userId);
        assert.strictEqual(bodies().length, 1);
        task.state = "killed";
        yield* handle(
          yield* backgroundEnded(tasked, "session.task.killed", {
            taskId: "tsk_lost",
            reason: "not_running",
          }),
          userId,
        );
        assert.deepStrictEqual(bodies(), [
          ["turn.completed", "Thread done"],
          ["turn.completed", "Task done"],
        ]);

        const shell = yield* startSession(null, "Shell done");
        const server = {
          id: "tsk_dev",
          kind: "shell",
          state: "killed",
          command: "npm run dev",
          description: null,
          startedAt,
        };
        const shellSnapshot = fakes.sessions.get(shell.sessionId)! as Record<string, any>;
        shellSnapshot.tasks = [server];
        yield* handle(
          yield* backgroundEnded(shell, "session.task.killed", {
            taskId: "tsk_dev",
            reason: "not_running",
          }),
          userId,
        );
        yield* handle(
          yield* backgroundEnded(shell, "session.thread.killed", { reason: "not_running" }),
          userId,
        );
        assert.strictEqual(bodies().length, 2);
      }),
    );

    it.effect("pushes background work that ended outside the snapshot's page, read by id", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const bodies = () =>
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.body.kind, r.body.aps.alert.body]);
        const startedAt = {
          occurredAt: "2026-12-09T00:00:00.500Z",
          recordedAt: "2026-12-09T00:00:00.500Z",
        };

        const tasked = yield* startSession(null, "Tests passed");
        const taskedSnapshot = fakes.sessions.get(tasked.sessionId)! as Record<string, any>;
        const task = {
          id: "tsk_old",
          threadId: "main",
          kind: "other",
          state: "running",
          command: null,
          description: null,
          startedAt,
        };
        taskedSnapshot.tasks = [task];
        yield* handle(yield* turnEnded(tasked, "completed"), userId);
        assert.deepStrictEqual(bodies(), []);
        taskedSnapshot.tasks = [];
        fakes.offPage.set(`${tasked.sessionId}/tasks/tsk_old`, { ...task, state: "completed" });
        yield* handle(
          yield* backgroundEnded(tasked, "session.task.ended", {
            taskId: "tsk_old",
            outcome: "completed",
            exitCode: 0,
            output: null,
          }),
          userId,
        );
        assert.deepStrictEqual(bodies(), [["turn.completed", "Tests passed"]]);

        const threaded = yield* startSession(null, "Review done");
        const threadedSnapshot = fakes.sessions.get(threaded.sessionId)! as Record<string, any>;
        const subagent = {
          id: "thr_old",
          kind: "subagent",
          state: "running",
          description: null,
          startedAt,
        };
        threadedSnapshot.threads = [...threadedSnapshot.threads, subagent];
        yield* handle(yield* turnEnded(threaded, "completed"), userId);
        assert.strictEqual(bodies().length, 1);
        threadedSnapshot.threads = threadedSnapshot.threads.filter(
          (thread: { id: string }) => thread.id !== "thr_old",
        );
        fakes.offPage.set(`${threaded.sessionId}/threads/thr_old`, { ...subagent, state: "idle" });
        yield* handle(
          yield* turnEnded({ ...threaded, threadId: "thr_old", turnId: "trn_sub_1" }, "completed"),
          userId,
        );
        assert.deepStrictEqual(bodies(), [
          ["turn.completed", "Tests passed"],
          ["turn.completed", "Review done"],
        ]);

        const shelled = yield* startSession(null, "Server up");
        fakes.offPage.set(`${shelled.sessionId}/tasks/tsk_dev`, {
          id: "tsk_dev",
          threadId: "main",
          kind: "shell",
          state: "killed",
          command: "npm run dev",
          description: null,
          startedAt,
        });
        yield* handle(
          yield* backgroundEnded(shelled, "session.task.killed", {
            taskId: "tsk_dev",
            reason: "not_running",
          }),
          userId,
        );
        assert.strictEqual(bodies().length, 2);
        assert.isTrue(
          fakes.paddockRequests.some((url) =>
            url.endsWith(`/sessions/${shelled.sessionId}/tasks/tsk_dev`),
          ),
        );
      }),
    );

    it.effect(
      "skips settled threads and snoozed completions only for the member who placed them, held ones too",
      () =>
        Effect.gen(function* () {
          const fakes = yield* Fakes;
          const alice = yield* signUp;
          const bob = yield* signUp;
          const tokens = new Map([
            [alice.userId, apnsToken()],
            [bob.userId, apnsToken()],
          ]);
          for (const user of [alice, bob])
            yield* registerIos(user.headers, tokens.get(user.userId));
          const pushed = (user: { readonly userId: string }) =>
            fakes.apnsRequests
              .filter((r) => r.token === tokens.get(user.userId))
              .map((r) => [r.body.body.kind, r.body.body.sessionId]);
          const place = (
            user: { readonly headers: Record<string, string> },
            sessionId: string,
            body: Record<string, unknown>,
          ) =>
            Effect.map(request("PUT", `/read-state/${sessionId}`, user.headers, body), (reply) =>
              assert.strictEqual(reply.status, 200),
            );

          const legacy = yield* startSession(null, "Done");
          (fakes.sessions.get(legacy.sessionId)! as Record<string, any>).metadata = {
            settled: "2026-12-09T00:00:05.000Z",
            snoozedUntil: "2999-01-01T00:00:00.000Z",
          };
          const settled = yield* startSession(null, "Done");
          yield* place(alice, settled.sessionId, { settled: true });
          const snoozed = yield* startSession(null, "Done");
          yield* place(bob, snoozed.sessionId, { snoozedUntil: "2999-01-01T00:00:00.000Z" });
          for (const user of [alice, bob]) {
            for (const session of [legacy, settled, snoozed]) {
              yield* handle(yield* turnEnded(session, "completed"), user.userId);
            }
            yield* handle(yield* turnEnded(snoozed, "failed", 0, "harness_failed"), user.userId);
          }

          const held = yield* startSession("Held", "Held reply");
          for (const user of [alice, bob]) {
            yield* queueFollowUp(user.userId, held.sessionId);
            yield* handle(yield* turnEnded(held, "completed"), user.userId);
          }
          yield* place(bob, held.sessionId, { settled: true });
          yield* holdQueue(held.sessionId);
          yield* Push.releaseHeldCompletions;

          assert.deepStrictEqual(pushed(alice), [
            ["turn.completed", legacy.sessionId],
            ["turn.completed", snoozed.sessionId],
            ["turn.failed", snoozed.sessionId],
            ["turn.completed", held.sessionId],
          ]);
          assert.deepStrictEqual(pushed(bob), [
            ["turn.completed", legacy.sessionId],
            ["turn.completed", settled.sessionId],
            ["turn.failed", snoozed.sessionId],
          ]);
          assert.isNull(yield* deferredTurn(held.sessionId));
        }),
    );

    it.effect("holds a finished turn while queued follow-ups are still to be sent", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const sql = yield* SqlClient.SqlClient;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession("Queued", "Last reply");
        const snapshot = fakes.sessions.get(session.sessionId)! as Record<string, any>;
        const bodies = () =>
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.body.kind, r.body.aps.alert.body]);
        yield* queueFollowUp(userId, session.sessionId);

        yield* handle(yield* turnEnded(session, "completed"), userId);
        assert.strictEqual(yield* deferredTurn(session.sessionId), session.turnId);
        yield* handle(yield* turnEnded(session, "failed", 0, "harness_failed"), userId);
        assert.isNull(yield* deferredTurn(session.sessionId));
        assert.deepStrictEqual(bodies(), [["turn.failed", "Failed: Agent failed"]]);

        yield* sql`
          UPDATE queued_messages SET claimed_until = now() + interval '1 minute'
          WHERE session_id = ${session.sessionId}
        `;
        yield* handle(yield* turnEnded(session, "completed"), userId);
        yield* sql`DELETE FROM queued_messages WHERE session_id = ${session.sessionId}`;
        snapshot.summary = { ...snapshot.summary, queued: 1 };
        yield* handle(yield* turnEnded(session, "completed"), userId);
        assert.strictEqual(bodies().length, 1);

        snapshot.summary = { ...snapshot.summary, queued: 0 };
        yield* sql`
          INSERT INTO queued_messages (message_id, user_id, session_id, position, text, metadata)
          VALUES (${`msg2_${session.sessionId}`}, ${userId}, ${session.sessionId}, 2, 'held', '{}')
        `;
        yield* sql`UPDATE queue_sessions SET held = true WHERE session_id = ${session.sessionId}`;
        yield* handle(yield* turnEnded(session, "completed"), userId);
        assert.deepStrictEqual(bodies(), [
          ["turn.failed", "Failed: Agent failed"],
          ["turn.completed", "Last reply"],
        ]);
      }),
    );

    it.effect(
      "a held queue releases the held-back finished turn once, retrying a failed view",
      () =>
        Effect.gen(function* () {
          const fakes = yield* Fakes;
          const sql = yield* SqlClient.SqlClient;
          const { userId, headers } = yield* signUp;
          const token = apnsToken();
          yield* registerIos(headers, token);
          const session = yield* startSession("Queued", "Last reply");
          const bodies = () =>
            fakes.apnsRequests
              .filter((r) => r.token === token)
              .map((r) => [r.body.body.kind, r.body.aps.alert.body]);
          yield* queueFollowUp(userId, session.sessionId);
          yield* handle(yield* turnEnded(session, "completed"), userId);
          yield* Push.releaseHeldCompletions;
          assert.deepStrictEqual(bodies(), []);

          yield* holdQueue(session.sessionId);
          fakes.failing.set(session.sessionId, 100);
          yield* Push.releaseHeldCompletions;
          fakes.failing.delete(session.sessionId);
          yield* Push.releaseHeldCompletions;
          assert.deepStrictEqual(bodies(), []);
          assert.strictEqual(yield* deferredTurn(session.sessionId), session.turnId);

          yield* sql`
          UPDATE queue_sessions SET deferred_retry_at = now() - interval '1 second'
          WHERE session_id = ${session.sessionId}
        `;
          yield* Push.releaseHeldCompletions;
          yield* Push.releaseHeldCompletions;
          assert.deepStrictEqual(bodies(), [["turn.completed", "Last reply"]]);
          assert.isNull(yield* deferredTurn(session.sessionId));
        }),
    );

    it.effect("does not deliver a held or in-flight completion after removal, even on rejoin", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const sql = yield* SqlClient.SqlClient;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const held = yield* startSession("Held", "Private reply");
        yield* queueFollowUp(userId, held.sessionId);
        yield* handle(yield* turnEnded(held, "completed"), userId);
        yield* holdQueue(held.sessionId);
        const viewRead = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<void>();
        fakes.beforeView.set(held.sessionId, () => {
          viewRead.resolve();
          return answer.promise;
        });
        const release = yield* Effect.forkChild(Push.releaseHeldCompletions);
        yield* Effect.promise(() => viewRead.promise);
        yield* sql`DELETE FROM server_members WHERE user_id = ${userId}`;
        answer.resolve();
        yield* Fiber.join(release);
        yield* handle(yield* questionAsked(held), userId);
        assert.deepStrictEqual(
          fakes.apnsRequests.filter((r) => r.token === token),
          [],
        );
        yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${`agt_${PREFIX}`}, ${userId})`;
        yield* sql`
          UPDATE queue_sessions SET deferred_turn = ${held.turnId}, deferred_retry_at = NULL,
            deferred_at = now() - interval '1 minute' WHERE user_id = ${userId}
        `;
        yield* Push.releaseHeldCompletions;
        assert.isNull(yield* deferredTurn(held.sessionId));
        assert.deepStrictEqual(
          fakes.apnsRequests.filter((r) => r.token === token),
          [],
        );
      }),
    );

    it.effect("drops a held-back turn older than a push lives, without pushing it", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const sql = yield* SqlClient.SqlClient;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession("Old", "Long ago");
        yield* queueFollowUp(userId, session.sessionId);
        yield* handle(yield* turnEnded(session, "completed"), userId);
        yield* sql`
          UPDATE queue_sessions SET deferred_at = now() - interval '2 hours'
          WHERE session_id = ${session.sessionId}
        `;
        yield* holdQueue(session.sessionId);
        yield* Push.releaseHeldCompletions;
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === token).length, 0);
        assert.isNull(yield* deferredTurn(session.sessionId));
      }),
    );

    it.effect("retries while another sender holds the delivery; takes over a stale claim", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const sql = yield* SqlClient.SqlClient;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        const device = yield* registerIos(headers, token);
        const session = yield* startSession("Claimed", "Reply");
        yield* queueFollowUp(userId, session.sessionId);
        yield* handle(yield* turnEnded(session, "completed"), userId);
        yield* holdQueue(session.sessionId);
        yield* sql`
          INSERT INTO push_deliveries (event_id, device_id, outcome)
          VALUES (${`turn:${session.turnId}`}, ${device.body.id}, 'sending')
        `;
        yield* Push.releaseHeldCompletions;
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === token).length, 0);
        assert.strictEqual(yield* deferredTurn(session.sessionId), session.turnId);

        yield* sql`
          UPDATE push_deliveries SET delivered_at = now() - interval '2 minutes'
          WHERE event_id = ${`turn:${session.turnId}`}
        `;
        yield* sql`
          UPDATE queue_sessions SET deferred_retry_at = now() - interval '1 second'
          WHERE session_id = ${session.sessionId}
        `;
        yield* Push.releaseHeldCompletions;
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === token).length, 1);
        assert.isNull(yield* deferredTurn(session.sessionId));
      }),
    );

    it.effect("retries only the device that was unavailable", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const sql = yield* SqlClient.SqlClient;
        const { userId, headers } = yield* signUp;
        const fine = apnsToken();
        const busy = apnsToken();
        yield* registerIos(headers, fine);
        yield* registerIos(headers, busy);
        fakes.apnsReplies.set(busy, { status: 503, reason: "ServiceUnavailable" });
        const session = yield* startSession("Two devices", "Reply");
        const count = (token: string) => fakes.apnsRequests.filter((r) => r.token === token).length;
        yield* queueFollowUp(userId, session.sessionId);
        yield* handle(yield* turnEnded(session, "completed"), userId);
        yield* holdQueue(session.sessionId);
        yield* Push.releaseHeldCompletions;
        assert.deepStrictEqual([count(fine), count(busy)], [1, 2]);
        assert.strictEqual(yield* deferredTurn(session.sessionId), session.turnId);

        fakes.apnsReplies.delete(busy);
        yield* sql`
          UPDATE queue_sessions SET deferred_retry_at = now() - interval '1 second'
          WHERE session_id = ${session.sessionId}
        `;
        yield* Push.releaseHeldCompletions;
        assert.deepStrictEqual([count(fine), count(busy)], [1, 3]);
        assert.isNull(yield* deferredTurn(session.sessionId));
      }),
    );

    it.effect("keeps the held-back turn when the queue is resumed while it is released", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const sql = yield* SqlClient.SqlClient;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession("Resumed", "Reply");
        yield* queueFollowUp(userId, session.sessionId);
        yield* handle(yield* turnEnded(session, "completed"), userId);
        yield* holdQueue(session.sessionId);
        const viewRead = Promise.withResolvers<void>();
        const viewAnswer = Promise.withResolvers<void>();
        fakes.beforeView.set(session.sessionId, () => {
          viewRead.resolve();
          return viewAnswer.promise;
        });
        const release = yield* Effect.forkChild(Push.releaseHeldCompletions);
        yield* Effect.promise(() => viewRead.promise);
        yield* sql`UPDATE queue_sessions SET held = false WHERE session_id = ${session.sessionId}`;
        viewAnswer.resolve();
        yield* Fiber.join(release);
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === token).length, 0);
        assert.strictEqual(yield* deferredTurn(session.sessionId), session.turnId);
      }),
    );

    it.effect("a background completion holds back the session's last turn", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession("Background", "Main done");
        const task = {
          id: "tsk_bg",
          kind: "other",
          state: "running",
          command: null,
          description: null,
          startedAt: {
            occurredAt: "2026-12-09T00:00:00.500Z",
            recordedAt: "2026-12-09T00:00:00.500Z",
          },
        };
        (fakes.sessions.get(session.sessionId)! as Record<string, any>).tasks = [task];
        yield* handle(yield* turnEnded(session, "completed"), userId);
        yield* queueFollowUp(userId, session.sessionId);
        task.state = "completed";
        yield* handle(
          yield* backgroundEnded(session, "session.task.ended", {
            taskId: "tsk_bg",
            outcome: "completed",
            exitCode: null,
            output: null,
          }),
          userId,
        );
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === token).length, 0);
        assert.strictEqual(yield* deferredTurn(session.sessionId), session.turnId);
        yield* holdQueue(session.sessionId);
        yield* Push.releaseHeldCompletions;
        assert.deepStrictEqual(
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.body.kind, r.body.aps.alert.body]),
          [["turn.completed", "Main done"]],
        );
      }),
    );

    it.effect("a hold from the dispatcher or from send now releases the held-back turn", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const dispatched = yield* startSession("Dispatched", "First reply");
        const sentNow = yield* startSession("Sent now", "Second reply");
        yield* queueFollowUp(userId, dispatched.sessionId);
        const messageId = yield* queueFollowUp(userId, sentNow.sessionId);
        yield* handle(yield* turnEnded(dispatched, "completed"), userId);
        yield* handle(yield* turnEnded(sentNow, "completed"), userId);
        fakes.refused.add(dispatched.sessionId);
        fakes.refused.add(sentNow.sessionId);

        assert.strictEqual(yield* Queue.dispatch(userId, dispatched.sessionId), "held");
        assert.strictEqual(yield* Queue.sendNow(userId, sentNow.sessionId, messageId), "held");
        yield* Push.releaseHeldCompletions;
        assert.deepStrictEqual(
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.aps.alert.title, r.body.aps.alert.body])
            .sort(),
          [
            ["Dispatched", "First reply"],
            ["Sent now", "Second reply"],
          ],
        );
      }),
    );

    it.effect("pushes a turn once when its event and the held queue release race", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession("Raced", "Once");
        yield* queueFollowUp(userId, session.sessionId);
        yield* handle(yield* turnEnded(session, "completed"), userId);
        yield* holdQueue(session.sessionId);
        const event = yield* turnEnded(session, "completed");
        yield* Effect.all(
          [handle(event, userId), handle(event, userId), Push.releaseHeldCompletions],
          { concurrency: "unbounded", discard: true },
        );
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === token).length, 1);
      }),
    );

    it.effect("never pushes a held-back turn once a newer turn has ended", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession("Stale", "Old reply");
        const snapshot = fakes.sessions.get(session.sessionId)! as Record<string, any>;
        yield* queueFollowUp(userId, session.sessionId);
        yield* handle(yield* turnEnded(session, "completed"), userId);
        snapshot.summary = {
          ...snapshot.summary,
          lastTurn: { ...snapshot.summary.lastTurn, id: `${session.turnId}_newer` },
        };
        yield* holdQueue(session.sessionId);
        yield* Push.releaseHeldCompletions;
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === token).length, 0);
        assert.isNull(yield* deferredTurn(session.sessionId));
      }),
    );

    it.effect("pushes a late question while it still waits for an answer, for a day", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession(null, null);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE server_members SET joined_at = now() - interval '2 days' WHERE user_id = ${userId}`;
        const waiting = yield* questionAsked(session, 30 * 60_000);
        const answered = yield* questionAsked(session, 30 * 60_000);
        const expired = yield* questionAsked(session, 25 * 60 * 60_000);
        const snapshot = fakes.sessions.get(session.sessionId)!;
        snapshot.summary = {
          ...(snapshot.summary as object),
          pendingQuestions: [waiting, expired].map((event) => ({ id: event.id })),
        };
        for (const event of [waiting, answered, expired]) yield* handle(event, userId);
        assert.deepStrictEqual(
          fakes.apnsRequests
            .filter((r) => r.token === token)
            .map((r) => [r.body.body.kind, r.body.aps.alert.body]),
          [["question", "Deploy to staging?"]],
        );
      }),
    );

    it.effect("skips subagent turns, deleted sessions and turns that are not the latest", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        const token = apnsToken();
        yield* registerIos(headers, token);
        const session = yield* startSession("Title", "Done");
        fakes.sessions.get(session.sessionId)!.threads = [
          { id: session.threadId, kind: "main" },
          { id: "thr_sub", kind: "subagent" },
        ];
        yield* handle(yield* turnEnded({ ...session, threadId: "thr_sub" }, "completed"), userId);
        yield* handle(
          yield* turnEnded({ ...session, sessionId: "ses_missing" }, "completed"),
          userId,
        );
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === token).length, 0);
        yield* handle(yield* turnEnded(session, "completed"), userId);
        assert.strictEqual(fakes.apnsRequests.filter((r) => r.token === token).length, 1);

        yield* handle(yield* turnEnded({ ...session, turnId: "trn_older" }, "completed"), userId);
        yield* handle(
          yield* turnEnded({ ...session, turnId: "trn_older" }, "failed", 0, "harness_failed"),
          userId,
        );
        const bodies = fakes.apnsRequests
          .filter((r) => r.token === token)
          .map((r) => r.body.aps.alert.body);
        assert.deepStrictEqual(bodies, ["Done"]);
      }),
    );

    it.effect(
      "drops dead tokens, retries an unavailable service once, never blocks the event",
      () =>
        Effect.gen(function* () {
          const fakes = yield* Fakes;
          const { userId, headers } = yield* signUp;
          const dead = apnsToken();
          const busy = apnsToken();
          const fine = apnsToken();
          const unregistered = fcmToken();
          yield* registerIos(headers, dead);
          const busyDevice = yield* registerIos(headers, busy);
          const fineDevice = yield* registerIos(headers, fine);
          yield* registerAndroid(headers, unregistered);
          fakes.apnsReplies.set(dead, { status: 410, reason: "Unregistered" });
          fakes.apnsReplies.set(busy, { status: 503, reason: "ServiceUnavailable" });
          fakes.fcmReplies.set(unregistered, {
            status: 404,
            body: {
              error: {
                status: "NOT_FOUND",
                details: [{ "@type": FCM_ERROR, errorCode: "UNREGISTERED" }],
              },
            },
          });
          const session = yield* startSession("Title", "Done");
          const event = yield* turnEnded(session, "completed");

          yield* handle(event, userId);
          const count = (token: string) =>
            fakes.apnsRequests.filter((r) => r.token === token).length;
          assert.strictEqual(count(busy), 2);
          assert.deepStrictEqual(
            (yield* deviceIds(userId)).sort(),
            [busyDevice.body.id, fineDevice.body.id].sort(),
          );

          fakes.apnsReplies.delete(busy);
          yield* handle(event, userId);
          yield* handle(event, userId);
          assert.strictEqual(count(busy), 3);
          assert.strictEqual(count(fine), 1);
          assert.strictEqual(count(dead), 1);
        }),
    );

    it.effect("does nothing when push is not configured", () =>
      Effect.gen(function* () {
        const fakes = yield* Fakes;
        const { userId, headers } = yield* signUp;
        yield* registerIos(headers);
        const session = yield* startSession("Title", "Done");
        const before = fakes.paddockRequests.length;
        const push = yield* Push.make.pipe(
          Effect.provideService(PushSenders.PushSenders, {
            apns: Option.none(),
            fcm: Option.none(),
          }),
        );
        yield* push.handle!(yield* turnEnded(session, "completed"), yield* contextFor(userId));
        assert.strictEqual(fakes.paddockRequests.length, before);
      }),
    );

    it.effect("refuses an APNs key that is not P-256", () =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          Effect.scoped(
            makeApns(
              {
                keyId: "KEY",
                teamId: "TEAM",
                privateKey: Redacted.make(pem(fcmKeys.privateKey)),
                bundleIds: [BUNDLE_ID],
              },
              { sandbox: "http://127.0.0.1:1", production: "http://127.0.0.1:1" },
            ),
          ),
        );
        assert.isTrue(Exit.isFailure(exit));
      }),
    );
  });
});
