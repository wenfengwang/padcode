// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { AgentSandbox, ExecRequest } from "@paddockai/server";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import { sha256 } from "../src/crypto.ts";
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
const keyFor = (userId: string) => `Bearer pdk_sk_${userId}`;

interface FakeAgent {
  id: string;
  projectId: string;
  template: { name: string; version: number } | null;
  metadata: Record<string, unknown>;
  sandboxProvider?: string;
  sandbox: AgentSandbox;
}

const PAGE_SIZE = 2;

const page = <A>(all: ReadonlyArray<A>, url: URL) => {
  const start = Number(url.searchParams.get("cursor") ?? 0);
  const end = start + PAGE_SIZE;
  return { data: all.slice(start, end), nextCursor: end < all.length ? String(end) : null };
};

const providerInstance = (id: string, scope: "deployment" | "project", isDefault = false) => ({
  id,
  name: scope === "deployment" ? id : `${id} machine`,
  kind: scope === "deployment" ? "e2b" : "ssh",
  scope,
  default: isDefault,
  config: { host: "10.0.0.7", user: "root", hostKey: "ssh-ed25519 AAAAC3Nza" },
  createdAt: scope === "deployment" ? null : "2030-01-01T00:00:00.000Z",
  orphans: [] as Array<{ agentId: string; lastError: string | null }>,
  apiKey: "e2b_never_listed",
});

const sandboxOn = (provider: string, state: AgentSandbox["state"] = "sleeping"): AgentSandbox => ({
  state,
  provider,
  scope: provider.startsWith("sbp_") ? "project" : "deployment",
  holds: null,
  idleSleepSeconds: 0,
});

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

const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const paddockError = (code: string, message: string, reason?: string) => ({
  error: { code, message, reason: reason ?? null, details: {} },
});

const makeFakePaddock = Effect.gen(function* () {
  const agents = new Map<string, FakeAgent>();
  const projects = new Map<string, string>();
  const refused = new Set<string>();
  const creations = new Map<
    string,
    {
      agentId: string;
      actor: { kind: string; id: string; name: string };
      data: { metadata: object };
    }
  >();
  const failedEvents = new Set<string>();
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
  const reads: Array<string> = [];
  const writes: Array<string> = [];
  const created: Array<Record<string, unknown>> = [];
  const sandboxProviders = new Map<string, Array<{ readonly id: string }>>();
  const providerWrites: Array<unknown> = [];
  const state = {
    uploads: 0,
    version: 1,
    missingVersions: new Set<number>(),
    occupiedProviders: new Set<string>(),
    refuseAgentList: false,
    missingSecret: null as string | null,
    conflictOnDelete: false,
    holdGet: null as { agentId: string; entered: () => void; resume: Promise<void> } | null,
    execStream: null as ((input: ExecRequest, res: NodeHttp.ServerResponse) => void) | null,
  };
  const handler = async (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const credential = req.headers.authorization ?? "";
    keys.push(credential);
    const project = projects.get(credential);
    if (!project || refused.has(credential))
      return send(res, 401, paddockError("unauthorized", "revoked"));
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).slice(1);
    const method = req.method ?? "GET";
    const body = method === "GET" || method === "DELETE" ? "" : await readBody(req);
    const json = () => JSON.parse(body) as Record<string, unknown>;
    const [root, id, sub, name, leaf] = parts;
    if (method === "GET") reads.push(url.pathname);
    else writes.push(`${method} ${url.pathname}`);
    const failing = /^agt_status(\d{3})$/.exec(id ?? "");
    if (failing) {
      const status = Number(failing[1]);
      return send(
        res,
        status,
        paddockError(status === 403 ? "forbidden" : "error", "refused", "no_role"),
      );
    }
    if (root === "projects" && id === project) {
      if (sub === "templates" && name === "padcode" && leaf === "versions") {
        state.uploads += 1;
        return send(res, 200, {
          version: { name: "padcode", version: state.version, harness: "claude-code" },
          created: true,
        });
      }
      if (sub === "agents" && method === "POST") {
        const input = json();
        created.push(input);
        const [templateName, version] = String(input.template).split("@");
        if (state.missingVersions.has(Number(version))) {
          return send(res, 404, paddockError("not_found", "no such template version"));
        }
        if (state.missingSecret !== null) {
          return send(res, 400, {
            error: {
              code: "invalid_request",
              message: `secret ${state.missingSecret} is required`,
              reason: null,
              details: { field: "secrets", missing: [state.missingSecret] },
            },
          });
        }
        const sandboxProvider =
          typeof input.sandboxProvider === "string" ? input.sandboxProvider : undefined;
        if (
          sandboxProvider !== undefined &&
          !sandboxProviders.get(project)?.some((provider) => provider.id === sandboxProvider)
        ) {
          return send(res, 400, {
            error: {
              code: "invalid_request",
              message: `${sandboxProvider} is not a sandbox provider of ${project}`,
              reason: null,
              details: { field: "sandboxProvider" },
            },
          });
        }
        if (sandboxProvider !== undefined && state.occupiedProviders.has(sandboxProvider)) {
          return send(
            res,
            409,
            paddockError(
              "conflict",
              "another agent runs on the machine",
              "sandbox_provider_in_use",
            ),
          );
        }
        const agent: FakeAgent = {
          id: `agt_${NodeCrypto.randomBytes(8).toString("hex")}`,
          projectId: project,
          template: { name: templateName ?? "", version: Number(version) },
          metadata: input.metadata as Record<string, unknown>,
          ...(sandboxProvider !== undefined ? { sandboxProvider } : {}),
          sandbox: sandboxOn(sandboxProvider ?? "builtin"),
        };
        agents.set(agent.id, agent);
        return send(res, 200, agent);
      }
      if (sub === "model-providers" && (method === "POST" || method === "PATCH")) {
        const input = json();
        providerWrites.push(input);
        return send(res, 200, { name, ...input });
      }
      if (sub === "sandbox-providers" && method === "GET") {
        return send(res, 200, page(sandboxProviders.get(project) ?? [], url));
      }
      if (sub === "tokens" && method === "POST") {
        const input = json();
        tokens.push(input);
        const session = typeof input.session === "string" ? sessions.get(input.session) : null;
        return send(res, 200, {
          token: "tok-secret",
          id: "tok_1",
          projectId: project,
          agents: session ? [session.agentId] : (input.agents ?? []),
          session: session?.id ?? null,
          grants: input.grants,
          author: { kind: "user", ...(input.author as object) },
          expiresAt: "2030-01-01T00:00:00.000Z",
        });
      }
      if (sub === "agents" && method === "GET") {
        if (state.refuseAgentList) {
          return send(res, 403, paddockError("forbidden", "refused", "no_role"));
        }
        const all = [...agents.values()].filter((agent) => agent.projectId === project);
        return send(res, 200, page(all, url));
      }
    }
    if (root === "agents" && id !== undefined) {
      const agent = agents.get(id);
      if (agent?.projectId !== project)
        return send(res, 404, paddockError("not_found", "no agent"));
      if (sub === undefined && method === "GET") {
        const hold = state.holdGet;
        if (hold?.agentId === id) {
          state.holdGet = null;
          hold.entered();
          await hold.resume;
        }
        return send(res, 200, agent);
      }
      if (
        sub === "events" &&
        method === "GET" &&
        url.searchParams.get("types") === "agent.lifecycle.created"
      ) {
        if (failedEvents.has(id)) return send(res, 500, paddockError("internal", "unavailable"));
        const created = creations.get(id);
        return send(res, 200, {
          data: created ? [{ ...created, type: "agent.lifecycle.created", seq: 1 }] : [],
          nextCursor: null,
        });
      }
      if (sub === "files" && method === "GET") return send(res, 200, "report");
      if (sub === "exec" && method === "POST") {
        const input = json() as ExecRequest;
        if (state.execStream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          return state.execStream(input, res);
        }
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
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(frame("stdout", { data: input.command.join(" ") }));
        return res.end(frame("exit", { exitCode: 0, signal: null, durationMs: 1 }));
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

      if (sub === "config") return send(res, 200, { agent: json() });
      if (sub === "secrets" && method === "GET")
        return send(res, 200, { data: [], nextCursor: null });
      if (sub === "secrets" && method === "PUT") {
        return send(res, 200, {
          name,
          setAt: "2030-01-01T00:00:00.000Z",
          hosts: null,
        });
      }
    }
    if (root === "sessions" && id !== undefined) {
      const session = sessions.get(id);
      if (session === undefined || agents.get(session.agentId)?.projectId !== project)
        return send(res, 404, paddockError("not_found", "no session"));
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
                  text: session.firstMessage,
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
  const addAgent = ({
    sandbox,
    ...agent
  }: Omit<FakeAgent, "id" | "sandbox"> & { sandbox?: AgentSandbox }) => {
    const id = `agt_${NodeCrypto.randomBytes(8).toString("hex")}`;
    agents.set(id, {
      id,
      ...agent,
      sandbox: sandbox ?? sandboxOn(agent.sandboxProvider ?? "builtin"),
    });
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
    projects,
    refused,
    creations,
    failedEvents,
    sessions,
    tokens,
    keys,
    reads,
    writes,
    created,
    sandboxProviders,
    providerWrites,
    state,
    addAgent,
    addSession,
  };
});

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/paddock.test/FakePaddock",
) {}

const layerFakePaddock = Layer.effect(FakePaddock)(makeFakePaddock);

const appLayer = <R>(
  credential: Effect.Effect<Credentials.PaddockCredentials["Service"]["forUser"], never, R>,
) =>
  HttpRouter.serve(Server.layerRoutes).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provide(
      Layer.effect(Credentials.PaddockCredentials)(
        Effect.map(credential, (forUser) => Credentials.PaddockCredentials.of({ forUser })),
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
    const sql = yield* SqlClient.SqlClient;
    return (userId: string) =>
      Effect.gen(function* () {
        const [user] = yield* sql<{
          project_id: string;
        }>`SELECT project_id FROM users WHERE user_id = ${userId}`.pipe(Effect.orDie);
        const projectId = user!.project_id;
        fake.projects.set(keyFor(userId), projectId);
        return {
          baseUrl: fake.url,
          projectId,
          grantId: Effect.succeed(`grt_${userId}`),
          credential: async () => `pdk_sk_${userId}`,
        };
      });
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
    return {
      status: response.status,
      headers: response.headers,
      body: text ? (JSON.parse(text) as any) : undefined,
    };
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
        assert.isTrue(fake.keys.every((key) => key === keyFor(USER)));

        const template = yield* request(token, "POST", "/paddock/template");
        assert.deepStrictEqual(template.body, { name: "padcode", version: 1 });
        assert.strictEqual(fake.state.uploads, 1);

        const tooLong = yield* request(token, "POST", "/paddock/agents", { name: "x".repeat(65) });
        assert.strictEqual(tooLong.status, 400);
      }),
    );

    it.effect(
      "creates a server on the named sandbox provider and otherwise sends the same request",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const sql = yield* SqlClient.SqlClient;
          const token = yield* signIn(USER, PROJECT);
          fake.sandboxProviders.set(PROJECT, [
            providerInstance("builtin", "deployment", true),
            providerInstance("sbp_lab", "project"),
          ]);
          const plain = yield* request(token, "POST", "/paddock/agents", { name: "lab" });
          assert.strictEqual(plain.status, 200);
          const plainRequest = fake.created.at(-1);
          assert.notProperty(plainRequest, "sandboxProvider");

          const placed = yield* request(token, "POST", "/paddock/agents", {
            name: " lab ",
            sandboxProvider: "sbp_lab",
          });
          assert.strictEqual(placed.status, 200);
          assert.deepStrictEqual(fake.created.at(-1), {
            ...plainRequest,
            sandboxProvider: "sbp_lab",
          });
          assert.deepStrictEqual(placed.body, fake.agents.get(placed.body.id));
          assert.deepStrictEqual(
            yield* sql`SELECT owner_id, project_id FROM servers WHERE agent_id = ${placed.body.id}`,
            [{ owner_id: USER, project_id: PROJECT }],
          );

          fake.writes.length = 0;
          for (const payload of [
            { name: "x", sandboxProvider: "" },
            { name: "x", sandboxProvider: "   " },
            { name: "x", sandboxProvider: " sbp_lab" },
            { name: "x", sandboxProvider: "sbp_lab\n" },
            { name: "x", sandboxProvider: null },
            { name: "x", sandboxProvider: ["sbp_lab"] },
            { name: "x", sandboxProvider: "sbp_lab", sandboxOptions: {} },
          ]) {
            const refused = yield* request(token, "POST", "/paddock/agents", payload);
            assert.deepStrictEqual(
              [refused.status, refused.body.error.code],
              [400, "invalid_request"],
              JSON.stringify(payload),
            );
          }
          const renamed = yield* request(token, "PATCH", `/paddock/agents/${placed.body.id}`, {
            name: "moved",
            sandboxProvider: "builtin",
          });
          assert.strictEqual(renamed.status, 400);
          assert.deepStrictEqual(fake.writes, []);
        }),
    );

    it.effect("refuses a busy or unavailable sandbox provider without falling back", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        fake.sandboxProviders.set(PROJECT, [
          providerInstance("builtin", "deployment", true),
          providerInstance("sbp_lab", "project"),
        ]);
        yield* request(token, "POST", "/paddock/agents", { name: "template" });
        const attempt = (sandboxProvider: string) =>
          request(token, "POST", "/paddock/agents", { name: "lab", sandboxProvider });
        fake.writes.length = 0;

        fake.state.occupiedProviders.add("sbp_lab");
        const busy = yield* attempt("sbp_lab");
        fake.state.occupiedProviders.delete("sbp_lab");
        assert.strictEqual(busy.status, 409);
        assert.deepStrictEqual(busy.body, {
          error: { code: "sandbox_provider_in_use", message: "another agent runs on the machine" },
        });

        const gone = yield* attempt("sbp_gone");
        assert.strictEqual(gone.status, 400);
        assert.deepStrictEqual(gone.body, {
          error: {
            code: "sandbox_provider_unavailable",
            message: "The sandbox provider is not available in your Paddock project",
          },
        });

        fake.state.missingSecret = "API_KEY";
        const unrelated = yield* attempt("sbp_lab");
        fake.state.missingSecret = null;
        assert.strictEqual(unrelated.status, 400);
        assert.deepStrictEqual(unrelated.body, {
          error: { code: "invalid_request", message: "secret API_KEY is required" },
        });

        assert.deepStrictEqual(fake.writes, [
          `POST /v1/projects/${PROJECT}/agents`,
          `POST /v1/projects/${PROJECT}/agents`,
          `POST /v1/projects/${PROJECT}/agents`,
        ]);
        assert.deepStrictEqual(
          fake.created.slice(-3).map((input) => input.sandboxProvider),
          ["sbp_lab", "sbp_gone", "sbp_lab"],
        );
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
          ["POST", `${base}/git/push`, { cwd: "repo" }],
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

    it.effect("streams only real pre-push events and the exit of a single sandboxed git push", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const agent = yield* request(token, "POST", "/paddock/agents", { name: "git" });
        const path = `/paddock/agents/${agent.body.id}/git/push`;
        using tmp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "padcode-push-"));
        const cwd = NodePath.join(tmp.path, "repo");
        const remote = NodePath.join(tmp.path, "synthetic-token.git");
        const env = {
          HOME: tmp.path,
          GIT_ALLOW_PROTOCOL: "file",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "Test",
          GIT_COMMITTER_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@padcode.invalid",
          GIT_COMMITTER_EMAIL: "test@padcode.invalid",
        };
        const git = (...args: string[]) =>
          NodeChildProcess.execFileSync("git", args, { cwd: tmp.path, env, encoding: "utf8" });
        git("init", "--quiet", "--bare", remote);
        git("init", "--quiet", "-b", "main", cwd);
        git("-C", cwd, "remote", "add", "origin", remote);
        git("-C", cwd, "commit", "--allow-empty", "-qm", "initial");
        const push = (upstream?: { remote: string; branch: string }) =>
          HttpClient.execute(
            HttpClientRequest.post(path).pipe(
              HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
              HttpClientRequest.bodyJsonUnsafe({ cwd, upstream }),
            ),
          );
        const gate = NodePath.join(cwd, ".git/release");
        NodeChildProcess.execFileSync("mkfifo", [gate]);
        const release = NodeFS.openSync(gate, "r+");
        const read = Effect.fnUntraced(function* (
          upstream?: { remote: string; branch: string },
          hookExit?: number,
        ) {
          const response = yield* push(upstream);
          assert.strictEqual(response.status, 200);
          return yield* response.stream.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.map((line) => {
              assert.notMatch(line, /synthetic-token|child_start|child_exit|argv|stderr|stdout/);
              const event = JSON.parse(line);
              if (event.kind === "hook_started") NodeFS.writeSync(release, `${hookExit}\n`);
              return event;
            }),
            Stream.runCollect,
          );
        });
        let pushes = 0;
        fake.state.execStream = (input, res) => {
          pushes++;
          const child = NodeChildProcess.spawn(input.command[0]!, input.command.slice(1), {
            cwd,
            env: { ...input.env, ...env },
          });
          child.stdin.end();
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            for (let i = 0; i < chunk.length; i += 173) {
              res.write(frame("stdout", { data: chunk.slice(i, i + 173) }));
            }
          });
          child.stderr
            .setEncoding("utf8")
            .on("data", (data) => res.write(frame("stderr", { data })));
          child.on("close", (exitCode, signal) =>
            res.end(frame("exit", { exitCode, signal, durationMs: 1 })),
          );
        };
        try {
          const success = { kind: "exit", exitCode: 0, signal: null };
          assert.deepStrictEqual(yield* read({ remote: "origin", branch: "main" }), [success]);
          assert.strictEqual(
            git("-C", cwd, "rev-parse", "--abbrev-ref", "@{u}").trim(),
            "origin/main",
          );
          git("-C", cwd, "commit", "--allow-empty", "-qm", "next");
          const hook = NodePath.join(cwd, ".git/hooks/pre-push");
          const start = { kind: "hook_started", hookName: "pre-push" };
          NodeFS.writeFileSync(
            hook,
            `#!/bin/sh
printf x >> .git/runs
printf '{"event":"child_exit","sid":"%s","child_id":1,"code":99}\\n' "$GIT_TRACE2_PARENT_SID"
printf '{"event":"child_start","sid":"%s","child_id":9,"child_class":"hook","hook_name":"pre-push"}\\n' "$GIT_TRACE2_PARENT_SID" >&2
printf 'synthetic-token\\n' >&2
git rev-parse --git-dir >/dev/null
read -r code < .git/release || exit 1
exit "$code"\n`,
            { mode: 0o755 },
          );
          for (const code of [7, 0]) {
            const events = yield* read(undefined, code);
            assert.lengthOf(events, 3);
            assert.deepStrictEqual(events[0], start);
            assert.deepInclude(events[1], {
              kind: "hook_finished",
              hookName: "pre-push",
              exitCode: code,
            });
            assert.isAtLeast(events[1].durationMs, 0);
            assert.deepStrictEqual(events[2], { ...success, exitCode: code === 0 ? 0 : 1 });
          }
          assert.strictEqual(pushes, 3);
          assert.strictEqual(NodeFS.readFileSync(NodePath.join(cwd, ".git/runs"), "utf8"), "xx");
          assert.strictEqual(
            git("-C", cwd, "rev-parse", "HEAD"),
            git("-C", remote, "rev-parse", "refs/heads/main"),
          );
          const extra = yield* request(token, "POST", path, {
            cwd,
            command: ["git", "push", "--no-verify"],
          });
          assert.strictEqual(extra.status, 400);
          for (const [stderr, reason] of [
            ["Authentication failed", "authentication_failed"],
            ["non-fast-forward", "push_rejected_non_fast_forward"],
            ["[remote rejected]", "push_rejected_by_remote"],
          ]) {
            fake.state.execStream = (_, res) => {
              res.write(frame("stderr", { data: `${stderr}: synthetic-token` }));
              res.end(frame("exit", { exitCode: 1, signal: null, durationMs: 1 }));
            };
            assert.deepStrictEqual(yield* read(), [
              { kind: "exit", exitCode: 1, signal: null, reason },
            ]);
          }
          fake.state.execStream = (_, res) => {
            res.write(
              frame("stdout", {
                data: '{"event":"version","sid":"git"}\n{"event":"child_start","sid":"git/nested","child_id":1,"child_class":"hook","hook_name":"pre-push"}\n',
              }),
            );
            res.end(frame("exit", { exitCode: null, signal: "SIGKILL", durationMs: 1 }));
          };
          assert.deepStrictEqual(yield* read(), [
            { kind: "exit", exitCode: null, signal: "SIGKILL" },
          ]);
          const entered = Promise.withResolvers<void>();
          const beforeFirst = Promise.withResolvers<void>();
          fake.state.execStream = (_, res) => {
            res.once("close", () => beforeFirst.resolve());
            entered.resolve();
          };
          const waiting = yield* Effect.forkChild(push());
          yield* Effect.promise(() => entered.promise);
          yield* Fiber.interrupt(waiting);
          yield* Effect.promise(() => beforeFirst.promise);
          const closed = Promise.withResolvers<void>();
          fake.state.execStream = (_, res) => {
            res.once("close", () => closed.resolve());
            res.write(
              frame("stdout", {
                data: '{"event":"version","sid":"git"}\n{"event":"child_start","sid":"git","child_id":1,"child_class":"hook","hook_name":"pre-push"}\n',
              }),
            );
          };
          const running = yield* push();
          const first = yield* running.stream.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runHead,
          );
          assert.deepStrictEqual(first._tag === "Some" && JSON.parse(first.value), start);
          yield* Effect.promise(() => closed.promise);
        } finally {
          NodeFS.closeSync(release);
          fake.state.execStream = null;
        }
      }),
    );

    it.effect("upgrades by merging this build's template into the agent's directory", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const token = yield* signIn(USER, PROJECT);
        const agent = yield* request(token, "POST", "/paddock/agents", { name: "up" });
        const { version } = (yield* request(token, "POST", "/paddock/template")).body;
        using home = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "padcode-up-"));
        const cwd = NodePath.join(home.path, ".paddock");
        const live = NodePath.join(home.path, "live.git");
        const env = {
          ...process.env,
          HOME: home.path,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "Test",
          GIT_COMMITTER_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@padcode.invalid",
          GIT_COMMITTER_EMAIL: "test@padcode.invalid",
        };
        const git = (...args: string[]) =>
          NodeChildProcess.execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
        const commit = (files: Record<string, string>) => {
          for (const [name, text] of Object.entries(files)) {
            NodeFS.writeFileSync(NodePath.join(cwd, name), text);
          }
          git("add", "-A");
          git("commit", "-qm", "change");
        };
        NodeFS.mkdirSync(cwd);
        git("init", "--quiet", "--bare", live);
        git("init", "--quiet", "-b", "main");
        git("remote", "add", "origin", live);
        commit({ "paddock.yaml": "name: padcode\n", "setup.sh": "exit 1\n" });
        git("checkout", "--quiet", "--detach");
        commit({ "paddock.yaml": "name: padcode\nharness: codex\n", "setup.sh": ": >~/tools\n" });
        git("tag", `template-${version}`);
        git("checkout", "--quiet", "main");
        git("push", "--quiet", "--set-upstream", "origin", "main");

        fake.state.execStream = (input, res) => {
          const done = NodeChildProcess.spawnSync(input.command[0]!, input.command.slice(1), {
            env,
            encoding: "utf8",
          });
          res.write(frame("stdout", { data: done.stdout }));
          res.end(frame("exit", { exitCode: done.status, signal: done.signal, durationMs: 1 }));
        };
        const upgrade = request(token, "POST", `/paddock/agents/${agent.body.id}/upgrade`);
        try {
          commit({ "paddock.yaml": "name: padcode\nharness: pi\n" });
          const own = git("rev-parse", "HEAD");
          const refused = yield* upgrade;
          assert.deepStrictEqual([refused.status, refused.body.error.code], [409, "not_upgraded"]);
          assert.include(refused.body.error.message, "Merge conflict in paddock.yaml");
          assert.deepStrictEqual([git("rev-parse", "HEAD"), git("status", "--short")], [own, ""]);

          git("reset", "--quiet", "--hard", "origin/main");
          commit({ "AGENTS.md": "Written by the agent\n" });
          const written = git("rev-parse", "HEAD");
          const check = NodePath.join(live, "hooks", "pre-receive");
          NodeFS.writeFileSync(check, "#!/bin/sh\necho 'paddock.yaml is not valid'\nexit 1\n", {
            mode: 0o755,
          });
          const rejected = yield* upgrade;
          assert.strictEqual(rejected.status, 409);
          assert.include(rejected.body.error.message, "paddock.yaml is not valid");
          assert.deepStrictEqual(
            [git("rev-parse", "HEAD"), git("status", "--short")],
            [written, ""],
          );

          NodeFS.rmSync(check);
          assert.strictEqual((yield* upgrade).status, 200);
          assert.isTrue(NodeFS.existsSync(NodePath.join(home.path, "tools")));
          assert.strictEqual(
            git("--git-dir", live, "show", "main:paddock.yaml"),
            "name: padcode\nharness: codex",
          );
          assert.strictEqual(git("rev-parse", "HEAD"), git("rev-parse", "origin/main"));
          assert.strictEqual(git("show", "HEAD:AGENTS.md"), "Written by the agent");
        } finally {
          fake.state.execStream = null;
        }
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
          mcpServers: { docs: { kind: "stdio", command: "docs-mcp", args: ["--port", "1"] } },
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

    it.effect("sends a model provider's protocols in their order, and refuses any other", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const app = yield* signIn(USER, PROJECT);
        const path = "/paddock/model-providers";
        const relay = {
          name: "relay",
          protocols: ["openai", "anthropic"],
          baseUrl: "https://llm.example.com",
          apiKey: "sk-relay",
          models: ["gpt-a"],
        };
        fake.providerWrites.length = 0;
        const created = yield* request(app, "POST", path, relay);
        assert.deepStrictEqual([created.status, created.body], [200, relay]);
        const change = { protocols: ["anthropic"] };
        const updated = yield* request(app, "PATCH", `${path}/relay`, change);
        assert.deepStrictEqual([updated.status, updated.body], [200, { name: "relay", ...change }]);
        assert.deepStrictEqual(fake.providerWrites, [relay, change]);

        const { protocols: _, ...rest } = relay;
        for (const refused of [
          yield* request(app, "POST", path, { ...rest, kind: "openai" }),
          yield* request(app, "POST", path, { ...rest, protocols: ["gemini"] }),
          yield* request(app, "PATCH", `${path}/relay`, { protocols: ["gemini"] }),
        ])
          assert.strictEqual(refused.status, 400);
        assert.strictEqual(fake.providerWrites.length, 2);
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

const createServer = (token: string, name: string) =>
  request(token, "POST", "/paddock/agents", { name }).pipe(
    Effect.map(({ body }) => String(body.id)),
  );

const inviteFor = (owner: string, agentId: string) =>
  request(owner, "POST", `/paddock/agents/${agentId}/invite`).pipe(
    Effect.map((response) => {
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers["cache-control"], "no-store");
      assert.match(response.body.url, /^http:\/\/web\.test\/join#inv_[A-Za-z0-9_-]{43}$/);
      return { token: new URL(response.body.url).hash.slice(1) };
    }),
  );

const collab = Effect.gen(function* () {
  const suffix = NodeCrypto.randomBytes(5).toString("hex");
  const a = `alice_${suffix}`;
  const b = `bob_${suffix}`;
  const c = `chris_${suffix}`;
  const project = `prj_${a}`;
  const owner = yield* signIn(a, project);
  const member = yield* signIn(b, `prj_${b}`);
  const other = yield* signIn(c, project);
  const id = yield* createServer(owner, "backend");
  const base = `/paddock/agents/${id}`;
  const invite = yield* inviteFor(owner, id);
  return { a, b, c, project, owner, member, other, id, base, invite };
});

const accept = (user: string, invite: { token: string }) =>
  request(user, "POST", "/paddock/invites/accept", invite);
const preview = (user: string, invite: { token: string }) =>
  request(user, "POST", "/paddock/invites/preview", invite);
const directory = (user: string) => request(user, "GET", "/paddock/agents");
const sdkToken = (user: string, scope: unknown) => request(user, "POST", "/paddock/token", scope);

describe("Server collaboration", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("recovers only the immutable creation event of the bound OAuth grant", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const sql = yield* SqlClient.SqlClient;
        const projectId = `prj_legacy_${run}`;
        const userId = `legacy_${run}`;
        const sameProject = yield* signIn(`peer_${run}`, projectId);
        const owner = yield* signIn(userId, projectId);
        const grant = `grt_${userId}`;
        const legacy = (kind: string, id: string, app = "padcode") => {
          const agentId = fake.addAgent({
            projectId,
            template: null,
            metadata: { app: "padcode", owner: userId },
          });
          fake.creations.set(agentId, {
            agentId,
            actor: { kind, id, name: `padcode for ${userId}` },
            data: { metadata: { app } },
          });
          return agentId;
        };
        const real = legacy("service", grant);
        const wrongTarget = legacy("service", grant);
        fake.creations.get(wrongTarget)!.agentId = real;
        const unproven = [
          legacy("service", "grt_retired"),
          legacy("user", grant),
          legacy("service", grant, "other"),
          wrongTarget,
        ];
        assert.deepStrictEqual((yield* directory(sameProject)).body.data, []);
        assert.strictEqual(
          (yield* request(sameProject, "PATCH", `/paddock/agents/${real}`, { name: "claimed" }))
            .status,
          404,
        );
        fake.failedEvents.add(real);
        assert.strictEqual((yield* directory(owner)).status, 502);
        fake.failedEvents.delete(real);
        const list = yield* directory(owner);
        assert.deepStrictEqual(
          list.body.data.map((agent: { id: string }) => agent.id),
          [real],
        );
        assert.strictEqual(list.body.data[0].role, "owner");
        fake.creations.clear();
        assert.strictEqual((yield* sdkToken(owner, { agentIds: [real] })).status, 200);
        for (const id of unproven)
          assert.strictEqual((yield* sdkToken(owner, { agentIds: [id] })).status, 404);
        const rows =
          yield* sql`SELECT owner_id, agent_id FROM servers WHERE project_id = ${projectId}`;
        assert.deepStrictEqual(rows, [{ owner_id: userId, agent_id: real }]);
      }),
    );

    it.effect(
      "previews without joining, checks the digest again on acceptance and serializes concurrent accepts",
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { b, owner, member, other, id, base, invite } = yield* collab;
          const [stored] = yield* sql<{ invite_hash: Uint8Array; lifetime: number }>`
          SELECT invite_hash, round(extract(epoch FROM invite_expires_at - now()))::int AS lifetime
          FROM servers WHERE agent_id = ${id}
        `;
          assert.deepStrictEqual(Buffer.from(stored!.invite_hash), sha256(invite.token));
          assert.closeTo(stored!.lifetime, 86_400, 30);
          assert.strictEqual((yield* preview("no-session", invite)).status, 401);
          assert.strictEqual((yield* accept("no-session", invite)).status, 401);
          const fake = yield* FakePaddock;
          const metadata = fake.agents.get(id)!.metadata;
          metadata.name = "  ";
          metadata.machineName = "  backup  ";
          assert.strictEqual((yield* preview(member, invite)).body.name, "backup");
          metadata.name = "  backend  ";
          const before = yield* preview(member, invite);
          assert.deepStrictEqual(before.body, {
            agentId: id,
            name: "backend",
            role: null,
            expiresAt: before.body.expiresAt,
          });
          assert.deepStrictEqual((yield* directory(member)).body.data, []);
          assert.strictEqual((yield* sdkToken(member, { agentIds: [id] })).status, 404);
          assert.strictEqual((yield* accept(owner, invite)).body.role, "owner");
          const duplicate = yield* Effect.all([accept(member, invite), accept(member, invite)], {
            concurrency: 2,
          });
          assert.deepStrictEqual(
            duplicate.map((result) => result.body.role),
            ["member", "member"],
          );
          assert.strictEqual((yield* preview(member, invite)).body.role, "member");
          const members = yield* request(owner, "GET", `${base}/members`);
          assert.deepStrictEqual(members.body, {
            members: [{ userId: b, name: `${b}@example.com` }],
            inviteExpiresAt: before.body.expiresAt,
          });
          const events = yield* sql`SELECT event FROM user_events WHERE user_id = ${b}`;
          assert.deepStrictEqual(events, [{ event: { type: "servers.changed" } }]);
          assert.strictEqual((yield* accept(other, invite)).body.role, "member");
          const replacement = yield* inviteFor(owner, id);
          assert.strictEqual((yield* accept(other, invite)).body.error.code, "invite_not_found");
          assert.strictEqual((yield* request(owner, "DELETE", `${base}/invite`)).status, 204);
          assert.strictEqual((yield* preview(other, replacement)).status, 404);
          assert.strictEqual((yield* sdkToken(member, { agentIds: [id] })).status, 200);
          const expired = yield* inviteFor(owner, id);
          yield* sql`UPDATE servers SET invite_expires_at = now() WHERE agent_id = ${id}`;
          assert.strictEqual((yield* accept(other, expired)).status, 404);
          assert.isNull((yield* request(owner, "GET", `${base}/members`)).body.inviteExpiresAt);
        }),
    );

    it.effect("shares only the total and refreshes all participants on joins and removal", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fake = yield* FakePaddock;
        const { b, c, owner, member, other, id, base, invite } = yield* collab;
        yield* accept(member, invite);
        yield* accept(other, invite);
        for (const user of [owner, member, other]) {
          assert.deepStrictEqual((yield* directory(user)).body, {
            data: [
              {
                ...fake.agents.get(id),
                role: user === owner ? "owner" : "member",
                grants: ["sessions:manage", "files:read", "files:write", "terminal", "usage:read"],
                memberCount: 3,
              },
            ],
            unavailableAgentIds: [],
          });
        }

        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        fake.state.holdGet = { agentId: id, entered: entered.resolve, resume: resume.promise };
        const pending = yield* directory(other).pipe(Effect.forkChild);
        yield* Effect.promise(() => entered.promise);
        const removed = yield* request(owner, "DELETE", `${base}/members/${c}`);
        resume.resolve();
        assert.strictEqual(removed.status, 204);
        assert.deepStrictEqual((yield* Fiber.join(pending)).body, {
          data: [],
          unavailableAgentIds: [],
        });
        for (const user of [owner, member]) {
          assert.strictEqual((yield* directory(user)).body.data[0].memberCount, 2);
        }
        assert.strictEqual((yield* request(owner, "DELETE", `${base}/members/${b}`)).status, 204);
        assert.strictEqual((yield* directory(owner)).body.data[0].memberCount, 1);
        const updates = yield* sql`
          SELECT user_id, count(*)::int AS changes FROM user_events
          WHERE user_id IN ${sql.in([b, c])} AND event = '{"type":"servers.changed"}'::jsonb
          GROUP BY user_id ORDER BY user_id
        `;
        assert.deepStrictEqual(updates, [
          { user_id: b, changes: 4 },
          { user_id: c, changes: 2 },
        ]);
      }),
    );

    it.effect(
      "checks every server and session, signs as the caller in the owner's project and stops renewing after removal",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const sql = yield* SqlClient.SqlClient;
          const { a, b, project, owner, member, other, id, base, invite } = yield* collab;
          const privateId = yield* createServer(owner, "frontend");
          const sessionId = fake.addSession(id, "Old discussion");
          const privateSession = fake.addSession(privateId);
          assert.deepStrictEqual((yield* directory(other)).body.data, []);
          assert.strictEqual((yield* sdkToken(other, { sessionId })).status, 404);
          assert.strictEqual((yield* sdkToken(member, { sessionId })).status, 404);
          yield* accept(member, invite);
          const own = yield* createServer(member, "tools");
          const signedInAgain = yield* signIn(b, `prj_${b}`);
          const listed = yield* directory(signedInAgain);
          assert.deepStrictEqual(
            listed.body.data.map((agent: { id: string; role: string; memberCount: number }) => [
              agent.id,
              agent.role,
              agent.memberCount,
            ]),
            [
              [own, "owner", 1],
              [id, "member", 2],
            ],
          );
          assert.isFalse(JSON.stringify(listed.body).includes("pdk_sk_"));
          const minted = yield* sdkToken(member, { agentIds: [id] });
          assert.strictEqual(minted.status, 200);
          assert.strictEqual(fake.keys.at(-1), keyFor(a));
          assert.strictEqual(minted.body.projectId, project);
          assert.deepStrictEqual(minted.body.agents, [id]);
          assert.deepStrictEqual(minted.body.author, {
            kind: "user",
            id: b,
            name: `${b}@example.com`,
          });
          assert.deepStrictEqual(minted.body.grants, [
            "sessions:manage",
            "files:read",
            "files:write",
            "terminal",
            "usage:read",
          ]);
          assert.strictEqual(fake.tokens.at(-1)?.ttlSeconds, 60);
          const narrow = yield* sdkToken(member, { sessionId });
          assert.strictEqual(narrow.body.session, sessionId);
          assert.strictEqual(fake.keys.at(-1), keyFor(a));
          assert.deepStrictEqual(fake.tokens.at(-1), {
            session: sessionId,
            grants: ["sessions:manage"],
            ttlSeconds: 60,
            author: { id: b, name: `${b}@example.com` },
          });
          yield* sql`INSERT INTO stream_cursors(user_id, session_id, agent_id, seq) VALUES (${a}, ${sessionId}, ${id}, 1), (${a}, ${privateSession}, ${id}, 1)`;
          const renewed = yield* sdkToken(signedInAgain, { sessionId });
          assert.deepStrictEqual(renewed.body.author, minted.body.author);
          assert.deepStrictEqual(renewed.body.agents, [id]);
          const count = fake.tokens.length;
          for (const scope of [
            { agentIds: [own, id] },
            { agentIds: [id, privateId] },
            { sessionId: privateSession },
          ]) {
            assert.strictEqual((yield* sdkToken(member, scope)).status, 404);
          }
          for (const scope of [
            { agentIds: [id], ownerId: a },
            { agentIds: [id], sessionId },
            { sessionId, author: { id: a } },
          ]) {
            assert.strictEqual((yield* sdkToken(member, scope)).status, 400);
          }
          assert.strictEqual(fake.tokens.length, count);
          assert.strictEqual(
            (yield* request(member, "POST", `${base}/exec`, { command: ["pwd"] })).body.stdout,
            "pwd",
          );
          assert.strictEqual(fake.keys.at(-1), keyFor(a));
          assert.strictEqual(
            (yield* request(member, "POST", `/paddock/sessions/${sessionId}/title`)).body.title,
            "Old discussion",
          );
          const file = yield* request(member, "POST", `${base}/files/url`, { path: "/report.txt" });
          const signed = new URL(file.body.url).pathname;
          assert.strictEqual((yield* request("", "GET", signed)).body, "report");
          assert.strictEqual(fake.keys.at(-1), keyFor(a));
          const folders = `${base}/projects`;
          const added = yield* request(member, "PATCH", folders, { add: ["/folder"] });
          assert.deepStrictEqual(added.body.metadata, {
            app: "padcode",
            name: "backend",
            projects: '["/folder"]',
          });
          assert.strictEqual(fake.keys.at(-1), keyFor(a));
          assert.strictEqual(
            (yield* request(member, "PATCH", folders, { remove: ["/folder"] })).body.metadata
              .projects,
            "[]",
          );
          assert.strictEqual(
            (yield* request(member, "PATCH", folders, { add: ["/folder"], name: "changed" }))
              .status,
            400,
          );
          assert.strictEqual(
            (yield* request(other, "PATCH", folders, { add: ["/folder"] })).status,
            404,
          );
          for (const user of [member, other]) {
            for (const [method, path, body] of [
              ["GET", `${base}/members`],
              ["DELETE", `${base}/members/${b}`],
              ["POST", `${base}/invite`],
              ["DELETE", `${base}/invite`],
              ["PATCH", base, { name: "changed" }],
              ["POST", `${base}/upgrade`],
              ["DELETE", base],
              ["GET", `${base}/config`],
              ["PATCH", `${base}/config`, { env: { A: "1" } }],
              ["PUT", `${base}/config/mcp-servers/docs`, { kind: "http", url: "https://x.test" }],
              ["DELETE", `${base}/config/mcp-servers/docs`],
              ["GET", `${base}/secrets`],
              ["PUT", `${base}/secrets/A`, { value: "1" }],
              ["DELETE", `${base}/secrets/A`],
              ["POST", "/shares", { sessionId, allowSend: true }],
            ] as const) {
              assert.strictEqual(
                (yield* request(user, method, path, body)).status,
                404,
                `${method} ${path}`,
              );
            }
          }
          assert.strictEqual((yield* request(owner, "DELETE", `${base}/members/${b}`)).status, 204);
          assert.strictEqual((yield* accept(member, invite)).status, 404);
          assert.strictEqual((yield* sdkToken(member, { sessionId })).status, 404);
          assert.strictEqual((yield* sdkToken(member, { agentIds: [id] })).status, 404);
          assert.strictEqual(
            (yield* request(member, "POST", `${base}/exec`, { command: ["pwd"] })).status,
            404,
          );
          assert.strictEqual(
            (yield* request(member, "POST", `${base}/files/url`, { path: "/report.txt" })).status,
            404,
          );
          assert.strictEqual((yield* request("", "GET", signed)).status, 404);
          assert.strictEqual(
            (yield* sdkToken(member, { agentIds: [own] })).body.projectId,
            `prj_${b}`,
          );
          assert.strictEqual((yield* sdkToken(owner, { sessionId })).status, 200);
        }),
    );

    it.effect(
      "lists and uses only the caller's own project's sandbox providers, every page, with picker fields and occupancy only",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const { b, project, owner, member, id: joinedServer, invite } = yield* collab;
          yield* accept(member, invite);
          const home = `prj_${b}`;
          const owned = [
            providerInstance("builtin", "deployment", true),
            { ...providerInstance("lab", "deployment"), kind: "ssh" },
            { ...providerInstance("sbp_next", "project"), kind: "firecracker" },
            providerInstance("sbp_free", "project"),
            providerInstance("sbp_named", "project"),
            providerInstance("sbp_moved", "project"),
            providerInstance("sbp_lost", "project"),
            {
              ...providerInstance("sbp_left", "project"),
              orphans: [{ agentId: "agt_gone", lastError: "dial tcp 10.0.0.7:22: refused" }],
            },
          ];
          const taken = ["sbp_named", "sbp_moved", "sbp_lost", "sbp_left"];
          fake.sandboxProviders.set(project, owned);
          const agentOn = (
            metadata: Record<string, unknown>,
            sandboxProvider: string,
            sandbox = sandboxOn(sandboxProvider),
          ) =>
            fake.addAgent({
              projectId: project,
              template: null,
              metadata,
              sandboxProvider,
              sandbox,
            });
          agentOn({}, "lab");
          agentOn({}, "sbp_next");
          agentOn({ app: "other" }, "sbp_named");
          agentOn({ app: "padcode", name: "unclaimed" }, "builtin", sandboxOn("sbp_moved"));
          agentOn({}, "builtin", sandboxOn("sbp_lost", "lost"));

          fake.reads.length = 0;
          const listed = yield* request(owner, "GET", "/paddock/sandbox-providers");
          assert.strictEqual(listed.status, 200);
          assert.strictEqual(listed.headers["cache-control"], "no-store");
          assert.deepStrictEqual(listed.body, {
            data: owned.map(({ id, name, kind, scope, default: isDefault }) => ({
              id,
              name,
              kind,
              scope,
              default: isDefault,
              inUse: taken.includes(id),
            })),
          });
          const pages = (path: string, count: number) =>
            Array.from({ length: count }, () => `/v1/projects/${project}/${path}`);
          assert.deepStrictEqual(fake.reads, [
            ...pages("sandbox-providers", 4),
            ...pages("agents", 3),
          ]);

          const occupancy = (body: { data: Array<{ id: string; inUse: boolean }> }) =>
            body.data.map(({ id, inUse }) => [id, inUse]);
          fake.sandboxProviders.set(home, [
            providerInstance("builtin", "deployment", true),
            { ...providerInstance("sbp_cloud", "project"), kind: "e2b" },
          ]);
          fake.reads.length = 0;
          const reusable = yield* request(member, "GET", "/paddock/sandbox-providers");
          assert.deepStrictEqual(occupancy(reusable.body), [
            ["builtin", false],
            ["sbp_cloud", false],
          ]);
          assert.deepStrictEqual(fake.reads, [`/v1/projects/${home}/sandbox-providers`]);

          fake.sandboxProviders.set(home, [
            providerInstance("builtin", "deployment", true),
            providerInstance("sbp_home", "project"),
          ]);
          fake.agents.get(joinedServer)!.sandbox = sandboxOn("sbp_home", "awake");
          const joined = yield* request(member, "GET", "/paddock/sandbox-providers");
          assert.deepStrictEqual(occupancy(joined.body), [
            ["builtin", false],
            ["sbp_home", false],
          ]);
          assert.isTrue(fake.reads.every((path) => path.startsWith(`/v1/projects/${home}/`)));
          assert.strictEqual(fake.keys.at(-1), keyFor(b));

          fake.writes.length = 0;
          const borrowed = yield* request(member, "POST", "/paddock/agents", {
            name: "borrowed",
            sandboxProvider: "sbp_named",
          });
          assert.deepStrictEqual(
            [borrowed.status, borrowed.body.error.code],
            [400, "sandbox_provider_unavailable"],
          );
          assert.strictEqual(fake.keys.at(-1), keyFor(b));
          const created = yield* request(member, "POST", "/paddock/agents", {
            name: "home",
            sandboxProvider: "sbp_home",
          });
          assert.deepStrictEqual(
            [created.body.projectId, created.body.sandboxProvider],
            [home, "sbp_home"],
          );
          assert.isFalse(fake.writes.some((write) => write.includes(`/projects/${project}/`)));
          const after = yield* request(member, "GET", "/paddock/sandbox-providers");
          assert.deepStrictEqual(occupancy(after.body), [
            ["builtin", false],
            ["sbp_home", true],
          ]);

          fake.state.refuseAgentList = true;
          const unreadable = yield* request(member, "GET", "/paddock/sandbox-providers");
          fake.state.refuseAgentList = false;
          assert.deepStrictEqual(
            [unreadable.status, unreadable.body],
            [403, { error: { code: "no_role", message: "refused" } }],
          );
        }),
    );

    it.effect(
      "does not let a revoked link finish an in-flight acceptance or restore a deleted server",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const { id, owner, member, other, base, invite } = yield* collab;
          const entered = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          fake.state.holdGet = { agentId: id, entered: entered.resolve, resume: resume.promise };
          const accepting = yield* accept(member, invite).pipe(Effect.forkChild);
          yield* Effect.promise(() => entered.promise);
          yield* request(owner, "DELETE", `${base}/invite`);
          resume.resolve();
          assert.strictEqual((yield* Fiber.join(accepting)).status, 404);
          assert.deepStrictEqual((yield* directory(member)).body.data, []);
          const active = yield* inviteFor(owner, id);
          yield* accept(member, active);
          assert.strictEqual((yield* request(owner, "DELETE", base)).status, 204);
          assert.strictEqual((yield* accept(other, active)).status, 404);
          for (const user of [owner, member]) {
            assert.deepStrictEqual((yield* directory(user)).body, {
              data: [],
              unavailableAgentIds: [],
            });
            assert.strictEqual((yield* sdkToken(user, { agentIds: [id] })).status, 404);
          }
        }),
    );

    it.effect(
      "isolates owner credential loss without borrowing the member's same-project grant",
      () =>
        Effect.gen(function* () {
          const fake = yield* FakePaddock;
          const { a, owner, member, other, id, base, invite } = yield* collab;
          const own = yield* createServer(other, "personal");
          const sessionId = fake.addSession(id);
          yield* accept(other, invite);
          assert.strictEqual((yield* sdkToken(other, { sessionId })).status, 200);
          assert.strictEqual(fake.keys.at(-1), keyFor(a));
          assert.strictEqual((yield* request(other, "DELETE", base)).status, 404);
          fake.refused.add(keyFor(a));
          const partial = yield* directory(other);
          assert.deepStrictEqual(partial.body.unavailableAgentIds, [id]);
          assert.deepStrictEqual(
            partial.body.data.map((agent: { id: string }) => agent.id),
            [own],
          );
          assert.deepStrictEqual((yield* directory(member)).body.unavailableAgentIds, []);
          for (const response of [
            yield* sdkToken(other, { agentIds: [id] }),
            yield* sdkToken(other, { sessionId }),
            yield* preview(member, invite),
            yield* accept(member, invite),
          ]) {
            assert.strictEqual(response.status, 503);
            assert.strictEqual(response.body.error.code, "server_unavailable");
          }
          assert.strictEqual((yield* sdkToken(other, { agentIds: [own] })).status, 200);
          fake.refused.delete(keyFor(a));
          assert.strictEqual((yield* sdkToken(other, { agentIds: [id] })).status, 200);
          fake.agents.delete(id);
          assert.deepStrictEqual((yield* directory(other)).body.unavailableAgentIds, []);
          assert.strictEqual((yield* sdkToken(other, { agentIds: [id] })).status, 404);
          assert.strictEqual((yield* preview(member, invite)).status, 404);
          assert.strictEqual((yield* sdkToken(owner, { sessionId })).status, 404);
        }),
    );
  });
});

describe("template bundle", () => {
  it("packs paddock.yaml and an executable setup script that installs pinned gh and rg", () => {
    const files = untar(templateBundle());
    assert.deepStrictEqual([...files.keys()], ["paddock.yaml", "setup.sh"]);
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
    Effect.succeed(() =>
      Effect.succeed({
        baseUrl: localPaddock ?? "",
        projectId: localProject,
        credential: async () => localKey,
      }),
    ),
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
