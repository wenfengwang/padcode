// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";
import { seedServer } from "./fakes.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PROJECT = `prj_g1_${run}`;
const OWNER = `g1_owner_${run}`;
const OTHER = `g1_other_${run}`;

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

const notFound = { error: { code: "not_found", message: "no", reason: null, details: {} } };

const makeFakePaddock = Effect.gen(function* () {
  const agents = new Map<string, { id: string; projectId: string; metadata: object }>();
  const sessions = new Map<string, { id: string; agentId: string; deleted: boolean }>();
  const tokens: Array<{ agentId: string; key: string; body: Record<string, unknown> }> = [];
  const handler = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const [root, id, sub] = url.pathname.split("/").filter(Boolean).slice(1);
    const method = req.method ?? "GET";
    if (root === "agents" && id !== undefined && sub === undefined && method === "GET") {
      const agent = agents.get(id);
      if (agent === undefined) return send(res, 404, notFound);
      return send(res, 200, agent);
    }
    if (root === "projects" && id !== undefined && sub === "tokens" && method === "POST") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const session = sessions.get(String(body.session));
      const agent = session === undefined ? undefined : agents.get(session.agentId);
      if (session === undefined || session.deleted || agent?.projectId !== id) {
        return send(res, 404, notFound);
      }
      tokens.push({ agentId: session.agentId, key: req.headers.authorization ?? "", body });
      return send(res, 200, {
        token: `pdk_at_${tokens.length}`,
        id: `tok_${tokens.length}`,
        projectId: id,
        agents: [session.agentId],
        session: session.id,
        grants: body.grants,
        author: { kind: "user", ...(body.author as object) },
        expiresAt: "2030-01-01T00:00:00.000Z",
      });
    }
    if (root === "sessions" && id !== undefined && method === "GET") {
      const session = sessions.get(id);
      if (session === undefined) return send(res, 404, notFound);
      return send(res, 200, { ...session, threads: [] });
    }
    send(res, 404, notFound);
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
  const addAgent = (projectId: string) => {
    const id = `agt_${NodeCrypto.randomBytes(8).toString("hex")}`;
    agents.set(id, { id, projectId, metadata: { app: "padcode" } });
    return id;
  };
  const addSession = (agentId: string) => {
    const id = `ses_${NodeCrypto.randomBytes(8).toString("hex")}`;
    sessions.set(id, { id, agentId, deleted: false });
    return id;
  };
  return {
    url: `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`,
    sessions,
    tokens,
    addAgent,
    addSession,
  };
});

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/shares.test/FakePaddock",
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

const signIn = (userId: string) =>
  Effect.gen(function* () {
    yield* Store.bindUser({ userId, email: `${userId}@example.com`, projectId: PROJECT });
    return yield* Store.createSession({ userId, kind: "app" });
  });

const request = (
  token: string | null,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
) =>
  Effect.gen(function* () {
    const plain = HttpClientRequest.make(method)(path);
    const base =
      token === null
        ? plain
        : HttpClientRequest.setHeader(plain, "authorization", `Bearer ${token}`);
    const response = yield* HttpClient.execute(
      body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(base, body),
    );
    const text = yield* response.text;
    return { status: response.status, body: text ? (JSON.parse(text) as any) : undefined };
  });

const guest = (shareId: string, body: unknown = {}) =>
  request(null, "POST", `/shares/${shareId}/token`, body);

describe("Guest shares", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("creates, lists and revokes shares on an owned session", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(OWNER);
        const agentId = yield* seedServer(OWNER, fake.addAgent(PROJECT));
        const sessionId = fake.addSession(agentId);

        const created = yield* request(token, "POST", "/shares", { sessionId, allowSend: true });
        assert.strictEqual(created.status, 200);
        assert.match(created.body.id, /^shr_[A-Za-z0-9_-]{43}$/);
        assert.strictEqual(created.body.url, `http://web.test/guest#${created.body.id}`);
        assert.strictEqual(created.body.agentId, agentId);
        assert.isTrue(created.body.allowSend);
        const lifetime = Date.parse(created.body.expiresAt) - Date.parse(created.body.createdAt);
        assert.strictEqual(lifetime, 24 * 60 * 60 * 1000);

        const readOnly = yield* request(token, "POST", "/shares", { sessionId, expiresIn: 600 });
        assert.isFalse(readOnly.body.allowSend);

        const listed = yield* request(token, "GET", `/shares?sessionId=${sessionId}`);
        assert.deepStrictEqual(
          listed.body.data.map((share: { id: string }) => share.id),
          [readOnly.body.id, created.body.id],
        );

        const revoked = yield* request(token, "DELETE", `/shares/${created.body.id}`);
        assert.strictEqual(revoked.status, 204);
        const after = yield* request(token, "GET", `/shares?sessionId=${sessionId}`);
        assert.deepStrictEqual(
          after.body.data.map((share: { id: string }) => share.id),
          [readOnly.body.id],
        );
      }),
    );

    it.effect("refuses sessions and shares the user does not own", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const owner = yield* signIn(OWNER);
        const other = yield* signIn(OTHER);
        const foreignSession = fake.addSession(fake.addAgent("prj_elsewhere"));
        const refused = yield* request(owner, "POST", "/shares", { sessionId: foreignSession });
        assert.strictEqual(refused.status, 404);

        const sessionId = fake.addSession(yield* seedServer(OWNER, fake.addAgent(PROJECT)));
        const share = yield* request(owner, "POST", "/shares", { sessionId });
        const otherRevoke = yield* request(other, "DELETE", `/shares/${share.body.id}`);
        assert.strictEqual(otherRevoke.status, 404);
        const otherList = yield* request(other, "GET", `/shares?sessionId=${sessionId}`);
        assert.deepStrictEqual(otherList.body.data, []);

        const anonymous = yield* request(null, "POST", "/shares", { sessionId });
        assert.strictEqual(anonymous.status, 401);
        const malformed = yield* request(owner, "POST", "/shares", {
          sessionId,
          expiresIn: 10,
        });
        assert.strictEqual(malformed.status, 400);
      }),
    );

    it.effect("mints a session-narrowed guest token with the owner's credential", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(OWNER);
        const agentId = yield* seedServer(OWNER, fake.addAgent(PROJECT));
        const sessionId = fake.addSession(agentId);
        const sender = yield* request(token, "POST", "/shares", { sessionId, allowSend: true });
        const reader = yield* request(token, "POST", "/shares", { sessionId });

        const minted = yield* guest(sender.body.id, { name: "  Ada  ", guestId: "a".repeat(22) });
        assert.strictEqual(minted.status, 200);
        assert.strictEqual(minted.body.token.token, "pdk_at_1");
        assert.deepStrictEqual(minted.body.share, {
          paddockBaseUrl: fake.url,
          agentId,
          sessionId,
          allowSend: true,
          expiresAt: sender.body.expiresAt,
        });
        const first = fake.tokens.at(-1)!;
        assert.strictEqual(first.key, `Bearer pdk_sk_${OWNER}`);
        assert.strictEqual(first.agentId, agentId);
        assert.deepStrictEqual(first.body.grants, ["sessions:send"]);
        assert.strictEqual(first.body.session, sessionId);
        assert.strictEqual(first.body.ttlSeconds, 60);
        const author = first.body.author as { id: string; name: string };
        assert.strictEqual(author.name, "Ada");
        assert.match(author.id, /^guest_[0-9a-f]{24}$/);
        assert.notInclude(author.id, sender.body.id.slice(4));
        yield* guest(sender.body.id, { name: "Ada", guestId: "a".repeat(22) });
        assert.strictEqual((fake.tokens.at(-1)!.body.author as { id: string }).id, author.id);
        yield* guest(sender.body.id, { name: "Bob", guestId: "b".repeat(22) });
        assert.notStrictEqual((fake.tokens.at(-1)!.body.author as { id: string }).id, author.id);

        yield* guest(reader.body.id);
        assert.deepStrictEqual(fake.tokens.at(-1)!.body.grants, []);
        assert.notProperty(fake.tokens.at(-1)!.body.author, "name");

        const tooLong = yield* guest(reader.body.id, { name: "x".repeat(81) });
        assert.strictEqual(tooLong.status, 400);
        const badGuestId = yield* guest(reader.body.id, { guestId: "short" });
        assert.strictEqual(badGuestId.status, 400);
      }),
    );

    it.effect("stops minting once a share is revoked, expired or its session is gone", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const token = yield* signIn(OWNER);
        const sessionId = fake.addSession(yield* seedServer(OWNER, fake.addAgent(PROJECT)));
        const make = () => request(token, "POST", "/shares", { sessionId, expiresIn: 600 });

        const shortLived = yield* make();
        yield* sql`UPDATE shares SET expires_at = now() + interval '300 seconds' WHERE share_id = ${shortLived.body.id}`;
        yield* guest(shortLived.body.id);
        assert.strictEqual(fake.tokens.at(-1)!.body.ttlSeconds, 60);

        const ending = yield* make();
        yield* sql`UPDATE shares SET expires_at = now() + interval '30 seconds' WHERE share_id = ${ending.body.id}`;

        const revoked = yield* make();
        yield* request(token, "DELETE", `/shares/${revoked.body.id}`);
        const expired = yield* make();
        yield* sql`UPDATE shares SET expires_at = now() - interval '1 second' WHERE share_id = ${expired.body.id}`;
        const count = fake.tokens.length;
        const listed = yield* request(token, "GET", `/shares?sessionId=${sessionId}`);
        assert.deepStrictEqual(
          listed.body.data.map((share: { id: string }) => share.id),
          [ending.body.id, shortLived.body.id],
        );
        const answers = yield* Effect.all([
          guest(ending.body.id),
          guest(revoked.body.id),
          guest(expired.body.id),
          guest("shr_" + "a".repeat(43)),
          guest("not-a-share"),
        ]);
        assert.deepStrictEqual(
          answers.map((answer) => [answer.status, answer.body.error.code]),
          Array.from({ length: 5 }, () => [404, "share_not_found"]),
        );
        assert.strictEqual(fake.tokens.length, count);

        const stale = yield* make();
        const otherAgent = yield* seedServer(OWNER, fake.addAgent(PROJECT));
        yield* sql`UPDATE shares SET agent_id = ${otherAgent} WHERE share_id = ${stale.body.id}`;
        assert.strictEqual((yield* guest(stale.body.id)).status, 404);
        const live = yield* make();
        fake.sessions.get(sessionId)!.deleted = true;
        const gone = yield* guest(live.body.id);
        assert.strictEqual(gone.status, 404);
      }),
    );

    it.effect("rate-limits token requests per share", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(OWNER);
        const sessionId = fake.addSession(yield* seedServer(OWNER, fake.addAgent(PROJECT)));
        const share = yield* request(token, "POST", "/shares", { sessionId });
        const answers = yield* Effect.forEach(Array.from({ length: 120 }), () =>
          guest(share.body.id),
        );
        assert.isTrue(answers.every((answer) => answer.status === 200));
        const count = fake.tokens.length;
        const limited = yield* guest(share.body.id);
        assert.deepStrictEqual([limited.status, limited.body.error.code], [429, "rate_limited"]);
        assert.strictEqual(fake.tokens.length, count);
      }),
    );
  });
});
