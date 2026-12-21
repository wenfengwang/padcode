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
import { ApiError } from "../src/http.ts";
import * as PaddockCalls from "../src/paddock.ts";
import * as Db from "../src/db.ts";
import { sha256 } from "../src/crypto.ts";
import * as Server from "../src/server.ts";
import { fakeClerk, fakeCloudApi, fakeRejectingServer } from "./fakes.ts";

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
    readonly rejecting: Effect.Success<typeof fakeRejectingServer>;
  }
>()("@t3tools/padcode-api/test/auth.test/Fakes") {}

const layerFakes = Layer.effect(Fakes)(
  Effect.gen(function* () {
    return {
      clerk: yield* fakeClerk({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }),
      cloud: yield* fakeCloudApi.pipe(
        Effect.tap((cloud) =>
          Effect.sync(() => {
            cloud.state.registeredReturnTo = `${PUBLIC_URL}/auth/paddock/continue`;
          }),
        ),
      ),
      rejecting: yield* fakeRejectingServer,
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
      PADDOCK_BASE_URL: "https://paddock.invalid",
      PADCODE_KEY_SECRET: NodeCrypto.randomBytes(32).toString("hex"),
      PADCODE_SESSION_SECRET: NodeCrypto.randomBytes(32).toString("base64"),
    });
  }),
).pipe(Layer.provideMerge(layerFakes), Layer.provide(NodeServices.layer));

const layerDevApp = layerApp({
  PADCODE_DEV_LOGIN: "1",
  PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100",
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

const grantHeader = (response: HttpClientResponse.HttpClientResponse) => ({
  cookie: `padcode_grant=${cookie(response, "padcode_grant")?.value ?? ""}`,
});

const accessToken = Effect.fn("accessToken")(function* (userId: string) {
  const credentials = yield* Credentials.PaddockCredentials;
  const credential = yield* credentials.forUser(userId);
  return yield* Effect.promise(() => credential.credential());
});

const signedOutAt = Effect.fn("signedOutAt")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly signed_out_at: Date | null }>`
    SELECT signed_out_at FROM users WHERE user_id = ${userId}
  `;
  return row?.signed_out_at ?? null;
});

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
    it.effect("carries only a trusted web invitation through login and the first grant", () =>
      Effect.gen(function* () {
        const { clerk, cloud } = yield* Fakes;
        const token = `inv_${"a".repeat(43)}`;
        const form = `token=${token}`;
        const start = (
          body: string,
          origin = WEB_ORIGIN,
          type = "application/x-www-form-urlencoded",
        ) =>
          execute(
            HttpClientRequest.post("/auth/paddock/start").pipe(
              HttpClientRequest.setHeader("origin", origin),
              HttpClientRequest.bodyText(body, type),
            ),
          );
        for (const invalid of [
          "",
          "token=invalid",
          `${form}&${form}`,
          `${form}&next=/`,
          form.repeat(20),
        ]) {
          assert.strictEqual((yield* start(invalid)).status, 400);
        }
        assert.strictEqual((yield* start(form, "https://elsewhere.invalid")).status, 403);
        assert.strictEqual((yield* start(form, "")).status, 403);
        assert.strictEqual((yield* start(form, WEB_ORIGIN, "text/plain")).status, 400);
        const user = uid("invitee");
        cloud.state.grantUrl = `${CONSOLE_URL}/apps/padcode/authorize`;
        cloud.grants.set(user, null);
        const started = yield* start(form);
        assert.strictEqual(started.status, 303);
        assert.notInclude(started.headers.location ?? "", token);
        const login = cookie(started, "padcode_login");
        assert.isTrue(login?.options?.httpOnly);
        const callback = clerk.approve(started.headers.location ?? "", user);
        const pending = yield* get(pathOf(callback), { cookie: `padcode_login=${login?.value}` });
        assert.strictEqual(pending.status, 302);
        assert.notInclude(pending.headers.location ?? "", token);
        assert.strictEqual(cloud.state.returnTo, `${PUBLIC_URL}/auth/paddock/continue`);
        cloud.grants.set(user, `prj_${user}`);
        const granted = yield* get("/auth/paddock/continue", grantHeader(pending));
        assert.strictEqual(granted.headers.location, `${WEB_URL}/join#${token}`);
        assert.isDefined(cookie(granted, "padcode_session"));
      }),
    );

    it.effect("signs a web user in, binds their granted project and stores their tokens", () =>
      Effect.gen(function* () {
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
          paddockBaseUrl: "https://paddock.invalid",
        });

        assert.match(yield* accessToken(alice), new RegExp(`^clerk-access:${alice}:\\d+$`));
        const credential = yield* (yield* Credentials.PaddockCredentials).forUser(alice);
        assert.strictEqual(yield* credential.grantId!, `grt_${alice}`);
        const sql = yield* SqlClient.SqlClient;
        const [stored] = yield* sql<{
          readonly access_ciphertext: Uint8Array;
          readonly refresh_ciphertext: Uint8Array;
        }>`
          SELECT access_ciphertext, refresh_ciphertext FROM paddock_tokens WHERE user_id = ${alice}
        `;
        for (const ciphertext of [stored?.access_ciphertext, stored?.refresh_ciphertext]) {
          assert.isAbove(ciphertext?.length ?? 0, 0);
          assert.notInclude(Buffer.from(ciphertext ?? []).toString("latin1"), "clerk-");
        }

        const again = yield* signIn(alice);
        assert.strictEqual(again.response.status, 302);
      }),
    );

    it.effect("refuses a sign-in that brings no refresh token", () =>
      Effect.gen(function* () {
        const { clerk } = yield* Fakes;
        clerk.faults.noRefreshToken = true;
        const { response, session } = yield* signIn(uid("olga"));
        clerk.faults.noRefreshToken = false;
        assert.strictEqual(response.status, 502);
        assert.strictEqual(session, "");
      }),
    );

    it.effect("never moves a bound user to another project", () =>
      Effect.gen(function* () {
        const { cloud } = yield* Fakes;
        const bob = uid("bob");
        const first = yield* signIn(bob);
        assert.strictEqual(first.response.status, 302);
        cloud.grants.set(bob, `prj_other_${bob}`);
        const moved = yield* signIn(bob);
        assert.strictEqual(moved.response.status, 409);
        assert.include(yield* moved.response.text, "set up for another project");
        assert.strictEqual(moved.session, "");
        const me = yield* get("/me", sessionHeader(first.session));
        assert.strictEqual(((yield* me.json) as { projectId: string }).projectId, `prj_${bob}`);
        cloud.grants.delete(bob);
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

    it.effect("shows the not-open page when cloud-api forbids the account", () =>
      Effect.gen(function* () {
        const { cloud } = yield* Fakes;
        const mallory = uid("mallory");
        cloud.refusals.set(mallory, {
          status: 403,
          error: { code: "forbidden", details: { reason: "not_allowed" } },
        });
        const { response, session } = yield* signIn(mallory);
        cloud.refusals.delete(mallory);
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

    it.effect("binds a new user once when their first sign-ins race", () =>
      Effect.gen(function* () {
        const dave = uid("dave");
        const results = yield* Effect.all([signIn(dave), signIn(dave)], { concurrency: 2 });
        assert.deepStrictEqual(
          results.map((result) => result.response.status),
          [302, 302],
        );
        assert.match(yield* accessToken(dave), new RegExp(`^clerk-access:${dave}:`));
      }),
    );

    it.effect(
      "redirects a user without a grant to the console with the return URL, then continues",
      () =>
        Effect.gen(function* () {
          const { cloud } = yield* Fakes;
          const erin = uid("erin");
          const grantUrl = `${CONSOLE_URL}/apps/padcode/authorize`;
          cloud.state.grantUrl = grantUrl;
          cloud.grants.set(erin, null);
          const pending = yield* signIn(erin);
          const continueUrl = `${PUBLIC_URL}/auth/paddock/continue`;
          assert.strictEqual(cloud.state.returnTo, continueUrl);
          assert.strictEqual(pending.response.status, 302);
          assert.strictEqual(pending.session, "");
          assert.strictEqual(
            pending.response.headers.location,
            `${grantUrl}?${new URLSearchParams({ return_to: continueUrl })}`,
          );
          const grantCookie = cookie(pending.response, "padcode_grant");
          assert.deepInclude(grantCookie?.options, {
            path: "/auth/paddock",
            httpOnly: true,
            sameSite: "lax",
          });
          assert.notInclude(
            Buffer.from(grantCookie?.value ?? "", "base64url").toString("latin1"),
            "clerk-",
          );

          const early = yield* get("/auth/paddock/continue", grantHeader(pending.response));
          assert.strictEqual(early.status, 200);
          const earlyPage = yield* early.text;
          assert.include(earlyPage, "Pick a project for Padcode");
          assert.include(
            earlyPage,
            `href="${pending.response.headers.location}"`.replaceAll("&", "&amp;"),
          );

          cloud.grants.set(erin, `prj_${erin}`);
          const granted = yield* get("/auth/paddock/continue", grantHeader(pending.response));
          assert.strictEqual(granted.status, 302);
          assert.strictEqual(granted.headers.location, WEB_URL);
          assert.strictEqual(cookie(granted, "padcode_grant")?.value, "");
          const session = cookie(granted, "padcode_session")?.value ?? "";
          const me = yield* get("/me", sessionHeader(session));
          assert.strictEqual(((yield* me.json) as { projectId: string }).projectId, `prj_${erin}`);

          assert.strictEqual((yield* get("/auth/paddock/continue")).status, 400);
          assert.strictEqual(
            (yield* get("/auth/paddock/continue", { cookie: "padcode_grant=forged" })).status,
            400,
          );

          const gus = uid("gus");
          cloud.grants.set(gus, null);
          for (const foreign of [
            "https://evil.example/apps/padcode/authorize",
            "https://console.paddock.invalid.evil.example/authorize",
            "http://console.paddock.invalid/apps/padcode/authorize",
            "https://user:pass@console.paddock.invalid/apps/padcode/authorize",
            "javascript:alert(1)",
            42,
          ]) {
            cloud.state.grantUrl = foreign;
            const { response, session } = yield* signIn(gus);
            assert.strictEqual(response.status, 200);
            const text = yield* response.text;
            assert.include(text, "Pick a project for Padcode");
            assert.include(text, `href="${PUBLIC_URL}/auth/paddock/continue"`);
            assert.notInclude(text, String(foreign));
            assert.strictEqual(session, "");
          }
          cloud.state.grantUrl = grantUrl;
        }),
    );

    it.effect("continues an app sign-in after the grant to the app callback", () =>
      Effect.gen(function* () {
        const { clerk, cloud } = yield* Fakes;
        const paula = uid("paula");
        cloud.grants.set(paula, null);
        const verifier = NodeCrypto.randomBytes(32).toString("base64url");
        const challenge = NodeCrypto.createHash("sha256").update(verifier).digest("base64url");
        const started = yield* get(`/auth/paddock/start?client=ios&app_challenge=${challenge}`);
        const login = cookie(started, "padcode_login");
        const callback = clerk.approve(started.headers.location ?? "", paula);
        const pending = yield* get(pathOf(callback), { cookie: `padcode_login=${login?.value}` });
        assert.strictEqual(pending.status, 302);
        cloud.grants.set(paula, `prj_${paula}`);
        const granted = yield* get("/auth/paddock/continue", grantHeader(pending));
        assert.strictEqual(granted.status, 302);
        const location = new URL(granted.headers.location ?? "");
        assert.strictEqual(location.pathname, "/auth/app/callback");
        const issued = yield* post(
          "/auth/app-token",
          {},
          { code: location.searchParams.get("code"), code_verifier: verifier },
        );
        assert.strictEqual(issued.status, 200);
      }),
    );

    it.effect("answers other refusals with a 502", () =>
      Effect.gen(function* () {
        const { cloud } = yield* Fakes;
        const frank = uid("frank");
        for (const refusal of [
          { status: 409, error: { code: "conflict", details: { reason: "binding_lapsed" } } },
          { status: 503, error: { code: "unavailable" } },
          { status: 401, error: { code: "unauthenticated", details: { reason: "expired" } } },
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

    it.effect("refreshes an access token before it expires, once across concurrent callers", () =>
      Effect.gen(function* () {
        const { clerk } = yield* Fakes;
        const kate = uid("kate");
        assert.strictEqual((yield* signIn(kate)).response.status, 302);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE paddock_tokens SET access_expires_at = now() + interval '1 minute'
          WHERE user_id = ${kate}
        `;
        clerk.faults.refreshDelayMs = 200;
        const tokens = yield* Effect.all([accessToken(kate), accessToken(kate)], {
          concurrency: 2,
        });
        clerk.faults.refreshDelayMs = 0;
        assert.strictEqual(clerk.refreshed.filter((user) => user === kate).length, 1);
        assert.strictEqual(tokens[0], tokens[1]);
        assert.strictEqual(yield* accessToken(kate), tokens[0]);
        assert.strictEqual(clerk.refreshed.filter((user) => user === kate).length, 1);
        const [row] = yield* sql<{ readonly later: boolean }>`
          SELECT access_expires_at > now() + interval '30 minutes' AS later
          FROM paddock_tokens WHERE user_id = ${kate}
        `;
        assert.isTrue(row?.later);
      }),
    );

    it.effect("signs the user out everywhere when Clerk refuses the refresh token", () =>
      Effect.gen(function* () {
        const { clerk } = yield* Fakes;
        const mia = uid("mia");
        const { session } = yield* signIn(mia);
        const app = yield* appSignIn(mia);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE paddock_tokens SET access_expires_at = now() WHERE user_id = ${mia}
        `;
        clerk.revoke(mia);
        const credentials = yield* Credentials.PaddockCredentials;
        const refused = yield* Effect.flip(credentials.forUser(mia));
        assert.strictEqual(refused.code, "no_paddock_credential");
        assert.strictEqual((yield* get("/me", sessionHeader(session))).status, 401);
        const exchanged = yield* post(
          "/auth/app-token",
          {},
          { code: app.code, code_verifier: app.verifier },
        );
        assert.strictEqual(exchanged.status, 400);
        assert.lengthOf(yield* sql`SELECT 1 FROM paddock_tokens WHERE user_id = ${mia}`, 0);
        assert.isNotNull(yield* signedOutAt(mia));

        const back = yield* signIn(mia);
        assert.strictEqual(back.response.status, 302);
        assert.isNull(yield* signedOutAt(mia));
        assert.strictEqual((yield* get("/me", sessionHeader(back.session))).status, 200);
      }),
    );

    it.effect("signs the user out when Paddock refuses them and their grant is gone or moved", () =>
      Effect.gen(function* () {
        const { clerk, cloud, rejecting } = yield* Fakes;
        const credentials = yield* Credentials.PaddockCredentials;
        const nora = uid("nora");
        const owen = uid("owen");
        const pia = uid("pia");
        const quinn = uid("quinn");
        const sessions = new Map<string, string>();
        for (const user of [nora, owen, pia, quinn]) {
          sessions.set(user, (yield* signIn(user)).session);
        }
        const refuse = Effect.fn("refuse")(function* (userId: string, status: number) {
          rejecting.state.status = status;
          const credential = yield* credentials.forUser(userId);
          const client = Credentials.paddockClient({
            ...credential,
            baseUrl: `${rejecting.url}`,
          });
          const refused = yield* Effect.promise(() =>
            client
              .project(credential.projectId)
              .agents.list()
              .all()
              .then(
                () => undefined,
                (error: unknown) => error,
              ),
          );
          return refused as { readonly status?: number; readonly code?: string } | undefined;
        });
        const me = (userId: string) =>
          get("/me", sessionHeader(sessions.get(userId) ?? "")).pipe(
            Effect.map((response) => response.status),
          );

        assert.strictEqual((yield* refuse(owen, 401))?.status, 401);
        assert.include(clerk.refreshed, owen);
        assert.strictEqual(yield* me(owen), 200);
        assert.isNull(yield* signedOutAt(owen));

        cloud.refusals.set(pia, { status: 401, error: { code: "unauthenticated", details: {} } });
        assert.strictEqual((yield* refuse(pia, 401))?.status, 401);
        cloud.refusals.delete(pia);
        assert.include(clerk.refreshed, pia);
        assert.strictEqual(yield* me(pia), 200);
        assert.isNull(yield* signedOutAt(pia));

        cloud.grants.set(nora, null);
        assert.strictEqual((yield* refuse(nora, 401))?.code, "no_paddock_credential");
        assert.strictEqual(yield* me(nora), 401);
        assert.isNotNull(yield* signedOutAt(nora));
        cloud.grants.delete(nora);

        cloud.grants.set(quinn, `prj_other_${quinn}`);
        assert.strictEqual((yield* refuse(quinn, 403))?.status, 403);
        assert.strictEqual(yield* me(quinn), 401);
        assert.isNotNull(yield* signedOutAt(quinn));
        cloud.grants.delete(quinn);

        const rita = uid("rita");
        sessions.set(rita, (yield* signIn(rita)).session);
        const refreshes = () => clerk.refreshed.filter((user) => user === rita).length;
        const ritaCredential = yield* credentials.forUser(rita);
        yield* Effect.promise(() => ritaCredential.renew!("no-longer-current"));
        assert.strictEqual(refreshes(), 0);
        yield* Effect.all([refuse(rita, 401), refuse(rita, 401), refuse(rita, 401)], {
          concurrency: 3,
        });
        assert.strictEqual(refreshes(), 1);
        assert.strictEqual(yield* me(rita), 200);

        const passed = yield* PaddockCalls.call(() =>
          Promise.reject(
            new ApiError({ status: 409, code: "no_paddock_credential", message: "Sign in again" }),
          ),
        ).pipe(Effect.flip);
        assert.deepStrictEqual([passed.status, passed.code], [409, "no_paddock_credential"]);
      }),
    );

    it.effect("shows an error page when cloud-api does not list the return URL", () =>
      Effect.gen(function* () {
        const { cloud } = yield* Fakes;
        const sam = uid("sam");
        cloud.grants.set(sam, null);
        cloud.state.registeredReturnTo = "https://api.elsewhere.invalid/auth/paddock/continue";
        const { response, session } = yield* signIn(sam);
        cloud.state.registeredReturnTo = `${PUBLIC_URL}/auth/paddock/continue`;
        assert.strictEqual(response.status, 502);
        assert.strictEqual(session, "");
        assert.include(yield* response.text, "Paddock could not set up your workspace.");
      }),
    );

    it.effect("returns an app sign-in only to this host's app callback", () =>
      Effect.gen(function* () {
        for (const client of ["ios", "android"]) {
          assert.strictEqual((yield* get(`/auth/paddock/start?client=${client}`)).status, 400);
        }
        assert.strictEqual(
          (yield* get("/auth/paddock/start?client=ios&app_challenge=short")).status,
          400,
        );
        assert.strictEqual((yield* get("/auth/paddock/start?client=tv")).status, 400);
        for (const client of ["ios", "android", "desktop"]) {
          const { location, code, verifier } = yield* appSignIn(uid("gina"), client);
          assert.strictEqual(location.origin, PUBLIC_URL);
          assert.strictEqual(location.pathname, "/auth/app/callback");
          assert.deepStrictEqual([...location.searchParams.keys()], ["code"]);
          const issued = yield* post("/auth/app-token", {}, { code, code_verifier: verifier });
          assert.strictEqual(issued.status, 200);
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

    it.effect("serves the Apple and Android app associations as JSON", () =>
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

        const assetLinks = yield* get("/.well-known/assetlinks.json");
        assert.strictEqual(assetLinks.status, 200);
        assert.strictEqual(assetLinks.headers["content-type"], "application/json");
        assert.deepStrictEqual(yield* assetLinks.json, [
          {
            relation: ["delegate_permission/common.handle_all_urls"],
            target: {
              namespace: "android_app",
              package_name: "dev.paddockai.padcode",
              sha256_cert_fingerprints: [
                "7B:B4:44:8F:24:48:EE:ED:87:77:ED:62:42:D3:FD:24:92:F7:04:91:3C:98:15:FB:7E:B2:4C:74:71:BE:7A:86",
              ],
            },
          },
        ]);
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
          paddockBaseUrl: "http://127.0.0.1:4100",
        });
        assert.strictEqual(yield* accessToken(Credentials.DEV_USER_ID), "pdk_sk_dev_static");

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
                  PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100",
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
