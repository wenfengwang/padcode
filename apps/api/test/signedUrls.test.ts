// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import { deriveKey, sealJson } from "../src/crypto.ts";
import * as Db from "../src/db.ts";
import * as GitHubAccounts from "../src/github/accounts.ts";
import * as GitHubMedia from "../src/github/media.ts";
import * as Server from "../src/server.ts";
import * as SignedUrls from "../src/signedUrls.ts";
import * as Store from "../src/store.ts";
import { seedServer } from "./fakes.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const run = NodeCrypto.randomBytes(4).toString("hex");
const PROJECT = `prj_signed_${run}`;
const VOICE_SECRET = "11".repeat(32);
const GITHUB_TOKEN = "gho_user_token";
const ROOT = "/home/user/workspace/report";
const PAGE = `${ROOT}/index.html`;
const ODD_PAGE = `${ROOT}/a b#%é.html`;
const STYLE = `${ROOT}/css/style.css`;
const OUTSIDE = "/home/user/workspace/secret.env";
const LOG = `${ROOT}/run.log`;
const EMPTY = `${ROOT}/empty.txt`;
const LOG_TEXT = Array.from({ length: 20_000 }, (_, line) => `line ${line}\n`).join("");

const FILES: Record<string, string> = {
  [PAGE]: '<link rel="stylesheet" href="css/style.css"><h1>Report</h1>',
  [ODD_PAGE]: "<h1>Odd</h1>",
  [STYLE]: "h1 { color: red; }",
  [OUTSIDE]: "TOKEN=1",
  [LOG]: LOG_TEXT,
  [EMPTY]: "",
  [`${ROOT}/.env`]: "TOKEN=2",
  [`${ROOT}/.git/config`]: "[remote]",
};

const send = (res: NodeHttp.ServerResponse, status: number, body?: unknown) => {
  res.writeHead(status, body === undefined ? {} : { "content-type": "application/json" });
  res.end(body === undefined ? undefined : JSON.stringify(body));
};

const paddockError = (status: number, code: string) => ({
  error: { code, message: code, reason: null, details: {} },
  status,
});

const makeFakePaddock = Effect.gen(function* () {
  const agents = new Map<string, { projectId: string; app: string }>();
  const reads: Array<{ path: string; range: string | null }> = [];
  const handler = (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => {
    const [pathname = ""] = (req.url ?? "/").split("?");
    const match = /^\/v1\/agents\/([^/]+)(?:\/files\/(.+))?$/.exec(pathname);
    const agent = match?.[1] === undefined ? undefined : agents.get(match[1]);
    if (match === null || agent === undefined) {
      const error = paddockError(404, "not_found");
      return send(res, 404, error);
    }
    if (match[2] === undefined) {
      return send(res, 200, {
        id: match[1],
        projectId: agent.projectId,
        metadata: { app: agent.app },
      });
    }
    const path = decodeURIComponent(match[2]);
    reads.push({ path, range: req.headers.range ?? null });
    const content = FILES[path];
    if (content === undefined) return send(res, 404, paddockError(404, "not_found"));
    const bytes = Buffer.from(content);
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (range === null) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end(bytes);
    }
    const start = range[1] === "" ? Math.max(0, bytes.length - Number(range[2])) : Number(range[1]);
    const end =
      range[1] === "" || range[2] === ""
        ? bytes.length - 1
        : Math.min(Number(range[2]), bytes.length - 1);
    if (start >= bytes.length || end < start) {
      return send(res, 416, paddockError(416, "range_not_satisfiable"));
    }
    res.writeHead(206, {
      "content-type": "application/octet-stream",
      "content-range": `bytes ${start}-${end}/${bytes.length}`,
    });
    res.end(bytes.subarray(start, end + 1));
  };
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const created = NodeHttp.createServer(handler);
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
  const addAgent = (projectId = PROJECT, app = "padcode") => {
    const id = `agt_${NodeCrypto.randomBytes(6).toString("hex")}`;
    agents.set(id, { projectId, app });
    return id;
  };
  return {
    url: `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`,
    agents,
    reads,
    addAgent,
  };
});

class FakePaddock extends Context.Service<FakePaddock, Effect.Success<typeof makeFakePaddock>>()(
  "@t3tools/padcode-api/test/signedUrls.test/FakePaddock",
) {}

interface GitHubCall {
  readonly url: string;
  readonly authorization: string | null;
  readonly range: string | null;
}

const githubCalls: Array<GitHubCall> = [];
const IMAGE = Buffer.from("\x89PNG fake image bytes");

const imageResponse = (range: string | null) => {
  const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
  if (match === null) {
    return new Response(IMAGE, { headers: { "content-type": "image/png" } });
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  return new Response(IMAGE.subarray(start, end + 1), {
    status: 206,
    headers: {
      "content-type": "image/png",
      "content-range": `bytes ${start}-${end}/${IMAGE.length}`,
      "accept-ranges": "bytes",
    },
  });
};

const fakeGitHub: typeof globalThis.fetch = async (input, init) => {
  const url = String(input);
  const headers = new Headers(init?.headers);
  const call = {
    url,
    authorization: headers.get("authorization"),
    range: headers.get("range"),
  };
  githubCalls.push(call);
  if (url === "https://github.com/user-attachments/assets/private-image") {
    return call.authorization === `Bearer ${GITHUB_TOKEN}`
      ? new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/signed?sig=1" },
        })
      : new Response("not found", { status: 404 });
  }
  if (url === "https://objects.githubusercontent.com/signed?sig=1") {
    return call.authorization === null
      ? imageResponse(call.range)
      : new Response("conflicting auth", { status: 400 });
  }
  if (url === "https://github.com/user-attachments/assets/sso-image") {
    return new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } });
  }
  if (url === "https://api.github.test/markdown") {
    return new Response(
      '<p><img src="https://private-user-images.githubusercontent.com/1/2.png?jwt=abc&amp;x=1"></p>',
      { headers: { "content-type": "text/html" } },
    );
  }
  if (url === "https://private-user-images.githubusercontent.com/1/2.png?jwt=abc&x=1") {
    return imageResponse(call.range);
  }
  if (url === "https://raw.githubusercontent.com/acme/app/main/page.html") {
    return new Response("<script>alert(1)</script>", {
      headers: { "content-type": "text/html" },
    });
  }
  return new Response("missing", { status: 404 });
};

const layerApp = Layer.unwrap(
  Effect.gen(function* () {
    const fake = yield* FakePaddock;
    return HttpRouter.serve(Server.layerRoutes).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provide(
        Layer.succeed(Credentials.PaddockCredentials)(
          Credentials.PaddockCredentials.of({
            forUser: () =>
              Effect.succeed({
                baseUrl: fake.url,
                projectId: PROJECT,
                credential: async () => "pdk_sk_user",
              }),
          }),
        ),
      ),
      Layer.provideMerge(Db.layer),
      Layer.provideMerge(ApiConfig.layer),
      Layer.provide(Layer.succeed(GitHubMedia.GitHubMediaFetch, fakeGitHub)),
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
            PADCODE_VOICE_KEY_SECRET: VOICE_SECRET,
            GITHUB_OAUTH_CLIENT_ID: "client",
            GITHUB_OAUTH_CLIENT_SECRET: "secret",
            PADCODE_GITHUB_TOKEN_SECRET: "22".repeat(32),
            GITHUB_API_URL: "https://api.github.test",
          }),
        ),
      ),
    );
  }),
).pipe(
  Layer.provideMerge(Layer.effect(FakePaddock)(makeFakePaddock)),
  Layer.provide(NodeServices.layer),
);

const signIn = (name: string) =>
  Effect.gen(function* () {
    const userId = `${name}_${run}`;
    yield* Store.bindUser({ userId, email: `${userId}@example.com`, projectId: PROJECT });
    const token = yield* Store.createSession({ userId, kind: "app" });
    return { userId, token };
  });

const post = (token: string | undefined, path: string, body: unknown) =>
  Effect.gen(function* () {
    const base = HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body));
    const response = yield* HttpClient.execute(
      token === undefined
        ? base
        : HttpClientRequest.setHeader(base, "authorization", `Bearer ${token}`),
    );
    const text = yield* response.text;
    return { status: response.status, body: text ? (JSON.parse(text) as any) : undefined };
  });

/** Reads a signed URL without credentials, as an element on another origin would. */
const read = (url: string, range?: string) =>
  Effect.gen(function* () {
    const target = new URL(url, "http://api.test");
    const response = yield* HttpClient.execute(
      HttpClientRequest.get(`${target.pathname}${target.search}`).pipe(
        range === undefined ? (request) => request : HttpClientRequest.setHeader("range", range),
      ),
    );
    return {
      status: response.status,
      headers: response.headers,
      body: Buffer.from(yield* response.arrayBuffer).toString("utf8"),
    };
  });

/** An answer to a signed URL runs sandboxed, unsniffed and without a referrer. */
const assertSigned = (headers: Readonly<Record<string, string | undefined>>, label?: string) => {
  assert.match(headers["content-security-policy"] ?? "", /^sandbox /, label);
  assert.strictEqual(headers["x-content-type-options"], "nosniff", label);
  assert.strictEqual(headers["referrer-policy"], "no-referrer", label);
};

/** A request whose path is sent exactly as written, the way a hand-made client could. */
const rawStatus = (path: string) =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    const address = server.address as { readonly port: number };
    return yield* Effect.promise(
      () =>
        new Promise<number>((resolve, reject) => {
          NodeHttp.get({ host: "127.0.0.1", port: address.port, path }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }).on("error", reject);
        }),
    );
  });

const mintFile = (token: string, agentId: string, body: unknown) =>
  post(token, `/paddock/agents/${agentId}/files/url`, body);

const PAST = Date.UTC(2020, 0, 1);
const FUTURE = Date.UTC(2100, 0, 1);
const signedKey = deriveKey(Buffer.from(VOICE_SECRET, "hex"), "padcode-signed-urls");

describe("signed agent file URLs", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("reads a page without credentials", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { token, userId } = yield* signIn("page");
        const agentId = yield* seedServer(userId, fake.addAgent());
        const minted = yield* mintFile(token, agentId, { path: PAGE });
        assert.strictEqual(minted.status, 200);
        const url = minted.body.url as string;
        assert.isTrue(url.startsWith("http://api.test/paddock/files/"));
        assert.isTrue(url.endsWith("/home/user/workspace/report/index.html"));
        assert.isAbove(Date.parse(minted.body.expiresAt), yield* Clock.currentTimeMillis);

        const page = yield* read(url);
        assert.strictEqual(page.status, 200);
        assert.strictEqual(page.body, FILES[PAGE]);
        assert.strictEqual(page.headers["content-type"], "text/html; charset=utf-8");
        assert.strictEqual(page.headers["accept-ranges"], "bytes");
        assertSigned(page.headers);
      }),
    );

    it.effect("reads a file whose name needs encoding", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { token, userId } = yield* signIn("odd");
        const agentId = yield* seedServer(userId, fake.addAgent());
        const minted = yield* mintFile(token, agentId, { path: ODD_PAGE });
        assert.strictEqual(minted.status, 200);
        const page = yield* read(minted.body.url as string);
        assert.strictEqual(page.status, 200);
        assert.strictEqual(page.body, FILES[ODD_PAGE]);
      }),
    );

    it.effect("answers a failure inside a signed URL with 500 and the signed headers", () =>
      Effect.gen(function* () {
        const response = yield* SignedUrls.serve(Effect.die(new Error("database gone")));
        assert.strictEqual(response.status, 500);
        assertSigned(response.headers);
        const fine = yield* SignedUrls.serve(Effect.succeed(HttpServerResponse.text("ok")));
        assert.strictEqual(fine.status, 200);
        assertSigned(fine.headers);
      }),
    );

    it.effect("lets every URL read only its own file, refusing others with signed headers", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { token, userId } = yield* signIn("scope");
        const agentId = yield* seedServer(userId, fake.addAgent());
        const refused = (url: string) =>
          Effect.gen(function* () {
            const reply = yield* read(url);
            assert.strictEqual(reply.status, 403, url);
            assert.strictEqual(JSON.parse(reply.body).error.code, "forbidden");
            assertSigned(reply.headers, url);
          });
        const page = (yield* mintFile(token, agentId, { path: PAGE })).body.url as string;
        yield* refused(new URL("css/style.css", page).toString());
        yield* refused(new URL(".env", page).toString());
        yield* refused(new URL("%2eenv", page).toString());
        yield* refused(new URL(".git/config", page).toString());

        const style = (yield* mintFile(token, agentId, { path: STYLE })).body.url as string;
        assert.strictEqual((yield* read(style)).status, 200);
        yield* refused(style.replace("/css/style.css", "/index.html"));

        const top = (yield* mintFile(token, agentId, { path: "/x.html" })).body.url as string;
        yield* refused(top.replace("/x.html", "/home/user/workspace/secret.env"));
        const secrets = [`${ROOT}/.env`, `${ROOT}/.git/config`, OUTSIDE];
        assert.isFalse(fake.reads.some(({ path }) => secrets.includes(path)));
      }),
    );

    it.effect("answers byte ranges with 206 and an unsatisfiable one with 416", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { token, userId } = yield* signIn("ranges");
        const agentId = yield* seedServer(userId, fake.addAgent());
        const { body } = yield* mintFile(token, agentId, { path: STYLE });
        const size = Buffer.byteLength(FILES[STYLE] ?? "");

        const middle = yield* read(body.url, "bytes=2-5");
        assert.strictEqual(middle.status, 206);
        assert.strictEqual(middle.body, FILES[STYLE]?.slice(2, 6));
        assert.strictEqual(middle.headers["content-range"], `bytes 2-5/${size}`);
        assert.strictEqual(middle.headers["content-type"], "text/css; charset=utf-8");

        const tail = yield* read(body.url, "bytes=-3");
        assert.strictEqual(tail.status, 206);
        assert.strictEqual(tail.body, FILES[STYLE]?.slice(-3));

        const open = yield* read(body.url, "bytes=4-");
        assert.strictEqual(open.status, 206);
        assert.strictEqual(open.headers["content-range"], `bytes 4-${size - 1}/${size}`);
        assert.deepStrictEqual(fake.reads.at(-1), {
          path: STYLE,
          range: `bytes=4-${4 + 65535}`,
        });

        const beyond = yield* read(body.url, `bytes=${size + 10}-`);
        assert.strictEqual(beyond.status, 416);
        assert.strictEqual(beyond.headers["content-range"], `bytes */${size}`);

        const emptyUrl = (yield* mintFile(token, agentId, { path: EMPTY })).body.url as string;
        const empty = yield* read(emptyUrl, "bytes=0-");
        assert.strictEqual(empty.status, 416);
        assert.strictEqual(empty.headers["content-range"], "bytes */0");
      }),
    );

    it.effect("streams a long range after reading its head", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { token, userId } = yield* signIn("long");
        const agentId = yield* seedServer(userId, fake.addAgent());
        const { body } = yield* mintFile(token, agentId, { path: LOG });
        const size = LOG_TEXT.length;
        assert.isAbove(size, 64 * 1024);

        const whole = yield* read(body.url, `bytes=0-${size * 2}`);
        assert.strictEqual(whole.status, 206);
        assert.strictEqual(whole.headers["content-range"], `bytes 0-${size - 1}/${size}`);
        assert.strictEqual(whole.headers["content-length"], String(size));
        assert.strictEqual(whole.body, LOG_TEXT);
        assert.deepStrictEqual(fake.reads.slice(-2), [
          { path: LOG, range: "bytes=0-65535" },
          { path: LOG, range: `bytes=65536-${size - 1}` },
        ]);

        const fromWeb = yield* HttpClient.execute(
          HttpClientRequest.get(new URL(body.url).pathname).pipe(
            HttpClientRequest.setHeaders({ origin: "http://web.test", range: "bytes=0-9" }),
          ),
        );
        assert.strictEqual(fromWeb.status, 206);
        assert.strictEqual(fromWeb.headers["access-control-allow-origin"], "http://web.test");
        assert.strictEqual(
          fromWeb.headers["access-control-expose-headers"],
          "content-range,padcode-events-cursor",
        );

        const tail = yield* read(body.url, "bytes=-100000");
        assert.strictEqual(tail.status, 206);
        assert.strictEqual(
          tail.headers["content-range"],
          `bytes ${size - 100000}-${size - 1}/${size}`,
        );
        assert.strictEqual(tail.body, LOG_TEXT.slice(-100000));

        const plain = yield* read(body.url);
        assert.strictEqual(plain.status, 200);
        assert.strictEqual(plain.body, LOG_TEXT);
        assert.strictEqual(plain.headers["content-type"], "text/plain; charset=utf-8");
      }),
    );

    it.effect("refuses any path other than the signed file", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { token, userId } = yield* signIn("escape");
        const agentId = yield* seedServer(userId, fake.addAgent());
        const { body } = yield* mintFile(token, agentId, { path: PAGE });
        const prefix = (body.url as string).slice(0, -"/report/index.html".length);
        const reads = fake.reads.length;

        const sibling = yield* read(`${prefix}/secret.env`);
        assert.strictEqual(sibling.status, 403);
        const dotDot = yield* read(`${prefix}/report/%2E%2E/secret.env`);
        assert.strictEqual(dotDot.status, 403);
        const rawPrefix = new URL(prefix).pathname;
        assert.strictEqual(yield* rawStatus(`${rawPrefix}/report/../secret.env`), 400);
        assert.strictEqual(yield* rawStatus(`${rawPrefix}/report/%2E%2E/secret.env`), 400);
        const slash = yield* read(`${prefix}/report%2F..%2Fsecret.env`);
        assert.strictEqual(slash.status, 400);
        assert.strictEqual(fake.reads.length, reads);
      }),
    );

    it.effect("refuses forged, expired and foreign tokens", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { token, userId } = yield* signIn("forged");
        const agentId = yield* seedServer(userId, fake.addAgent());
        const { body } = yield* mintFile(token, agentId, { path: PAGE });
        const url = body.url as string;
        const [, signature = ""] = /\/paddock\/files\/([^/]+)\//.exec(url) ?? [];

        const flipped = `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
        const forged = yield* read(url.replace(signature, flipped));
        assert.strictEqual(forged.status, 403);

        const grant = { u: userId, a: agentId, p: PAGE };
        const stale = sealJson(signedKey, grant, PAST, "agent-file");
        const expired = yield* read(`/paddock/files/${stale}${PAGE}`);
        assert.strictEqual(expired.status, 403);
        assert.strictEqual(JSON.parse(expired.body).error.code, "url_expired");
        assertSigned(expired.headers);

        const media = sealJson(signedKey, grant, FUTURE, "github-media");
        const otherPurpose = yield* read(`/paddock/files/${media}${PAGE}`);
        assert.strictEqual(otherPurpose.status, 403);

        const otherProject = fake.addAgent("prj_other");
        const foreign = sealJson(
          signedKey,
          { u: userId, a: otherProject, p: PAGE },
          FUTURE,
          "agent-file",
        );
        const elsewhere = yield* read(`/paddock/files/${foreign}${PAGE}`);
        assert.strictEqual(elsewhere.status, 404);
        assertSigned(elsewhere.headers);

        fake.agents.delete(agentId);
        const gone = yield* read(url);
        assert.strictEqual(gone.status, 404);
        assertSigned(gone.headers);
      }),
    );

    it.effect("signs only the user's agents and absolute files, never a caller-chosen scope", () =>
      Effect.gen(function* () {
        const fake = yield* FakePaddock;
        const { token, userId } = yield* signIn("mint");
        const agentId = yield* seedServer(userId, fake.addAgent());

        const anonymous = yield* post(undefined, `/paddock/agents/${agentId}/files/url`, {
          path: PAGE,
        });
        assert.strictEqual(anonymous.status, 401);
        const notPadcode = yield* mintFile(token, fake.addAgent(PROJECT, "other"), { path: PAGE });
        assert.strictEqual(notPadcode.status, 404);
        const scoped = yield* mintFile(token, agentId, { path: OUTSIDE, root: ROOT });
        assert.strictEqual(scoped.status, 400);
        const relative = yield* mintFile(token, agentId, { path: "report/index.html" });
        assert.strictEqual(relative.status, 400);
        const dotted = yield* mintFile(token, agentId, { path: `${ROOT}/../secret.env` });
        assert.strictEqual(dotted.status, 400);
      }),
    );
  });
});

describe("signed GitHub media URLs", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    const connect = (userId: string) =>
      Effect.gen(function* () {
        const config = yield* ApiConfig.ApiConfig;
        const github = Option.getOrThrow(config.github);
        yield* GitHubAccounts.saveAccount(github, userId, {
          githubId: 1,
          login: "octo",
          scopes: "repo",
          token: GITHUB_TOKEN,
        });
      });

    it.effect("fetches a private upload with the user's token, never sending it on", () =>
      Effect.gen(function* () {
        const { token, userId } = yield* signIn("media");
        yield* connect(userId);
        const minted = yield* post(token, "/github/media/url", {
          url: "https://github.com/user-attachments/assets/private-image",
        });
        assert.strictEqual(minted.status, 200);
        assert.isTrue((minted.body.url as string).startsWith("http://api.test/github/media/"));
        githubCalls.length = 0;

        const image = yield* read(minted.body.url);
        assert.strictEqual(image.status, 200);
        assert.strictEqual(image.headers["content-type"], "image/png");
        assert.match(image.headers["content-security-policy"] ?? "", /^sandbox /);
        assert.deepStrictEqual(
          githubCalls.map((call) => [call.url, call.authorization]),
          [
            ["https://github.com/user-attachments/assets/private-image", `Bearer ${GITHUB_TOKEN}`],
            ["https://objects.githubusercontent.com/signed?sig=1", null],
          ],
        );

        const part = yield* read(minted.body.url, "bytes=1-3");
        assert.strictEqual(part.status, 206);
        assert.strictEqual(part.headers["content-range"], `bytes 1-3/${IMAGE.length}`);
        assert.strictEqual(part.body, IMAGE.subarray(1, 4).toString("utf8"));
      }),
    );

    it.effect("renders an SSO-protected upload in its repository for a signed link", () =>
      Effect.gen(function* () {
        const { token, userId } = yield* signIn("sso");
        yield* connect(userId);
        const minted = yield* post(token, "/github/media/url", {
          url: "https://github.com/user-attachments/assets/sso-image",
          repository: "acme/app",
        });
        githubCalls.length = 0;
        const image = yield* read(minted.body.url);
        assert.strictEqual(image.status, 200);
        assert.strictEqual(image.headers["content-type"], "image/png");
        assert.deepStrictEqual(
          githubCalls.map((call) => call.url),
          [
            "https://github.com/user-attachments/assets/sso-image",
            "https://api.github.test/markdown",
            "https://private-user-images.githubusercontent.com/1/2.png?jwt=abc&x=1",
          ],
        );
      }),
    );

    it.effect("serves only media, only from GitHub, only by a valid signature", () =>
      Effect.gen(function* () {
        const { token, userId } = yield* signIn("guard");
        const elsewhere = yield* post(token, "/github/media/url", {
          url: "https://evil.test/image.png",
        });
        assert.strictEqual(elsewhere.status, 400);
        const anonymous = yield* post(undefined, "/github/media/url", {
          url: "https://github.com/user-attachments/assets/private-image",
        });
        assert.strictEqual(anonymous.status, 401);

        const page = yield* post(token, "/github/media/url", {
          url: "https://raw.githubusercontent.com/acme/app/main/page.html",
        });
        assert.strictEqual(page.status, 200);
        const notMedia = yield* read(page.body.url);
        assert.strictEqual(notMedia.status, 404);
        assertSigned(notMedia.headers);

        const fileGrant = sealJson(
          signedKey,
          { u: userId, url: "https://github.com/user-attachments/assets/private-image" },
          FUTURE,
          "agent-file",
        );
        const otherPurpose = yield* read(`/github/media/${fileGrant}`);
        assert.strictEqual(otherPurpose.status, 403);
        assertSigned(otherPurpose.headers);
      }),
    );
  });
});
