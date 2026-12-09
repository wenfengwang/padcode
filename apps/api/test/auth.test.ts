// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Cookies from "effect/http/Cookies";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "../src/auth.ts";
import * as ApiConfig from "../src/config.ts";
import * as Credentials from "../src/credentials.ts";
import * as Db from "../src/db.ts";
import { sha256 } from "../src/crypto.ts";
import * as Server from "../src/server.ts";
import { fakeClerk, fakeCloudApi } from "./fakes.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const PUBLIC_URL = "http://api.test";
const WEB_URL = "http://web.test/app";
const WEB_ORIGIN = "http://web.test";
const CONSOLE_URL = "https://console.paddock.invalid";
const CLIENT_ID = "padcode-client";
const CLIENT_SECRET = "padcode-secret";

const run = NodeCrypto.randomBytes(4).toString("hex");
const uid = (name: string) => `${name}_${run}`;

class Fakes extends Context.Service<
  Fakes,
  {
    readonly clerk: Effect.Success<ReturnType<typeof fakeClerk>>;
    readonly cloud: Effect.Success<typeof fakeCloudApi>;
  }
>()("@t3tools/padcode-api/test/auth.test/Fakes") {}

const layerFakes = Layer.effect(Fakes)(
  Effect.gen(function* () {
    return {
      clerk: yield* fakeClerk({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
      cloud: yield* fakeCloudApi,
    };
  }),
);

const layerTestRoutes = HttpRouter.add(
  "POST",
  "/test/whoami",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    return HttpServerResponse.jsonUnsafe(user);
  }),
).pipe(Layer.provide(Auth.layerMiddleware));

const layerApp = (env: Record<string, string>) =>
  HttpRouter.serve(layerTestRoutes.pipe(Layer.provideMerge(Server.layerRoutes))).pipe(
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(Credentials.layer),
    Layer.provideMerge(Db.layer),
    Layer.provide(ApiConfig.layer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          DATABASE_URL: databaseUrl,
          PADCODE_SECRETS_DIR: "/nonexistent",
          PADCODE_PUBLIC_URL: PUBLIC_URL,
          PADCODE_WEB_URL: WEB_URL,
          PADCODE_WEB_ORIGINS: WEB_ORIGIN,
          PADCODE_VOICE_KEY_SECRET: NodeCrypto.randomBytes(32).toString("hex"),
          ...env,
        }),
      ),
    ),
  );

const layerPaddockApp = Layer.unwrap(
  Effect.gen(function* () {
    const { clerk, cloud } = yield* Fakes;
    return layerApp({
      CLERK_OAUTH_ISSUER: clerk.url,
      CLERK_OAUTH_CLIENT_ID: CLIENT_ID,
      CLERK_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
      CLOUD_API_URL: cloud.url,
      PADDOCK_CONSOLE_URL: CONSOLE_URL,
      PADDOCK_BASE_URL: "https://paddock.invalid/v1",
      PADCODE_KEY_SECRET: NodeCrypto.randomBytes(32).toString("hex"),
      PADCODE_SESSION_SECRET: NodeCrypto.randomBytes(32).toString("base64"),
    });
  }),
).pipe(Layer.provideMerge(layerFakes), Layer.provide(NodeServices.layer));

const layerDevApp = layerApp({
  PADCODE_DEV_LOGIN: "1",
  PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100/v1/",
  PADCODE_DEV_PADDOCK_PROJECT: "prj_dev_test",
  PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev_static",
}).pipe(Layer.provide(NodeServices.layer));

const cookie = (response: HttpClientResponse.HttpClientResponse, name: string) =>
  Option.getOrUndefined(Cookies.get(response.cookies, name));

const execute = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClient.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

const get = (path: string, headers: Record<string, string> = {}) =>
  execute(HttpClientRequest.get(path).pipe(HttpClientRequest.setHeaders(headers)));

const post = (path: string, headers: Record<string, string> = {}, body?: unknown) =>
  execute(
    HttpClientRequest.post(path).pipe(
      HttpClientRequest.setHeaders(headers),
      body === undefined ? (request) => request : HttpClientRequest.bodyJsonUnsafe(body),
    ),
  );

const pathOf = (url: URL) => `${url.pathname}${url.search}`;

const signIn = Effect.fn("signIn")(function* (userId: string, query = "") {
  const { clerk } = yield* Fakes;
  const started = yield* get(`/auth/paddock/start${query}`);
  assert.strictEqual(started.status, 302);
  const login = cookie(started, "padcode_login");
  const callback = clerk.approve(started.headers.location ?? "", userId);
  const response = yield* get(pathOf(callback), {
    cookie: login === undefined ? "" : `padcode_login=${login.value}`,
  });
  const session = cookie(response, "padcode_session")?.value ?? "";
  return { response, session, login };
});

const sessionHeader = (session: string) => ({ cookie: `padcode_session=${session}` });

const appSignIn = Effect.fn("appSignIn")(function* (userId: string, client = "ios") {
  const verifier = NodeCrypto.randomBytes(32).toString("base64url");
  const challenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");
  const { response } = yield* signIn(userId, `?client=${client}&app_challenge=${challenge}`);
  assert.strictEqual(response.status, 302);
  const location = new URL(response.headers.location ?? "");
  return { verifier, location, code: location.searchParams.get("code") ?? "" };
});

describe("Login with Paddock", () => {
  it.layer(layerPaddockApp, { excludeTestServices: true })((it) => {
    it.effect("signs a web user in, binds their project and stores their key", () =>
      Effect.gen(function* () {
        const { cloud } = yield* Fakes;
        const alice = uid("alice");
        const { response, session, login } = yield* signIn(alice);
        assert.deepInclude(login?.options, {
          path: "/auth/paddock",
          httpOnly: true,
          sameSite: "lax",
        });
        assert.strictEqual(response.status, 302);
        assert.strictEqual(response.headers.location, WEB_URL);
        const sessionCookie = cookie(response, "padcode_session");
        assert.deepInclude(sessionCookie?.options, { path: "/", httpOnly: true, sameSite: "lax" });
        assert.isUndefined(sessionCookie?.options?.domain);
        assert.isFalse(sessionCookie?.options?.secure ?? false);
        assert.strictEqual(cookie(response, "padcode_signed_in")?.value, "1");
        assert.notInclude(cookie(response, "padcode_signed_in")?.options ?? {}, { httpOnly: true });

        const me = yield* get("/me", sessionHeader(session));
        assert.strictEqual(me.status, 200);
        assert.deepStrictEqual(yield* me.json, {
          userId: alice,
          email: `${alice}@example.com`,
          projectId: `prj_${alice}`,
          paddockBaseUrl: "https://paddock.invalid/v1",
        });

        const credentials = yield* Credentials.PaddockCredentials;
        const credential = yield* credentials.forUser(alice);
        const issued = cloud.issued.filter((entry) => entry.userId === alice);
        assert.strictEqual(issued.length, 1);
        assert.strictEqual(Redacted.value(credential.credential), issued[0]?.key);

        const sql = yield* SqlClient.SqlClient;
        const [stored] = yield* sql<{ readonly key_ciphertext: Uint8Array }>`
          SELECT key_ciphertext FROM paddock_credentials WHERE user_id = ${alice}
        `;
        assert.notInclude(Buffer.from(stored?.key_ciphertext ?? []).toString("latin1"), "pdk_sk_");

        const again = yield* signIn(alice);
        assert.strictEqual(again.response.status, 302);
        assert.strictEqual(cloud.issued.filter((entry) => entry.userId === alice).length, 1);
      }),
    );

    it.effect("never moves a bound user to another project", () =>
      Effect.gen(function* () {
        const { cloud } = yield* Fakes;
        const bob = uid("bob");
        const first = yield* signIn(bob);
        assert.strictEqual(first.response.status, 302);
        cloud.projects.set(bob, `prj_other_${bob}`);
        const moved = yield* signIn(bob);
        assert.strictEqual(moved.response.status, 409);
        assert.include(yield* moved.response.text, "set up for another project");
        assert.strictEqual(moved.session, "");
        const me = yield* get("/me", sessionHeader(first.session));
        assert.strictEqual(((yield* me.json) as { projectId: string }).projectId, `prj_${bob}`);
        cloud.projects.delete(bob);
      }),
    );

    it.effect("refuses a callback without the login state it started", () =>
      Effect.gen(function* () {
        const { clerk } = yield* Fakes;
        const started = yield* get("/auth/paddock/start");
        const callback = clerk.approve(started.headers.location ?? "", uid("alice"));
        const response = yield* get(pathOf(callback));
        assert.strictEqual(response.status, 400);
        assert.include(yield* response.text, "expired or was started elsewhere");
      }),
    );

    it.effect("shows the not-open page to accounts cloud-api does not allow", () =>
      Effect.gen(function* () {
        const { response, session } = yield* signIn(uid("denied_mallory"));
        assert.strictEqual(response.status, 403);
        assert.include(yield* response.text, "not open to you yet");
        assert.isUndefined(response.headers.location);
        assert.strictEqual(session, "");
      }),
    );

    it.effect("refuses id tokens with a bad signature, audience or expiry", () =>
      Effect.gen(function* () {
        const { clerk } = yield* Fakes;
        const carol = uid("carol");
        for (const tamper of ["signature", "audience", "expired"] as const) {
          clerk.faults.tamper = tamper;
          const { response, session } = yield* signIn(carol);
          assert.strictEqual(response.status, 502, tamper);
          assert.strictEqual(session, "");
        }
        clerk.faults.tamper = undefined;
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql`SELECT 1 FROM users WHERE user_id = ${carol}`;
        assert.strictEqual(rows.length, 0);
      }),
    );

    it.effect("issues one key when a new user's first sign-ins race", () =>
      Effect.gen(function* () {
        const { cloud } = yield* Fakes;
        const dave = uid("dave");
        const results = yield* Effect.all([signIn(dave), signIn(dave)], { concurrency: 2 });
        assert.deepStrictEqual(
          results.map((result) => result.response.status),
          [302, 302],
        );
        const issued = cloud.issued.filter((entry) => entry.userId === dave);
        assert.strictEqual(issued.length, 1);
        const credentials = yield* Credentials.PaddockCredentials;
        const credential = yield* credentials.forUser(dave);
        assert.strictEqual(Redacted.value(credential.credential), issued[0]?.key);
      }),
    );

    it.effect("sends a user without a binding to the console's bind page", () =>
      Effect.gen(function* () {
        const { cloud } = yield* Fakes;
        const erin = uid("erin");
        const bindUrl = `${CONSOLE_URL}/apps/padcode/bind`;
        const bindingRequired = (bindUrl: unknown) => ({
          status: 409,
          error: { code: "conflict", details: { reason: "binding_required", bindUrl } },
        });
        cloud.refusals.set(erin, bindingRequired(bindUrl));
        const refused = yield* signIn(erin);
        assert.strictEqual(refused.response.status, 302);
        assert.strictEqual(refused.response.headers.location, bindUrl);
        assert.strictEqual(refused.session, "");

        for (const foreign of [
          "https://evil.example/apps/padcode/bind",
          "https://console.paddock.invalid.evil.example/bind",
          "http://console.paddock.invalid/apps/padcode/bind",
          "https://user:pass@console.paddock.invalid/apps/padcode/bind",
          "/apps/padcode/bind",
          "javascript:alert(1)",
          undefined,
          42,
        ]) {
          cloud.refusals.set(erin, bindingRequired(foreign));
          const { response, session } = yield* signIn(erin);
          assert.strictEqual(response.status, 409);
          assert.isUndefined(response.headers.location);
          assert.include(yield* response.text, "Pick a project for Padcode");
          assert.strictEqual(session, "");
        }

        cloud.refusals.delete(erin);
        const bound = yield* signIn(erin);
        assert.strictEqual(bound.response.status, 302);
        assert.strictEqual(bound.response.headers.location, WEB_URL);
        assert.notStrictEqual(bound.session, "");
      }),
    );

    it.effect("answers other refusals with a 502", () =>
      Effect.gen(function* () {
        const { cloud } = yield* Fakes;
        const frank = uid("frank");
        for (const refusal of [
          { status: 409, error: { code: "conflict", details: { reason: "binding_lapsed" } } },
          { status: 503, error: { code: "unavailable" } },
          { status: 403, error: { code: "forbidden" } },
        ]) {
          cloud.refusals.set(frank, refusal);
          const { response, session } = yield* signIn(frank);
          assert.strictEqual(response.status, 502);
          assert.include(yield* response.text, "Paddock could not set up your workspace.");
          assert.strictEqual(session, "");
        }
        cloud.refusals.delete(frank);
      }),
    );

    it.effect("returns an app sign-in only to this host's app callback", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* get("/auth/paddock/start?client=ios")).status, 400);
        assert.strictEqual(
          (yield* get("/auth/paddock/start?client=ios&app_challenge=short")).status,
          400,
        );
        assert.strictEqual((yield* get("/auth/paddock/start?client=tv")).status, 400);
        for (const client of ["ios", "desktop"]) {
          const { location } = yield* appSignIn(uid("gina"), client);
          assert.strictEqual(location.origin, PUBLIC_URL);
          assert.strictEqual(location.pathname, "/auth/app/callback");
          assert.deepStrictEqual([...location.searchParams.keys()], ["code"]);
        }
        const landing = yield* get("/auth/app/callback?code=x");
        assert.strictEqual(landing.status, 200);
        assert.include(yield* landing.text, "Return to Padcode");
        assert.deepStrictEqual(landing.cookies.cookies, []);
      }),
    );

    it.effect("signs the app in with a one-time code bound to its challenge", () =>
      Effect.gen(function* () {
        const henry = uid("henry");
        const exchange = (body: unknown) => post("/auth/app-token", {}, body);
        const first = yield* appSignIn(henry);
        assert.strictEqual((yield* exchange({ code: first.code })).status, 400);
        const wrong = yield* exchange({ code: first.code, code_verifier: "not-the-verifier" });
        assert.strictEqual(wrong.status, 400);
        assert.deepStrictEqual(yield* wrong.json, {
          error: { code: "invalid_grant", message: "The code is invalid or expired" },
        });
        assert.strictEqual(
          (yield* exchange({ code: first.code, code_verifier: first.verifier })).status,
          400,
        );

        const fresh = yield* appSignIn(henry);
        const issued = yield* exchange({ code: fresh.code, code_verifier: fresh.verifier });
        assert.strictEqual(issued.status, 200);
        const token = (yield* issued.json) as {
          access_token: string;
          token_type: string;
          expires_in: number;
        };
        assert.strictEqual(token.token_type, "Bearer");
        assert.strictEqual(token.expires_in, 7 * 24 * 3600);
        assert.strictEqual(
          (yield* exchange({ code: fresh.code, code_verifier: fresh.verifier })).status,
          400,
        );

        const bearer = { authorization: `Bearer ${token.access_token}` };
        const me = yield* get("/me", bearer);
        assert.strictEqual(((yield* me.json) as { userId: string }).userId, henry);
        assert.strictEqual(
          (yield* post("/test/whoami", { ...bearer, origin: "https://evil.example" })).status,
          200,
        );
        const loggedOut = yield* post("/auth/logout", { ...bearer, origin: "app://padcode" });
        assert.strictEqual(loggedOut.status, 204);
        assert.strictEqual((yield* get("/me", bearer)).status, 401);
      }),
    );

    it.effect("ends a web session on sign-out, refusing cross-origin posts", () =>
      Effect.gen(function* () {
        const { session } = yield* signIn(uid("ivy"));
        const crossSite = yield* post("/auth/logout", {
          ...sessionHeader(session),
          origin: "https://evil.example",
        });
        assert.strictEqual(crossSite.status, 403);
        assert.strictEqual((yield* get("/me", sessionHeader(session))).status, 200);
        const signedOut = yield* post("/auth/logout", {
          ...sessionHeader(session),
          origin: WEB_ORIGIN,
        });
        assert.strictEqual(signedOut.status, 204);
        assert.strictEqual(cookie(signedOut, "padcode_session")?.value, "");
        assert.strictEqual(cookie(signedOut, "padcode_signed_in")?.value, "");
        assert.strictEqual((yield* get("/me", sessionHeader(session))).status, 401);
      }),
    );

    it.effect(
      "authenticates routes by cookie or bearer and checks the origin of cookie writes",
      () =>
        Effect.gen(function* () {
          const missing = yield* get("/me");
          assert.strictEqual(missing.status, 401);
          assert.deepStrictEqual(yield* missing.json, {
            error: { code: "unauthenticated", message: "Sign in to continue" },
          });
          assert.strictEqual((yield* get("/me", sessionHeader("forged"))).status, 401);
          assert.strictEqual((yield* get("/me", { authorization: "Bearer forged" })).status, 401);

          const jack = uid("jack");
          const { session } = yield* signIn(jack);
          const crossSite = yield* post("/test/whoami", {
            ...sessionHeader(session),
            origin: "https://evil.example",
          });
          assert.strictEqual(crossSite.status, 403);
          for (const headers of [
            sessionHeader(session),
            { ...sessionHeader(session), origin: WEB_ORIGIN },
          ]) {
            const allowed = yield* post("/test/whoami", headers);
            assert.strictEqual(allowed.status, 200);
            assert.deepStrictEqual(yield* allowed.json, {
              userId: jack,
              email: `${jack}@example.com`,
            });
          }
        }),
    );

    it.effect("serves the Apple app site association as JSON", () =>
      Effect.gen(function* () {
        const response = yield* get("/.well-known/apple-app-site-association");
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.headers["content-type"], "application/json");
        assert.deepStrictEqual(yield* response.json, {
          webcredentials: {
            apps: [
              "2YGR4M5Z3N.dev.paddockai.padcode",
              "2YGR4M5Z3N.dev.paddockai.padcode.preview",
              "2YGR4M5Z3N.dev.paddockai.padcode.dev",
            ],
          },
        });
      }),
    );

    it.effect("refuses expired sessions", () =>
      Effect.gen(function* () {
        const { session } = yield* signIn(uid("kim"));
        assert.strictEqual((yield* get("/me", sessionHeader(session))).status, 200);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE sessions SET expires_at = now() - interval '1 second'
          WHERE token_hash = ${sha256(session)}
        `;
        assert.strictEqual((yield* get("/me", sessionHeader(session))).status, 401);
      }),
    );

    it.effect("has no dev sign-in", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* post("/auth/dev")).status, 404);
      }),
    );
  });
});

describe("dev sign-in", () => {
  it.layer(layerDevApp, { excludeTestServices: true })((it) => {
    it.effect("signs the dev user in to the configured local project", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM users WHERE user_id = ${Credentials.DEV_USER_ID}`;
        const signedIn = yield* post("/auth/dev");
        assert.strictEqual(signedIn.status, 204);
        const session = cookie(signedIn, "padcode_session")?.value ?? "";
        const me = yield* get("/me", sessionHeader(session));
        assert.deepStrictEqual(yield* me.json, {
          userId: Credentials.DEV_USER_ID,
          email: "dev@localhost",
          projectId: "prj_dev_test",
          paddockBaseUrl: "http://127.0.0.1:4100/v1",
        });
        const credentials = yield* Credentials.PaddockCredentials;
        const credential = yield* credentials.forUser(Credentials.DEV_USER_ID);
        assert.strictEqual(Redacted.value(credential.credential), "pdk_sk_dev_static");

        const browser = yield* get("/auth/dev");
        assert.strictEqual(browser.status, 302);
        assert.strictEqual(browser.headers.location, WEB_URL);
        assert.notStrictEqual(cookie(browser, "padcode_session")?.value ?? "", "");
      }),
    );

    it.effect("has no Login with Paddock", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* get("/auth/paddock/start")).status, 404);
      }),
    );
  });

  it.effect("refuses an https public URL", () =>
    Effect.gen(function* () {
      const error = yield* ApiConfig.ApiConfig.useSync((config) => config).pipe(
        Effect.provide(
          ApiConfig.layer.pipe(
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  DATABASE_URL: "postgres://localhost/db",
                  PADCODE_SECRETS_DIR: "/nonexistent",
                  PADCODE_PUBLIC_URL: "https://api.code.paddockai.dev",
                  PADCODE_WEB_URL: "https://code.paddockai.dev",
                  PADCODE_DEV_LOGIN: "1",
                  PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100/v1",
                  PADCODE_DEV_PADDOCK_PROJECT: "prj_dev",
                  PADCODE_DEV_PADDOCK_KEY: "key",
                  PADCODE_VOICE_KEY_SECRET: NodeCrypto.randomBytes(32).toString("hex"),
                }),
              ),
            ),
          ),
        ),
        Effect.flip,
      );
      assert.include(error.message, "PADCODE_DEV_LOGIN");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("session cookies", () => {
  it("are Secure, scoped to the configured domain and cleared with the same scope on https", () => {
    const config = {
      publicUrl: new URL("https://api.code.example"),
      cookieDomain: Option.some("code.example"),
    } as ApiConfig.ApiConfigShape;
    const cookies = Auth.sessionCookies(config);
    assert.strictEqual(cookies.session, "__Secure-padcode_session");
    const scope = { domain: "code.example", path: "/", secure: true, sameSite: "lax" } as const;
    const set = cookies.set(HttpServerResponse.empty(), "token").cookies;
    assert.deepInclude(Option.getOrUndefined(Cookies.get(set, cookies.session))?.options, {
      ...scope,
      httpOnly: true,
    });
    const hint = Option.getOrUndefined(Cookies.get(set, "padcode_signed_in"));
    assert.strictEqual(hint?.value, "1");
    assert.deepInclude(hint?.options, scope);
    assert.notStrictEqual(hint?.options?.httpOnly, true);
    const cleared = cookies.clear(HttpServerResponse.empty()).cookies;
    for (const name of [cookies.session, "padcode_signed_in"]) {
      const cookie = Option.getOrUndefined(Cookies.get(cleared, name));
      assert.strictEqual(cookie?.value, "");
      assert.deepInclude(cookie?.options, scope);
    }
  });
});

describe("auth config", () => {
  const parse = (env: Record<string, string>) =>
    ApiConfig.ApiConfig.useSync((config) => config).pipe(
      Effect.provide(
        ApiConfig.layer.pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                DATABASE_URL: "postgres://localhost/db",
                PADCODE_SECRETS_DIR: "/nonexistent",
                PADCODE_PUBLIC_URL: "https://api.code.example",
                PADCODE_WEB_URL: "https://code.example/",
                CLERK_OAUTH_ISSUER: "https://clerk.example",
                CLERK_OAUTH_CLIENT_ID: "id",
                CLERK_OAUTH_CLIENT_SECRET: "secret",
                CLOUD_API_URL: "https://cloud.example",
                PADDOCK_BASE_URL: "https://paddock.example",
                PADDOCK_CONSOLE_URL: "https://console.example",
                PADCODE_KEY_SECRET: NodeCrypto.randomBytes(32).toString("base64"),
                PADCODE_SESSION_SECRET: NodeCrypto.randomBytes(32).toString("hex"),
                PADCODE_VOICE_KEY_SECRET: NodeCrypto.randomBytes(32).toString("hex"),
                ...env,
              }),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );

  it.effect("allows the web URL's origin and a cookie domain that covers the API host", () =>
    Effect.gen(function* () {
      const config = yield* parse({ PADCODE_COOKIE_DOMAIN: "code.example" });
      assert.deepStrictEqual(config.webOrigins, ["https://code.example"]);
      assert.strictEqual(config.login._tag, "Paddock");
    }),
  );

  it.effect("rejects a cookie domain that does not cover the API host and malformed secrets", () =>
    Effect.gen(function* () {
      const domain = yield* Effect.flip(parse({ PADCODE_COOKIE_DOMAIN: "other.example" }));
      assert.include(domain.message, "PADCODE_COOKIE_DOMAIN");
      const secret = yield* Effect.flip(parse({ PADCODE_KEY_SECRET: "not-a-key" }));
      assert.include(secret.message, "PADCODE_KEY_SECRET");
    }),
  );
});
