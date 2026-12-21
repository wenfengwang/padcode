// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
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
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiConfig from "../src/config.ts";
import {
  githubPullRequestKey,
  linkedPullRequests,
  parsePullRequestUrl,
  type PullRequestStatus,
  pullRequestMetadataKey,
} from "../src/contract/github.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import * as Accounts from "../src/github/accounts.ts";
import * as GitHubApi from "../src/github/api.ts";
import * as Cadence from "../src/github/cadence.ts";
import * as Tracker from "../src/github/tracker.ts";
import * as Server from "../src/server.ts";
import * as Store from "../src/store.ts";
import { seedServer } from "./fakes.ts";

const prKey = (url: string) => pullRequestMetadataKey(githubPullRequestKey(url) ?? url);

const prLink = (url: string) => ({
  [prKey(url)]: { url, source: "manual", linkedAt: "2026-12-10T00:00:00.000Z" },
});

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PROJECT = `prj_s8_${run}`;
const CLIENT_ID = "gh-client";
const CLIENT_SECRET = "gh-secret";
const WEB_URL = "http://web.test";
const RECENT = "2999-01-01T00:00:00Z";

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

const listen = (handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void) =>
  Effect.acquireRelease(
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

interface FakePr {
  state: "OPEN" | "CLOSED" | "MERGED";
  rollup: string | null;
  reviewDecision: string | null;
  mergeable: string;
  updatedAt: string;
}

const makeFakeGitHub = Effect.gen(function* () {
  const codes = new Map<string, { login: string; challenge: string; redirectUri: string }>();
  const pulls = new Map<string, FakePr>();
  const refused = new Set<string>();
  const revoked: Array<string> = [];
  const reads: Array<string> = [];
  const url = yield* listen(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = req.method === "GET" ? "" : await readBody(req);
    if (url.pathname === "/login/oauth/access_token" && req.method === "POST") {
      const form = new URLSearchParams(body);
      const grant = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const challenge = NodeCrypto.createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (
        form.get("client_id") !== CLIENT_ID ||
        form.get("client_secret") !== CLIENT_SECRET ||
        !grant ||
        grant.challenge !== challenge ||
        grant.redirectUri !== form.get("redirect_uri")
      ) {
        return send(res, 200, { error: "bad_verification_code" });
      }
      return send(res, 200, {
        access_token: `gho_${grant.login}`,
        scope: "repo,read:org,workflow",
        token_type: "bearer",
      });
    }
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (url.pathname === "/user" && token?.startsWith("gho_")) {
      return send(res, 200, { id: 4242, login: token.slice(4) });
    }
    if (url.pathname === "/graphql" && req.method === "POST") {
      if (token === undefined || refused.has(token)) return send(res, 401, {});
      const { variables } = JSON.parse(body) as {
        variables: { owner: string; name: string; number: number };
      };
      const key = `${variables.owner}/${variables.name}#${variables.number}`;
      reads.push(key);
      const pr = pulls.get(key);
      if (pr === undefined) {
        const type = variables.number === 403 ? "FORBIDDEN" : "NOT_FOUND";
        return send(res, 200, { data: { repository: null }, errors: [{ type }] });
      }
      return send(res, 200, {
        data: {
          repository: {
            pullRequest: {
              url: `https://github.com/${variables.owner}/${variables.name}/pull/${variables.number}`,
              number: variables.number,
              title: "Add feature",
              state: pr.state,
              isDraft: false,
              mergeable: pr.mergeable,
              reviewDecision: pr.reviewDecision,
              headRefName: "feature",
              baseRefName: "main",
              updatedAt: pr.updatedAt,
              closedAt: null,
              repository: { nameWithOwner: `${variables.owner}/${variables.name}` },
              commits: {
                nodes: [
                  {
                    commit: { statusCheckRollup: pr.rollup === null ? null : { state: pr.rollup } },
                  },
                ],
              },
            },
          },
        },
      });
    }
    const revocation = /^\/applications\/([^/]+)\/(token|grant)$/.exec(url.pathname);
    if (revocation?.[1] === CLIENT_ID && req.method === "DELETE") {
      revoked.push(
        `${revocation[2]}:${(JSON.parse(body) as { access_token: string }).access_token}`,
      );
      return send(res, 204);
    }
    send(res, 404, { message: "Not Found" });
  });
  return {
    url,
    pulls,
    refused,
    revoked,
    reads,
    approve(authorizeUrl: string, login: string): URL {
      const authorize = new URL(authorizeUrl);
      if (authorize.searchParams.get("client_id") !== CLIENT_ID) throw new Error("wrong client");
      if (authorize.searchParams.get("code_challenge_method") !== "S256")
        throw new Error("no PKCE");
      const code = NodeCrypto.randomBytes(8).toString("hex");
      const redirectUri = authorize.searchParams.get("redirect_uri") ?? "";
      codes.set(code, {
        login,
        challenge: authorize.searchParams.get("code_challenge") ?? "",
        redirectUri,
      });
      const callback = new URL(redirectUri);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
      return callback;
    },
  };
});

interface FakeSession {
  id: string;
  agentId: string;
  metadata: Record<string, unknown>;
}

const makeFakePaddock = Effect.gen(function* () {
  const agents = new Map<
    string,
    { id: string; projectId: string; metadata: Record<string, unknown> }
  >();
  const sessions: Array<FakeSession> = [];
  const secrets = new Map<string, Record<string, unknown>>();
  const created: Array<Record<string, unknown>> = [];
  const failing = new Set<string>();
  const url = yield* listen(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const [root, id, sub, name] = url.pathname.split("/").filter(Boolean).slice(1);
    const method = req.method ?? "GET";
    const body = method === "GET" || method === "DELETE" ? "" : await readBody(req);
    if (root === "projects" && id === PROJECT) {
      if (sub === "templates") {
        return send(res, 200, {
          version: { name: "padcode", version: 1, harness: "claude-code" },
          created: false,
        });
      }
      if (sub === "agents" && method === "POST") {
        const input = JSON.parse(body) as Record<string, unknown>;
        created.push(input);
        const agent = {
          id: `agt_${NodeCrypto.randomBytes(6).toString("hex")}`,
          projectId: PROJECT,
          template: { name: "padcode", version: 1 },
          metadata: input.metadata as Record<string, unknown>,
        };
        agents.set(agent.id, agent);
        return send(res, 200, agent);
      }
      if (sub === "sessions" && method === "GET") {
        const asked = url.searchParams.getAll("agent");
        if (asked.some((agentId) => failing.has(agentId))) {
          return send(res, 500, { error: { code: "internal", message: "down" } });
        }
        const data = sessions
          .filter((session) => asked.includes(session.agentId))
          .map((session) => ({
            ...session,
            externalId: null,
            harness: "claude-code",
            cwd: null,
            config: {},
            createdAt: "2030-01-01T00:00:00Z",
            deleted: false,
            summary: {},
          }));
        return send(res, 200, { data, nextCursor: null, watchCursor: "c" });
      }
      if (sub === "agents" && method === "GET") {
        return send(res, 200, {
          data: [...agents.values()],
          nextCursor: null,
        });
      }
    }
    if (root === "sessions" && method === "GET") {
      const session = sessions.find((item) => item.id === id);
      if (session) return send(res, 200, { ...session, deleted: false });
    }
    if (root === "agents" && id !== undefined && agents.has(id)) {
      if (failing.has(id)) return send(res, 500, { error: { code: "internal", message: "down" } });
      if (!sub && method === "GET") return send(res, 200, agents.get(id));
      if (sub === "secrets" && name !== undefined && method === "PUT") {
        secrets.set(`${id}/${name}`, JSON.parse(body) as Record<string, unknown>);
        return send(res, 200, { name, setAt: "2030-01-01T00:00:00Z", declared: false, hosts: [] });
      }
      if (sub === "secrets" && name !== undefined && method === "DELETE") {
        if (!secrets.delete(`${id}/${name}`)) {
          return send(res, 404, { error: { code: "not_found", message: "no secret" } });
        }
        return send(res, 204);
      }
    }
    send(res, 404, { error: { code: "not_found", message: `no route ${method} ${url.pathname}` } });
  });
  const addAgent = (app = "padcode") => {
    const id = `agt_${NodeCrypto.randomBytes(6).toString("hex")}`;
    agents.set(id, { id, projectId: PROJECT, metadata: { app } });
    return id;
  };
  const addSession = (agentId: string, metadata: Record<string, unknown>) => {
    const id = `ses_${NodeCrypto.randomBytes(6).toString("hex")}`;
    sessions.push({ id, agentId, metadata });
    return id;
  };
  return {
    url,
    agents,
    sessions,
    secrets,
    created,
    failing,
    addAgent,
    addSession,
  };
});

class Fakes extends Context.Service<
  Fakes,
  {
    readonly github: Effect.Success<typeof makeFakeGitHub>;
    readonly paddock: Effect.Success<typeof makeFakePaddock>;
  }
>()("@t3tools/padcode-api/test/github.test/Fakes") {}

const layerFakes = Layer.effect(Fakes)(
  Effect.all({ github: makeFakeGitHub, paddock: makeFakePaddock }),
);

const baseConfig = {
  DATABASE_URL: databaseUrl,
  PADCODE_SECRETS_DIR: "/nonexistent",
  PADCODE_PUBLIC_URL: "http://api.test",
  PADCODE_WEB_URL: WEB_URL,
  PADCODE_DEV_LOGIN: "1",
  PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100",
  PADCODE_DEV_PADDOCK_PROJECT: "prj_dev_test",
  PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev_static",
  PADCODE_VOICE_KEY_SECRET: "00".repeat(32),
};

const layerConfig = Layer.unwrap(
  Effect.gen(function* () {
    const { github } = yield* Fakes;
    return ApiConfig.layer.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ...baseConfig,
            GITHUB_OAUTH_CLIENT_ID: CLIENT_ID,
            GITHUB_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
            PADCODE_GITHUB_TOKEN_SECRET: "11".repeat(32),
            GITHUB_URL: github.url,
            GITHUB_API_URL: github.url,
          }),
        ),
      ),
    );
  }),
);

const layerCredentials = Layer.effect(Credentials.PaddockCredentials)(
  Effect.gen(function* () {
    const { paddock } = yield* Fakes;
    return Credentials.PaddockCredentials.of({
      forUser: () =>
        Effect.succeed({
          baseUrl: paddock.url,
          projectId: PROJECT,
          credential: async () => "pdk_sk_user",
        }),
    });
  }),
);

const layerApp = HttpRouter.serve(Server.layerRoutes).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(GitHubApi.layer),
  Layer.provideMerge(layerCredentials),
  Layer.provideMerge(Db.layer),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(layerFakes),
  Layer.provide(NodeServices.layer),
);

const layerDisabled = HttpRouter.serve(Server.layerRoutes).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provide(Credentials.layer),
  Layer.provideMerge(Db.layer),
  Layer.provide(ApiConfig.layer),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(baseConfig))),
  Layer.provide(NodeServices.layer),
);

let users = 0;
const signUp = Effect.gen(function* () {
  const userId = `user_s8_${run}_${++users}`;
  yield* Store.bindUser({ userId, email: null, projectId: PROJECT });
  const web = yield* Store.createSession({ userId, kind: "web" });
  const app = yield* Store.createSession({ userId, kind: "app" });
  return {
    userId,
    cookie: { cookie: `padcode_session=${web}` },
    bearer: { authorization: `Bearer ${app}` },
  };
});

const execute = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClient.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

const call = (
  method: "GET" | "POST" | "DELETE",
  path: string,
  headers: Record<string, string>,
  body?: unknown,
) =>
  Effect.gen(function* () {
    const base = HttpClientRequest.make(method)(path).pipe(HttpClientRequest.setHeaders(headers));
    const response = yield* execute(
      body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(base, body),
    );
    const text = yield* response.text;
    const json: any = response.headers["content-type"]?.includes("json") ? JSON.parse(text) : text;
    return { status: response.status, location: response.headers.location, body: json };
  });

const pathOf = (url: URL) => `${url.pathname}${url.search}`;

const connectWeb = (user: Effect.Success<typeof signUp>, login: string) =>
  Effect.gen(function* () {
    const { github } = yield* Fakes;
    const started = yield* call(
      "GET",
      "/github/connect/start?return_to=/settings/source-control",
      user.cookie,
    );
    assert.strictEqual(started.status, 302);
    const callback = github.approve(started.location ?? "", login);
    return yield* call("GET", pathOf(callback), user.cookie);
  });

const eventsOf = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly event: { type: string } & Record<string, any> }>`
      SELECT event FROM user_events WHERE user_id = ${userId} ORDER BY seq
    `;
    return rows.map((row) => row.event);
  });

const dueNow = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE github_accounts SET sweep_at = now() - interval '1 second', links_at = NULL
      WHERE user_id = ${userId}
    `;
  });

const sweep = Effect.gen(function* () {
  const api = yield* GitHubApi.GitHubApi;
  yield* Tracker.sweep(Option.getOrThrow(api.config));
});

describe("GitHub", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("connects on the web and gives every Padcode agent the token", () =>
      Effect.gen(function* () {
        const { paddock, github } = yield* Fakes;
        const user = yield* signUp;
        const first = yield* seedServer(user.userId, paddock.addAgent());
        const second = yield* seedServer(user.userId, paddock.addAgent());
        const foreign = paddock.addAgent("other");
        const teammate = yield* signUp;
        const joined = yield* seedServer(teammate.userId, paddock.addAgent());
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${joined}, ${user.userId})`;

        const before = yield* call("GET", "/github", user.bearer);
        assert.deepStrictEqual(before.body, {
          enabled: true,
          connected: false,
          login: null,
          needsReconnect: false,
        });

        const started = yield* call(
          "GET",
          "/github/connect/start?return_to=/settings/source-control",
          user.cookie,
        );
        assert.strictEqual(started.status, 302);
        const authorize = new URL(started.location ?? "");
        assert.strictEqual(authorize.origin, github.url);
        assert.strictEqual(authorize.pathname, "/login/oauth/authorize");
        assert.strictEqual(authorize.searchParams.get("scope"), "repo read:org workflow");
        assert.strictEqual(
          authorize.searchParams.get("redirect_uri"),
          "http://api.test/github/connect/callback",
        );

        const done = yield* call(
          "GET",
          pathOf(github.approve(started.location ?? "", "octo")),
          user.cookie,
        );
        assert.strictEqual(done.status, 302);
        assert.strictEqual(done.location, `${WEB_URL}/settings/source-control?github=connected`);

        const after = yield* call("GET", "/github", user.cookie);
        assert.deepStrictEqual(after.body, {
          enabled: true,
          connected: true,
          login: "octo",
          needsReconnect: false,
        });
        const expected = {
          value: "gho_octo",
          hosts: [
            { host: "github.com", auth: "basic", username: "x-access-token" },
            { host: "api.github.com" },
          ],
        };
        assert.deepStrictEqual(paddock.secrets.get(`${first}/GITHUB_TOKEN`), expected);
        assert.deepStrictEqual(paddock.secrets.get(`${second}/GITHUB_TOKEN`), expected);
        assert.isFalse(paddock.secrets.has(`${foreign}/GITHUB_TOKEN`));
        assert.isFalse(paddock.secrets.has(`${joined}/GITHUB_TOKEN`));

        const [stored] = yield* sql<{ readonly token_ciphertext: Uint8Array }>`
          SELECT token_ciphertext FROM github_accounts WHERE user_id = ${user.userId}
        `;
        assert.notInclude(
          Buffer.from(stored?.token_ciphertext ?? []).toString("latin1"),
          "gho_octo",
        );

        const events = yield* eventsOf(user.userId);
        assert.deepStrictEqual(events.at(-1), { type: "github.changed", github: after.body });

        const agent = yield* call("POST", "/paddock/agents", user.bearer, { name: "with token" });
        assert.strictEqual(agent.status, 200);
        assert.deepStrictEqual(
          (paddock.created.at(-1) as { secrets: Record<string, unknown> }).secrets.GITHUB_TOKEN,
          expected,
        );
        const placed = yield* call("POST", "/paddock/agents", user.bearer, {
          name: "with token",
          sandboxProvider: "sbp_lab",
        });
        assert.strictEqual(placed.status, 200);
        assert.deepStrictEqual(paddock.created.at(-1), {
          ...paddock.created.at(-2),
          sandboxProvider: "sbp_lab",
        });
      }),
    );

    it.effect("refuses a callback in another user's browser and bad return paths", () =>
      Effect.gen(function* () {
        const { github } = yield* Fakes;
        const owner = yield* signUp;
        const victim = yield* signUp;
        const started = yield* call("GET", "/github/connect/start", owner.cookie);
        const callback = github.approve(started.location ?? "", "mallory");
        const refused = yield* call("GET", pathOf(callback), victim.cookie);
        assert.strictEqual(refused.status, 403);
        const replay = yield* call("GET", pathOf(callback), owner.cookie);
        assert.strictEqual(replay.status, 400);
        assert.isFalse((yield* call("GET", "/github", owner.bearer)).body.connected);
        assert.isFalse((yield* call("GET", "/github", victim.bearer)).body.connected);

        for (const returnTo of ["//evil.test/x", "https://evil.test", "/a\\b"]) {
          const bad = yield* call(
            "GET",
            `/github/connect/start?return_to=${encodeURIComponent(returnTo)}`,
            owner.cookie,
          );
          assert.strictEqual(bad.status, 400);
        }
        const anonymous = yield* call("GET", "/github/connect/start", {});
        assert.strictEqual(anonymous.status, 401);

        const cancelled = yield* call("GET", "/github/connect/start", owner.cookie);
        const state = new URL(cancelled.location ?? "").searchParams.get("state") ?? "";
        const back = yield* call(
          "GET",
          `/github/connect/callback?error=access_denied&state=${state}`,
          owner.cookie,
        );
        assert.strictEqual(back.location, `${WEB_URL}/?github=cancelled`);
      }),
    );

    it.effect("connects from an app with a PKCE-bound one-time code", () =>
      Effect.gen(function* () {
        const { github } = yield* Fakes;
        const user = yield* signUp;
        const other = yield* signUp;
        const verifier = NodeCrypto.randomBytes(32).toString("base64url");
        const appChallenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");

        const flow = Effect.gen(function* () {
          const started = yield* call("POST", "/github/connect/app", user.bearer, { appChallenge });
          assert.strictEqual(started.status, 200);
          const landed = yield* call(
            "GET",
            pathOf(github.approve(started.body.url, "appuser")),
            {},
          );
          assert.strictEqual(landed.status, 302);
          const location = new URL(landed.location ?? "");
          assert.strictEqual(location.pathname, "/github/connect/app-callback");
          return location.searchParams.get("code") ?? "";
        });

        const stolen = yield* flow;
        const wrongUser = yield* call("POST", "/github/connect/finish", other.bearer, {
          code: stolen,
          codeVerifier: verifier,
        });
        assert.strictEqual(wrongUser.status, 400);

        const code = yield* flow;
        const wrongVerifier = yield* call("POST", "/github/connect/finish", user.bearer, {
          code,
          codeVerifier: "x".repeat(43),
        });
        assert.strictEqual(wrongVerifier.status, 400);

        const finished = yield* call("POST", "/github/connect/finish", user.bearer, {
          code: yield* flow,
          codeVerifier: verifier,
        });
        assert.strictEqual(finished.status, 200);
        assert.deepStrictEqual(finished.body, {
          enabled: true,
          connected: true,
          login: "appuser",
          needsReconnect: false,
        });
        assert.isFalse((yield* call("GET", "/github", other.bearer)).body.connected);

        const cancelled = yield* call("POST", "/github/connect/app", user.bearer, { appChallenge });
        const state = new URL(cancelled.body.url).searchParams.get("state") ?? "";
        const back = yield* call(
          "GET",
          `/github/connect/callback?error=access_denied&state=${state}`,
          {},
        );
        assert.strictEqual(
          back.location,
          "http://api.test/github/connect/app-callback?error=cancelled",
        );
      }),
    );

    it.effect(
      "tracks each pull request a thread links and pushes its status under the linked URL",
      () =>
        Effect.gen(function* () {
          const { paddock, github } = yield* Fakes;
          const user = yield* signUp;
          const agentId = yield* seedServer(user.userId, paddock.addAgent());
          const owner = `acme${run}`;
          const first = `https://github.com/${owner}/app/pull/7/files`;
          const second = `https://github.com/${owner}/app/pull/9`;
          const linked = paddock.addSession(agentId, { ...prLink(first), ...prLink(second) });
          paddock.addSession(agentId, {});
          paddock.addSession(agentId, prLink("https://gitlab.com/acme/app/-/merge_requests/7"));
          paddock.addSession(agentId, {
            [prKey(`https://github.com/${owner}/app/pull/8`)]: {
              url: `https://github.com/${owner}/app/pull/8`,
            },
          });
          const gone = paddock.addSession(
            agentId,
            prLink(`https://github.com/${owner}/app/pull/404`),
          );
          const forbidden = paddock.addSession(
            agentId,
            prLink(`https://github.com/${owner}/app/pull/403`),
          );
          github.pulls.set(`${owner}/app#7`, {
            state: "OPEN",
            rollup: "PENDING",
            reviewDecision: "REVIEW_REQUIRED",
            mergeable: "MERGEABLE",
            updatedAt: RECENT,
          });
          github.pulls.set(`${owner}/app#9`, {
            state: "OPEN",
            rollup: "SUCCESS",
            reviewDecision: "APPROVED",
            mergeable: "MERGEABLE",
            updatedAt: RECENT,
          });
          yield* connectWeb(user, `tracker${run}`);

          yield* dueNow(user.userId);
          yield* sweep;
          const statuses = yield* call("GET", "/github/pr-status", user.bearer);
          assert.strictEqual(statuses.status, 200);
          const listed = statuses.body.data as ReadonlyArray<PullRequestStatus>;
          assert.deepStrictEqual(listed.map((entry) => [entry.sessionId, entry.number]).sort(), [
            [linked, 7],
            [linked, 9],
          ]);
          const status = listed.find((entry) => entry.number === 7);
          assert.deepInclude(status, {
            sessionId: linked,
            agentId,
            url: `https://github.com/${owner}/app/pull/7/files`,
            repository: `${owner}/app`,
            number: 7,
            state: "open",
            checks: "pending",
            review: "review_required",
            mergeable: "mergeable",
            headBranch: "feature",
            baseBranch: "main",
          });
          const sql = yield* SqlClient.SqlClient;
          const other = yield* signUp;
          yield* connectWeb(other, `other${run}`);
          yield* sql`
            INSERT INTO github_pull_requests (user_id, session_id, pr_key, agent_id, url, status)
            SELECT ${other.userId}, session_id, pr_key, agent_id, url, status FROM github_pull_requests
            WHERE user_id = ${user.userId} AND session_id = ${linked}
          `;
          assert.deepStrictEqual(
            (yield* call("GET", "/github/pr-status", other.bearer)).body.data,
            [],
          );
          const missing = yield* sql<{ readonly missing: boolean }>`
          SELECT missing FROM github_pull_requests
          WHERE user_id = ${user.userId} AND session_id IN (${gone}, ${forbidden})
        `;
          assert.deepStrictEqual(
            missing.map((row) => row.missing),
            [true, true],
          );

          const prEvents = () =>
            eventsOf(user.userId).pipe(
              Effect.map((events) => events.filter((event) => event.type === "github.pr.status")),
            );
          assert.strictEqual((yield* prEvents()).length, 2);

          yield* dueNow(user.userId);
          yield* sweep;
          assert.strictEqual((yield* prEvents()).length, 2);

          github.pulls.set(`${owner}/app#7`, {
            state: "OPEN",
            rollup: "FAILURE",
            reviewDecision: "APPROVED",
            mergeable: "CONFLICTING",
            updatedAt: RECENT,
          });
          yield* dueNow(user.userId);
          yield* sweep;
          const changed = yield* prEvents();
          assert.strictEqual(changed.length, 3);
          assert.deepInclude(changed[2]?.pullRequest, {
            checks: "failing",
            review: "approved",
            mergeable: "conflicting",
          });

          github.pulls.set(`${owner}/app#7`, {
            state: "MERGED",
            rollup: "SUCCESS",
            reviewDecision: "APPROVED",
            mergeable: "UNKNOWN",
            updatedAt: RECENT,
          });
          yield* dueNow(user.userId);
          yield* sweep;
          const reads = github.reads.filter((key) => key === `${owner}/app#7`).length;
          yield* dueNow(user.userId);
          yield* sweep;
          assert.strictEqual(github.reads.filter((key) => key === `${owner}/app#7`).length, reads);
          assert.strictEqual((yield* prEvents()).at(-1)?.pullRequest.state, "merged");

          const session = paddock.sessions.find((candidate) => candidate.id === linked);
          if (session) session.metadata = prLink(first);
          yield* dueNow(user.userId);
          yield* sweep;
          assert.deepStrictEqual(
            (
              (yield* call("GET", "/github/pr-status", user.bearer)).body
                .data as ReadonlyArray<PullRequestStatus>
            ).map((entry) => entry.number),
            [7],
          );
          assert.deepStrictEqual((yield* eventsOf(user.userId)).at(-1), {
            type: "github.pr.removed",
            sessionId: linked,
            key: prKey(second),
          });

          const plain = `https://github.com/${owner}/app/pull/7`;
          if (session) session.metadata = prLink(plain);
          yield* dueNow(user.userId);
          yield* sweep;
          assert.deepStrictEqual(
            (
              (yield* call("GET", "/github/pr-status", user.bearer)).body
                .data as ReadonlyArray<PullRequestStatus>
            ).map((entry) => [entry.key, entry.url]),
            [[prKey(first), plain]],
          );

          if (session) session.metadata = {};
          yield* dueNow(user.userId);
          yield* sweep;
          assert.deepStrictEqual(
            (yield* call("GET", "/github/pr-status", user.bearer)).body.data,
            [],
          );
          assert.deepStrictEqual((yield* eventsOf(user.userId)).at(-1), {
            type: "github.pr.removed",
            sessionId: linked,
            key: prKey(first),
          });
        }),
    );

    it.effect("asks to reconnect when GitHub refuses the token", () =>
      Effect.gen(function* () {
        const { paddock, github } = yield* Fakes;
        const user = yield* signUp;
        const login = `revoked${run}`;
        const agentId = yield* seedServer(user.userId, paddock.addAgent());
        paddock.addSession(agentId, prLink(`https://github.com/r${run}/app/pull/1`));
        yield* connectWeb(user, login);
        github.refused.add(`gho_${login}`);
        yield* dueNow(user.userId);
        yield* sweep;
        const status = yield* call("GET", "/github", user.bearer);
        assert.deepStrictEqual(status.body, {
          enabled: true,
          connected: true,
          login,
          needsReconnect: true,
        });
        const events = yield* eventsOf(user.userId);
        assert.deepStrictEqual(events.at(-1), { type: "github.changed", github: status.body });
      }),
    );

    it.effect("disconnects: removes the account first, then the agents' secret", () =>
      Effect.gen(function* () {
        const { paddock, github } = yield* Fakes;
        const user = yield* signUp;
        const login = `leaving${run}`;
        const agentId = yield* seedServer(user.userId, paddock.addAgent());
        yield* connectWeb(user, login);
        assert.isTrue(paddock.secrets.has(`${agentId}/GITHUB_TOKEN`));

        paddock.failing.add(agentId);
        const partly = yield* call("DELETE", "/github", user.bearer);
        assert.strictEqual(partly.status, 502);
        assert.isFalse((yield* call("GET", "/github", user.bearer)).body.connected);
        assert.include(github.revoked, `grant:gho_${login}`);
        paddock.failing.delete(agentId);

        const removed = yield* call("DELETE", "/github", user.bearer);
        assert.strictEqual(removed.status, 204);
        assert.isFalse(paddock.secrets.has(`${agentId}/GITHUB_TOKEN`));
      }),
    );

    it.effect("retries agents that missed the token and revokes a replaced token", () =>
      Effect.gen(function* () {
        const { paddock, github } = yield* Fakes;
        const user = yield* signUp;
        const agentId = yield* seedServer(user.userId, paddock.addAgent());
        paddock.failing.add(agentId);
        yield* connectWeb(user, `first${run}`);
        assert.isFalse(paddock.secrets.has(`${agentId}/GITHUB_TOKEN`));
        paddock.failing.delete(agentId);
        yield* dueNow(user.userId);
        yield* sweep;
        assert.strictEqual(
          (paddock.secrets.get(`${agentId}/GITHUB_TOKEN`) as { value: string }).value,
          `gho_first${run}`,
        );

        const sql = yield* SqlClient.SqlClient;
        const [before] = yield* sql<{ readonly token_version: number }>`
          SELECT token_version FROM github_accounts WHERE user_id = ${user.userId}
        `;
        yield* connectWeb(user, `second${run}`);
        assert.include(github.revoked, `token:gho_first${run}`);
        yield* Accounts.markNeedsReconnect(user.userId, `first${run}`, before?.token_version ?? 0);
        assert.isFalse((yield* call("GET", "/github", user.bearer)).body.needsReconnect);
      }),
    );

    it.effect("treats an undecryptable token as needing a reconnect and still disconnects", () =>
      Effect.gen(function* () {
        const { paddock } = yield* Fakes;
        const user = yield* signUp;
        const agentId = yield* seedServer(user.userId, paddock.addAgent());
        yield* connectWeb(user, `rotated${run}`);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE github_accounts SET token_ciphertext = ${Buffer.alloc(40)}
          WHERE user_id = ${user.userId}
        `;
        assert.isTrue((yield* call("GET", "/github", user.bearer)).body.needsReconnect);
        assert.strictEqual((yield* call("DELETE", "/github", user.bearer)).status, 204);
        assert.isFalse(paddock.secrets.has(`${agentId}/GITHUB_TOKEN`));
      }),
    );
  });

  it.layer(layerDisabled, { excludeTestServices: true })((it) => {
    it.effect("is off without a GitHub OAuth app", () =>
      Effect.gen(function* () {
        const user = yield* signUp;
        const status = yield* call("GET", "/github", user.bearer);
        assert.deepStrictEqual(status.body, {
          enabled: false,
          connected: false,
          login: null,
          needsReconnect: false,
        });
        const start = yield* call("GET", "/github/connect/start", user.cookie);
        assert.strictEqual(start.status, 404);
        assert.strictEqual(start.body.error.code, "github_disabled");
        assert.deepStrictEqual((yield* call("GET", "/github/pr-status", user.bearer)).body, {
          data: [],
        });
      }),
    );
  });
});

describe("pull request cadence", () => {
  const now = Date.parse("2030-01-01T12:00:00Z");
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const status = (overrides: Partial<PullRequestStatus>): PullRequestStatus => ({
    sessionId: "ses",
    key: "pr:0000000000000000",
    agentId: "agt",
    url: "https://github.com/a/b/pull/1",
    repository: "a/b",
    number: 1,
    title: "t",
    state: "open",
    draft: false,
    headBranch: "h",
    baseBranch: "main",
    checks: "passing",
    review: null,
    mergeable: "mergeable",
    updatedAt: iso(60_000),
    closedAt: null,
    syncedAt: iso(0),
    ...overrides,
  });
  const tracked = (overrides: Partial<Cadence.TrackedPullRequest>): Cadence.TrackedPullRequest => ({
    status: status({}),
    missing: false,
    readAt: now - 60_000,
    changedAt: now - 60_000,
    retryAt: null,
    ...overrides,
  });

  it("reads new, active and pending pull requests every sweep", () => {
    assert.isTrue(Cadence.isDue(tracked({ readAt: null, status: null }), now));
    assert.isTrue(Cadence.isDue(tracked({}), now));
    assert.isTrue(
      Cadence.isDue(
        tracked({ status: status({ checks: "pending", updatedAt: iso(3_600_000) }) }),
        now,
      ),
    );
  });

  it("reads pending checks fast only for a while after the last change", () => {
    const pending = status({ checks: "pending", updatedAt: iso(Cadence.QUIET_AFTER_MS) });
    assert.isTrue(Cadence.isDue(tracked({ status: pending }), now));
    assert.isFalse(
      Cadence.isDue(
        tracked({ status: pending, changedAt: now - Cadence.PENDING_CHECKS_WINDOW_MS }),
        now,
      ),
    );
  });

  it("slows down for quiet, closed and missing pull requests and stops for merged ones", () => {
    const quiet = status({ updatedAt: iso(Cadence.QUIET_AFTER_MS) });
    assert.isFalse(Cadence.isDue(tracked({ status: quiet }), now));
    assert.isTrue(
      Cadence.isDue(tracked({ status: quiet, readAt: now - Cadence.QUIET_READ_INTERVAL_MS }), now),
    );
    const closed = status({ state: "closed", closedAt: iso(60_000) });
    assert.isFalse(Cadence.isDue(tracked({ status: closed }), now));
    assert.isTrue(
      Cadence.isDue(tracked({ status: closed, readAt: now - Cadence.SLOW_READ_INTERVAL_MS }), now),
    );
    const longClosed = status({ state: "closed", closedAt: iso(Cadence.CLOSED_FINAL_AFTER_MS) });
    assert.isFalse(Cadence.isDue(tracked({ status: longClosed, readAt: 0 }), now));
    assert.isFalse(Cadence.isDue(tracked({ status: status({ state: "merged" }), readAt: 0 }), now));
    assert.isFalse(Cadence.isDue(tracked({ missing: true }), now));
    assert.isTrue(
      Cadence.isDue(tracked({ missing: true, readAt: now - Cadence.SLOW_READ_INTERVAL_MS }), now),
    );
    assert.isFalse(Cadence.isDue(tracked({ readAt: null, retryAt: now + 1 }), now));
  });

  it("backs off failed reads and ignores the sync time", () => {
    assert.deepStrictEqual([1, 2, 3, 10].map(Cadence.retryDelay), [
      60_000,
      120_000,
      240_000,
      Cadence.SLOW_READ_INTERVAL_MS,
    ]);
    assert.isFalse(Cadence.statusChanged(status({}), status({ syncedAt: iso(1) })));
    assert.isTrue(Cadence.statusChanged(status({}), status({ checks: "failing" })));
    assert.isTrue(Cadence.statusChanged(null, status({})));
  });

  it("reads github.com pull request URLs, as pasted from the browser", () => {
    const pull = { owner: "acme", name: "app.js", number: 12 };
    for (const url of [
      " https://github.com/acme/app.js/pull/12/ ",
      "https://github.com/acme/app.js/pull/12/files",
      "https://github.com/acme/app.js/pull/12#issuecomment-1",
      "https://github.com/acme/app.js/pull/12?notification_referrer_id=1",
      "http://www.github.com/acme/app.js/pull/12",
    ]) {
      assert.deepStrictEqual(parsePullRequestUrl(url), pull);
    }
    for (const url of [
      "https://github.com/acme/app/issues/12",
      "https://github.com.evil/acme/app/pull/12",
      "https://github.com/acme/app/pull/12x",
      "https://github.com/acme/app/pull/0",
      42,
    ]) {
      assert.isUndefined(parsePullRequestUrl(url));
    }
  });
});

describe("pull request links in session metadata", () => {
  it("keys a github.com pull request by its thread key, whatever form of its URL", () => {
    assert.strictEqual(
      githubPullRequestKey("https://github.com/Acme/App/pull/7"),
      "github.com/acme/app#7",
    );
    for (const url of [
      "https://github.com/acme/app/pull/7/files",
      "https://github.com/acme/app/pull/7#issuecomment-1",
      "http://github.com/acme/app/pull/7?w=1",
    ]) {
      assert.strictEqual(githubPullRequestKey(url), "github.com/acme/app#7", url);
    }
    assert.strictEqual(
      githubPullRequestKey("https://www.github.com/acme/app/pull/7"),
      "www.github.com/acme/app#7",
    );
    assert.isUndefined(githubPullRequestKey("https://gitlab.com/acme/app/-/merge_requests/7"));
    assert.match(pullRequestMetadataKey("github.com/acme/app#7"), /^pr:[0-9a-f]{16}$/);
    assert.notStrictEqual(
      pullRequestMetadataKey("github.com/acme/app#7"),
      pullRequestMetadataKey("github.com/acme/app#8"),
    );
  });

  it("reads the links in the order they were made, with their keys, leaving out what is not a link", () => {
    const link = (url: string, linkedAt: string, source = "manual") => ({
      [prKey(url)]: { url, source, linkedAt },
    });
    const metadata = {
      title: "Work",
      ...link("https://github.com/acme/app/pull/9", "2026-12-12T00:00:00.000Z", "created"),
      ...link("https://github.com/acme/app/pull/8", "2026-12-11T00:00:00.000Z"),
      [prKey("https://github.com/acme/app/pull/1")]: null,
      ...link("https://github.com/acme/app/pull/2", "later"),
      ...link("https://github.com/acme/app/pull/3", "2026-12-11T00:00:00.000Z", "agent"),
    };
    assert.deepStrictEqual(
      linkedPullRequests(metadata).map((entry) => [entry.key, entry.url, entry.source]),
      [
        [
          prKey("https://github.com/acme/app/pull/8"),
          "https://github.com/acme/app/pull/8",
          "manual",
        ],
        [
          prKey("https://github.com/acme/app/pull/9"),
          "https://github.com/acme/app/pull/9",
          "created",
        ],
      ],
    );
  });
});
