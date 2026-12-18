// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";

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

import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";
import { templateBundle } from "../src/template.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PROJECT = `prj_s3_${run}`;
const OTHER_PROJECT = `prj_other_${run}`;
const USER = `s3_user_${run}`;

interface FakeAgent {
  id: string;
  projectId: string;
  template: { name: string; version: number } | null;
  metadata: Record<string, unknown>;
}

const readBody = (req: NodeHttp.IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

const send = (res: NodeHttp.ServerResponse, status: number, body?: unknown) => {
  if (body === undefined) {
    res.writeHead(status);
    return res.end();
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const paddockError = (code: string, message: string, reason?: string) => ({
  error: { code, message, reason: reason ?? null, details: {} },
});

const makeFakePaddock = Effect.gen(function* () {
  const agents = new Map<string, FakeAgent>();
  const sessions = new Map<
    string,
    {
      id: string;
      agentId: string;
      deleted: boolean;
      metadata: Record<string, unknown>;
      firstMessage: string;
    }
  >();
  const tokens: Array<Record<string, unknown>> = [];
  const keys: Array<string> = [];
  const writes: Array<string> = [];
  const upgrades: Array<Record<string, unknown>> = [];
  const state = {
    uploads: 0,
    version: 1,
    missingVersions: new Set<number>(),
    conflictOnDelete: false,
  };
  const handler = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    keys.push(req.headers.authorization ?? "");
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).slice(1);
    const method = req.method ?? "GET";
    const body = method === "GET" || method === "DELETE" ? "" : await readBody(req);
    const json = () => JSON.parse(body) as Record<string, unknown>;
    const [root, id, sub, name, leaf] = parts;
    if (method !== "GET") writes.push(`${method} ${url.pathname}`);
    const failing = /^agt_status(\d{3})$/.exec(id ?? "");
    if (failing) {
      const status = Number(failing[1]);
      return send(
        res,
        status,
        paddockError(status === 403 ? "forbidden" : "error", "refused", "no_role"),
      );
    }
    if (root === "projects" && id === PROJECT) {
      if (sub === "templates" && name === "padcode" && leaf === "versions") {
        state.uploads += 1;
        return send(res, 200, {
          version: { name: "padcode", version: state.version, harness: "claude-code" },
          created: true,
        });
      }
      if (sub === "agents" && method === "POST") {
        const input = json();
        const [templateName, version] = String(input.template).split("@");
        if (state.missingVersions.has(Number(version))) {
          return send(res, 404, paddockError("not_found", "no such template version"));
        }
        const agent: FakeAgent = {
          id: `agt_${NodeCrypto.randomBytes(8).toString("hex")}`,
          projectId: PROJECT,
          template: { name: templateName ?? "", version: Number(version) },
          metadata: input.metadata as Record<string, unknown>,
        };
        agents.set(agent.id, agent);
        return send(res, 200, agent);
      }
      if (sub === "tokens" && method === "POST") {
        const input = json();
        tokens.push(input);
        const session = typeof input.session === "string" ? sessions.get(input.session) : null;
        return send(res, 200, {
          token: "tok-secret",
          id: "tok_1",
          projectId: PROJECT,
          agents: session ? [session.agentId] : (input.agents ?? []),
          session: session?.id ?? null,
          grants: input.grants,
          author: { kind: "user", ...(input.author as object) },
          expiresAt: "2030-01-01T00:00:00.000Z",
        });
      }
      if (sub === "agents" && method === "GET") {
        const data = [...agents.values()].filter((agent) => agent.projectId === PROJECT);
        return send(res, 200, { data, nextCursor: null });
      }
    }
    if (root === "agents" && id !== undefined) {
      const agent = agents.get(id);
      if (agent === undefined) return send(res, 404, paddockError("not_found", "no agent"));
      if (sub === undefined && method === "GET") return send(res, 200, agent);
      if (sub === "exec" && method === "POST") {
        const input = json() as { command: Array<string>; cwd?: string };
        if (input.command[0] === "refused")
          return send(res, 403, paddockError("forbidden", "the plan runs 2", "sandbox_refused"));
        if (input.command[0] === "wake-failed") {
          res.writeHead(503, { "content-type": "application/json", "retry-after": "30" });
          return res.end(
            JSON.stringify({
              error: {
                code: "unavailable",
                message: "the sandbox did not wake",
                reason: "wake_failed",
                details: { retryAt: "2030-01-01T00:00:30.000Z" },
              },
            }),
          );
        }
        if (input.command[0] === "asleep")
          return send(
            res,
            503,
            paddockError("unavailable", "did not wake", "provider_unreachable"),
          );
        if (input.cwd === "gone") {
          return send(res, 400, {
            error: {
              code: "invalid_request",
              message: "exec: the working directory /home/user/workspace/gone does not exist",
              reason: null,
              details: { field: "cwd" },
            },
          });
        }
        if (input.command[0] === "missing") {
          return send(res, 404, {
            error: { code: "not_found", message: "no such command", reason: null, details: null },
          });
        }
        return send(res, 200, {
          exitCode: 0,
          signal: null,
          stdout: input.command.join(" "),
          stderr: "",
          truncated: false,
          durationMs: 1,
        });
      }
      if (sub === undefined && method === "PATCH") {
        agent.metadata = { ...agent.metadata, ...(json().metadata as Record<string, unknown>) };
        return send(res, 200, agent);
      }
      if (sub === undefined && method === "DELETE") {
        if (state.conflictOnDelete) {
          return send(res, 409, paddockError("conflict", "busy", "agent_busy"));
        }
        agents.delete(id);
        return send(res, 204);
      }
      if (sub === "template" && method === "POST") {
        upgrades.push(json());
        return send(res, 200, agent);
      }
      if (sub === "config") return send(res, 200, { agent: json() });
      if (sub === "secrets" && method === "GET")
        return send(res, 200, { data: [], nextCursor: null });
      if (sub === "secrets" && method === "PUT") {
        return send(res, 200, {
          name,
          setAt: "2030-01-01T00:00:00.000Z",
          declared: false,
          hosts: null,
        });
      }
    }
    if (root === "sessions" && id !== undefined) {
      const session = sessions.get(id);
      if (session === undefined) return send(res, 404, paddockError("not_found", "no session"));
      if (sub === "events" && method === "GET") {
        return send(res, 200, {
          data: [
            {
              id: `evt_${session.id}_1`,
              seq: 1,
              type: "message.queued",
              agentId: session.agentId,
              sessionId: session.id,
              threadId: null,
              turnId: null,
              actor: { kind: "user", id: USER },
              cause: null,
              occurredAt: "2030-01-01T00:00:00.000Z",
              recordedAt: "2030-01-01T00:00:00.000Z",
              data: {
                message: {
                  id: "msg_1",
                  kind: "user.text",
                  content: { text: session.firstMessage },
                  replyTo: null,
                  metadata: {},
                },
              },
            },
          ],
          nextCursor: null,
        });
      }
      if (method === "PATCH") {
        session.metadata = { ...session.metadata, ...(json().metadata as Record<string, unknown>) };
        return send(res, 200, { ...session, threads: [] });
      }
      if (method === "GET") return send(res, 200, { ...session, threads: [] });
      if (method === "DELETE") {
        session.deleted = true;
        return send(res, 204);
      }
    }
    send(res, 404, paddockError("not_found", `no route ${method} ${url.pathname}`));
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
  const port = (server.address() as NodeNet.AddressInfo).port;
  const addAgent = (agent: Omit<FakeAgent, "id">) => {
    const id = `agt_${NodeCrypto.randomBytes(8).toString("hex")}`;
    agents.set(id, { id, ...agent });
    return id;
  };
  const addSession = (agentId: string, firstMessage = "First message") => {
    const id = `ses_${NodeCrypto.randomBytes(8).toString("hex")}`;
    sessions.set(id, { id, agentId, deleted: false, metadata: {}, firstMessage });
    return id;
  };
  return {
    url: `http://127.0.0.1:${port}`,
    agents,
    sessions,
    tokens,
    keys,
    writes,
    upgrades,
    state,
    addAgent,
    addSession,
  };
});

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/paddock.test/FakePaddock",
) {}

const layerFakePaddock = Layer.effect(FakePaddock)(makeFakePaddock);

const appLayer = <R>(credential: Effect.Effect<Credentials.PaddockCredential, never, R>) =>
  HttpRouter.serve(Server.layerRoutes).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide(
      Layer.effect(Credentials.PaddockCredentials)(
        Effect.map(credential, (value) =>
          Credentials.PaddockCredentials.of({ forUser: () => Effect.succeed(value) }),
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
  );

const layerApp = appLayer(
  Effect.gen(function* () {
    const fake = yield* FakePaddock;
    return { baseUrl: fake.url, projectId: PROJECT, credential: async () => "pdk_sk_user" };
  }),
).pipe(Layer.provideMerge(layerFakePaddock), Layer.provide(NodeServices.layer));

const signIn = (userId: string, projectId: string) =>
  Effect.gen(function* () {
    yield* Store.bindUser({ userId, email: `${userId}@example.com`, projectId });
    return yield* Store.createSession({ userId, kind: "app" });
  });

const request = (
  token: string,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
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

const untar = (gzipped: Uint8Array) => {
  const tar = NodeZlib.gunzipSync(gzipped);
  const files = new Map<string, { mode: number; text: string }>();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    if (name === "") break;
    const size = Number.parseInt(header.subarray(124, 136).toString("utf8"), 8);
    const mode = Number.parseInt(header.subarray(100, 108).toString("utf8"), 8);
    const text = tar.subarray(offset + 512, offset + 512 + size).toString("utf8");
    files.set(name, { mode, text });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
};

describe("Paddock endpoints", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("needs a signed-in user", () =>
      Effect.gen(function* () {
        const response = yield* HttpClient.execute(HttpClientRequest.get("/paddock/agents"));
        assert.strictEqual(response.status, 401);
      }),
    );

    it.effect("creates agents from the template, uploading it once per project", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const [first, second] = yield* Effect.all(
          [
            request(token, "POST", "/paddock/agents", { name: "  first  " }),
            request(token, "POST", "/paddock/agents", { name: "second" }),
          ],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(first.status, 200);
        assert.strictEqual(second.status, 200);
        assert.deepStrictEqual(first.body.template, { name: "padcode", version: 1 });
        assert.deepStrictEqual(first.body.metadata, { app: "padcode", name: "first" });
        assert.strictEqual(fake.state.uploads, 1);
        assert.isTrue(fake.keys.every((key) => key === "Bearer pdk_sk_user"));

        const template = yield* request(token, "POST", "/paddock/template");
        assert.deepStrictEqual(template.body, { name: "padcode", version: 1 });
        assert.strictEqual(fake.state.uploads, 1);

        const tooLong = yield* request(token, "POST", "/paddock/agents", { name: "x".repeat(65) });
        assert.strictEqual(tooLong.status, 400);
      }),
    );

    it.effect("lists, renames and deletes only Padcode agents of the bound project", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const own = yield* request(token, "POST", "/paddock/agents", { name: "mine" });
        const foreign = fake.addAgent({
          projectId: PROJECT,
          template: null,
          metadata: { app: "other" },
        });
        const listed = yield* request(token, "GET", "/paddock/agents");
        const ids = listed.body.data.map((agent: { id: string }) => agent.id);
        assert.include(ids, own.body.id);
        assert.notInclude(ids, foreign);
        const listedOwn = listed.body.data.find(
          (agent: { id: string }) => agent.id === own.body.id,
        );
        assert.sameMembers(listedOwn.grants, [
          "sessions:manage",
          "files:read",
          "files:write",
          "terminal",
          "usage:read",
        ]);

        const renamed = yield* request(token, "PATCH", `/paddock/agents/${own.body.id}`, {
          name: "renamed",
        });
        assert.strictEqual(renamed.body.metadata.name, "renamed");
        const refused = yield* request(token, "PATCH", `/paddock/agents/${foreign}`, {
          name: "x",
        });
        assert.strictEqual(refused.status, 404);

        const deleted = yield* request(token, "DELETE", `/paddock/agents/${own.body.id}`);
        assert.strictEqual(deleted.status, 204);
        assert.isFalse(fake.agents.has(own.body.id));
      }),
    );

    it.effect(
      "adds and removes project folders of an owned agent, concurrently without losses",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const token = yield* signIn(USER, PROJECT);
          const own = yield* request(token, "POST", "/paddock/agents", { name: "folders" });
          const path = `/paddock/agents/${own.body.id}/projects`;
          const folders = () =>
            JSON.parse(String(fake.agents.get(own.body.id)?.metadata.projects ?? "[]")) as string[];

          yield* Effect.forEach(
            ["/home/user/workspace/a", "/home/user/workspace/b", "/srv/c"],
            (folder) => request(token, "PATCH", path, { add: [folder] }),
            { concurrency: "unbounded" },
          );
          assert.sameMembers(folders(), [
            "/home/user/workspace/a",
            "/home/user/workspace/b",
            "/srv/c",
          ]);

          const removed = yield* request(token, "PATCH", path, { remove: ["/srv/c"] });
          assert.strictEqual(removed.status, 200);
          assert.sameMembers(folders(), ["/home/user/workspace/a", "/home/user/workspace/b"]);
          assert.strictEqual(removed.body.metadata.name, "folders");

          for (const folder of ["relative", "/a/../b", "/a/", "/", `/${"x".repeat(1024)}`]) {
            const refused = yield* request(token, "PATCH", path, { add: [folder] });
            assert.strictEqual(refused.status, 400, folder);
          }
          const foreign = fake.addAgent({
            projectId: PROJECT,
            template: null,
            metadata: { app: "other" },
          });
          const notOwned = yield* request(token, "PATCH", `/paddock/agents/${foreign}/projects`, {
            add: ["/home/user/workspace/a"],
          });
          assert.strictEqual(notOwned.status, 404);
        }),
    );

    it.effect("mints a one-hour token with every grant for agents the user owns", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const agent = yield* request(token, "POST", "/paddock/agents", { name: "tok" });
        const minted = yield* request(token, "POST", "/paddock/token", {
          agentIds: [agent.body.id],
        });
        assert.strictEqual(minted.status, 200);
        assert.strictEqual(minted.body.token, "tok-secret");
        assert.deepStrictEqual(fake.tokens.at(-1), {
          agents: [agent.body.id],
          author: { id: USER, name: `${USER}@example.com` },
          grants: ["sessions:manage", "files:read", "files:write", "terminal", "usage:read"],
          ttlSeconds: 3600,
        });
      }),
    );

    it.effect("refuses a project-wide token scope", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        yield* request(token, "POST", "/paddock/agents", { name: "proj" });
        const before = fake.tokens.length;
        const minted = yield* request(token, "POST", "/paddock/token", { project: true });
        assert.strictEqual(minted.status, 400);
        assert.strictEqual(fake.tokens.length, before);
      }),
    );

    it.effect("mints a session token only for a session of an owned agent", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const agent = yield* request(token, "POST", "/paddock/agents", { name: "ses" });
        const sessionId = fake.addSession(agent.body.id);
        const minted = yield* request(token, "POST", "/paddock/token", { sessionId });
        assert.strictEqual(minted.status, 200);
        assert.deepStrictEqual(fake.tokens.at(-1), {
          session: sessionId,
          author: { id: USER, name: `${USER}@example.com` },
          grants: ["sessions:manage"],
          ttlSeconds: 3600,
        });

        const elsewhere = fake.addAgent({
          projectId: OTHER_PROJECT,
          template: null,
          metadata: { app: "padcode" },
        });
        const count = fake.tokens.length;
        const foreignAgent = yield* request(token, "POST", "/paddock/token", {
          agentIds: [elsewhere],
        });
        const foreignSession = yield* request(token, "POST", "/paddock/token", {
          sessionId: fake.addSession(elsewhere),
        });
        const missing = yield* request(token, "POST", "/paddock/token", {
          agentIds: ["agt_none"],
        });
        const mixed = yield* request(token, "POST", "/paddock/token", {
          agentIds: [agent.body.id, elsewhere],
        });
        const malformed = yield* request(token, "POST", "/paddock/token", { agentId: elsewhere });
        assert.deepStrictEqual(
          [
            foreignAgent.status,
            foreignSession.status,
            missing.status,
            mixed.status,
            malformed.status,
          ],
          [404, 404, 404, 404, 400],
        );
        assert.strictEqual(fake.tokens.length, count);
      }),
    );

    it.effect("regenerates a title from the first message of an owned session", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const agent = yield* request(token, "POST", "/paddock/agents", { name: "titles" });
        const sessionId = fake.addSession(agent.body.id, "  Fix   the login bug\nnow ");
        const session = fake.sessions.get(sessionId);
        if (session !== undefined) session.metadata = { title: "Renamed by hand" };
        const regenerated = yield* request(token, "POST", `/paddock/sessions/${sessionId}/title`);
        assert.strictEqual(regenerated.status, 200);
        assert.deepStrictEqual(regenerated.body, { title: "Fix the login bug now" });
        assert.strictEqual(fake.sessions.get(sessionId)?.metadata.title, "Fix the login bug now");

        const elsewhere = fake.addAgent({
          projectId: OTHER_PROJECT,
          template: null,
          metadata: { app: "padcode" },
        });
        const foreign = fake.addSession(elsewhere);
        const refused = yield* request(token, "POST", `/paddock/sessions/${foreign}/title`);
        assert.strictEqual(refused.status, 404);
        assert.deepStrictEqual(fake.sessions.get(foreign)?.metadata, {});

        const otherApp = fake.addAgent({ projectId: PROJECT, template: null, metadata: {} });
        const notOurs = fake.addSession(otherApp);
        const skipped = yield* request(token, "POST", `/paddock/sessions/${notOurs}/title`);
        assert.strictEqual(skipped.status, 404);

        const empty = fake.addSession(agent.body.id, " ");
        const untitled = yield* request(token, "POST", `/paddock/sessions/${empty}/title`);
        assert.strictEqual(untitled.status, 409);
        assert.strictEqual(untitled.body.error.code, "no_messages");
      }),
    );

    it.effect("passes Paddock's refusals through with their reason", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const agent = yield* request(token, "POST", "/paddock/agents", { name: "busy" });
        fake.state.conflictOnDelete = true;
        const refused = yield* request(token, "DELETE", `/paddock/agents/${agent.body.id}`);
        fake.state.conflictOnDelete = false;
        assert.strictEqual(refused.status, 409);
        assert.deepStrictEqual(refused.body, { error: { code: "agent_busy", message: "busy" } });
      }),
    );

    it.effect("refuses every agent route for an agent outside the bound project", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const foreign = fake.addAgent({
          projectId: OTHER_PROJECT,
          template: null,
          metadata: { app: "padcode" },
        });
        const base = `/paddock/agents/${foreign}`;
        const routes: Array<[Parameters<typeof request>[1], string, unknown]> = [
          ["PATCH", base, { name: "x" }],
          ["DELETE", base, undefined],
          ["POST", `${base}/upgrade`, undefined],
          ["POST", `${base}/exec`, { command: ["git", "status"] }],
          ["GET", `${base}/config`, undefined],
          ["PATCH", `${base}/config`, { env: { A: "1" } }],
          ["PUT", `${base}/config/mcp-servers/docs`, { kind: "http", url: "https://x.test" }],
          ["PUT", `${base}/config/mcp-servers/docs/enabled`, { enabled: false }],
          ["DELETE", `${base}/config/mcp-servers/docs`, undefined],
          ["GET", `${base}/secrets`, undefined],
          ["PUT", `${base}/secrets/A`, { value: "v" }],
          ["DELETE", `${base}/secrets/A`, undefined],
        ];
        fake.writes.length = 0;
        for (const [method, path, payload] of routes) {
          const response = yield* request(token, method, path, payload);
          assert.strictEqual(response.status, 404, `${method} ${path}`);
        }
        assert.deepStrictEqual(fake.writes, []);
      }),
    );

    it.effect("runs a command in an owned agent's sandbox within bounds", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const agent = yield* request(token, "POST", "/paddock/agents", { name: "exec" });
        const path = `/paddock/agents/${agent.body.id}/exec`;
        const ran = yield* request(token, "POST", path, {
          command: ["git", "status"],
          cwd: "repo",
        });
        assert.strictEqual(ran.status, 200);
        assert.strictEqual(ran.body.stdout, "git status");
        const missing = yield* request(token, "POST", path, { command: ["missing"] });
        assert.deepStrictEqual(
          [missing.status, missing.body.error.code],
          [404, "command_not_found"],
        );
        const refused = yield* request(token, "POST", path, { command: ["refused"] });
        assert.deepStrictEqual(
          [refused.status, refused.body.error.code, refused.body.error.message],
          [403, "sandbox_refused", "the plan runs 2"],
        );
        const asleep = yield* request(token, "POST", path, { command: ["asleep"] });
        assert.deepStrictEqual(
          [asleep.status, asleep.body.error.code],
          [503, "provider_unreachable"],
        );
        const wakeFailed = yield* request(token, "POST", path, { command: ["wake-failed"] });
        assert.deepStrictEqual(
          [
            wakeFailed.status,
            wakeFailed.body.error.code,
            wakeFailed.body.error.retryAt,
            wakeFailed.body.error.retryAfterMs,
          ],
          [503, "wake_failed", "2030-01-01T00:00:30.000Z", 30_000],
        );
        const gone = yield* request(token, "POST", path, { command: ["git"], cwd: "gone" });
        assert.deepStrictEqual([gone.status, gone.body.error.code], [400, "invalid_request"]);
        const empty = yield* request(token, "POST", path, { command: [] });
        const tooLong = yield* request(token, "POST", path, {
          command: ["git"],
          timeoutSeconds: 3600,
        });
        const extra = yield* request(token, "POST", path, { command: ["git"], shell: true });
        const bigStdin = yield* request(token, "POST", path, {
          command: ["cat"],
          stdin: "x".repeat(1024 * 1024 + 1),
        });
        const manyArgs = yield* request(token, "POST", path, {
          command: Array.from({ length: 257 }, () => "a"),
        });
        assert.deepStrictEqual(
          [empty.status, tooLong.status, extra.status, bigStdin.status, manyArgs.status],
          [400, 400, 400, 400, 400],
        );
        const foreign = fake.addAgent({
          projectId: OTHER_PROJECT,
          template: null,
          metadata: { app: "padcode" },
        });
        const notPadcode = fake.addAgent({ projectId: PROJECT, template: null, metadata: {} });
        fake.writes.length = 0;
        for (const agentId of [foreign, notPadcode]) {
          const refused = yield* request(token, "POST", `/paddock/agents/${agentId}/exec`, {
            command: ["git", "status"],
          });
          assert.strictEqual(refused.status, 404);
        }
        assert.deepStrictEqual(fake.writes, []);
      }),
    );

    it.effect("upgrades to this build's template and reruns its setup", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const agent = yield* request(token, "POST", "/paddock/agents", { name: "up" });
        const upgraded = yield* request(token, "POST", `/paddock/agents/${agent.body.id}/upgrade`);
        assert.strictEqual(upgraded.status, 200);
        assert.deepStrictEqual(fake.upgrades.at(-1), { template: "padcode@1", rerunSetup: true });
      }),
    );

    it.effect("uploads the template again when Paddock lost the cached version", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        yield* request(token, "POST", "/paddock/template");
        const uploads = fake.state.uploads;
        fake.state.missingVersions.add(1);
        fake.state.version = 2;
        const created = yield* request(token, "POST", "/paddock/agents", { name: "again" });
        assert.strictEqual(created.status, 200);
        assert.deepStrictEqual(created.body.template, { name: "padcode", version: 2 });
        assert.strictEqual(fake.state.uploads, uploads + 1);
      }),
    );

    it.effect("checks MCP server specs before sending them", () =>
      Effect.gen(function* () {
        const token = yield* signIn(USER, PROJECT);
        const agent = yield* request(token, "POST", "/paddock/agents", { name: "mcp" });
        const path = `/paddock/agents/${agent.body.id}/config/mcp-servers/docs`;
        const ok = yield* request(token, "PUT", path, {
          kind: "stdio",
          command: "docs-mcp",
          args: ["--port", "1"],
        });
        assert.strictEqual(ok.status, 200);
        assert.deepStrictEqual(ok.body.agent, {
          kind: "stdio",
          command: "docs-mcp",
          args: ["--port", "1"],
        });
        const bad = yield* request(token, "PUT", path, { kind: "ws", url: "x" });
        const extra = yield* request(token, "PUT", path, {
          kind: "http",
          url: "https://x.test",
          author: { type: "user" },
        });
        assert.deepStrictEqual([bad.status, extra.status], [400, 400]);
      }),
    );

    it.effect("maps Paddock's auth refusals and failures", () =>
      Effect.gen(function* () {
        const token = yield* signIn(USER, PROJECT);
        const unauthorized = yield* request(token, "GET", "/paddock/agents/agt_status401/config");
        const forbidden = yield* request(token, "GET", "/paddock/agents/agt_status403/config");
        const failed = yield* request(token, "GET", "/paddock/agents/agt_status500/config");
        assert.deepStrictEqual(
          [unauthorized.status, unauthorized.body.error.code],
          [409, "no_paddock_credential"],
        );
        assert.deepStrictEqual([forbidden.status, forbidden.body.error.code], [403, "no_role"]);
        assert.deepStrictEqual(
          [failed.status, failed.body.error.code],
          [502, "paddock_unavailable"],
        );
      }),
    );

    it.effect("refuses cookie writes from other origins", () =>
      Effect.gen(function* () {
        yield* Store.bindUser({ userId: USER, email: `${USER}@example.com`, projectId: PROJECT });
        const session = yield* Store.createSession({ userId: USER, kind: "web" });
        const response = yield* HttpClient.execute(
          HttpClientRequest.post("/paddock/agents").pipe(
            HttpClientRequest.setHeaders({
              cookie: `padcode_session=${session}`,
              origin: "https://evil.example",
            }),
            HttpClientRequest.bodyJsonUnsafe({ name: "x" }),
          ),
        );
        assert.strictEqual(response.status, 403);
      }),
    );
  });
});

describe("template bundle", () => {
  it("packs paddock.yaml and an executable setup script that installs pinned gh and rg", () => {
    const files = untar(templateBundle());
    assert.deepStrictEqual([...files.keys()], [".paddock/bundle.json", "paddock.yaml", "setup.sh"]);
    assert.include(files.get("paddock.yaml")?.text, "name: padcode\n");
    assert.include(files.get("paddock.yaml")?.text, "setup: setup.sh");
    assert.strictEqual(files.get("setup.sh")?.mode, 0o755);
    assert.match(files.get("setup.sh")?.text ?? "", /sha256sum -c/);
    assert.include(files.get("setup.sh")?.text, "ripgrep-16.0.0-$rg_arch-unknown-linux-musl");
    assert.deepStrictEqual(templateBundle(), templateBundle());
  });
});

const localPaddock = process.env.PADCODE_TEST_PADDOCK_URL;
const localProject = process.env.PADCODE_TEST_PADDOCK_PROJECT ?? "";
const localKey = process.env.PADCODE_TEST_PADDOCK_KEY ?? "";

describe.skipIf(!localPaddock)("against a local Paddock", () => {
  const layerLocal = appLayer(
    Effect.succeed({
      baseUrl: localPaddock ?? "",
      projectId: localProject,
      credential: async () => localKey,
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  it.layer(layerLocal, { excludeTestServices: true })((it) => {
    it.effect("creates an agent, mints a token, rotates a secret and deletes the agent", () =>
      Effect.gen(function* () {
        const user = `s3_local_${run}`;
        const token = yield* signIn(user, localProject);
        const created = yield* request(token, "POST", "/paddock/agents", {
          name: `rb-s3-it-${run}`,
        });
        assert.strictEqual(created.status, 200);
        const agentId: string = created.body.id;
        assert.strictEqual(created.body.template.name, "padcode");

        const minted = yield* request(token, "POST", "/paddock/token", { agentIds: [agentId] });
        assert.strictEqual(minted.status, 200);
        assert.deepStrictEqual(minted.body.agents, [agentId]);
        assert.sameMembers(minted.body.grants, [
          "sessions:manage",
          "files:read",
          "files:write",
          "terminal",
          "usage:read",
        ]);

        const set = yield* request(token, "PUT", `/paddock/agents/${agentId}/secrets/RB_S3`, {
          value: "v",
        });
        assert.strictEqual(set.status, 200);
        assert.notProperty(set.body, "value");
        const secrets = yield* request(token, "GET", `/paddock/agents/${agentId}/secrets`);
        assert.deepStrictEqual(
          secrets.body.data.map((secret: { name: string }) => secret.name),
          ["RB_S3"],
        );

        const config = yield* request(token, "PATCH", `/paddock/agents/${agentId}/config`, {
          env: { RB_S3: "1" },
        });
        assert.deepStrictEqual(config.body.agent.env, { RB_S3: "1" });

        const upgraded = yield* request(token, "POST", `/paddock/agents/${agentId}/upgrade`, {});
        assert.strictEqual(upgraded.status, 200);

        const ran = yield* request(token, "POST", `/paddock/agents/${agentId}/exec`, {
          command: ["git", "--version"],
        });
        assert.strictEqual(ran.status, 200);
        assert.match(ran.body.stdout, /^git version /);

        assert.strictEqual(
          (yield* request(token, "DELETE", `/paddock/agents/${agentId}`)).status,
          204,
        );
        assert.strictEqual(
          (yield* request(token, "POST", "/paddock/token", { agentIds: [agentId] })).status,
          404,
        );
      }),
    );
  });
});
