import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "./auth.ts";
import {
  ApiConfig,
  type ApiConfigShape,
  type DevLoginConfig,
  type PaddockLoginConfig,
} from "./config.ts";
import { ServerInviteRequest } from "./contract/servers.ts";
import * as Credentials from "./credentials.ts";
import {
  deriveKey,
  openJson,
  pkceChallenge,
  randomToken,
  sealJson,
  timingSafeEqualStrings,
} from "./crypto.ts";
import { ApiError } from "./http.ts";
import * as OAuth from "./oauth.ts";
import * as Pages from "./pages.ts";
import * as Store from "./store.ts";

const LOGIN_TTL = Duration.minutes(10);
const GRANT_TTL = Duration.minutes(30);
const LOGIN_COOKIE_PATH = "/auth/paddock";
const APP_CALLBACK_PATH = "/auth/app/callback";
const DEV_EMAIL = "dev@localhost";
const SIGN_IN_LOCK = 2_001;

const APPLE_APP_SITE_ASSOCIATION = {
  webcredentials: {
    apps: [
      "2YGR4M5Z3N.dev.paddockai.padcode",
      "2YGR4M5Z3N.dev.paddockai.padcode.preview",
      "2YGR4M5Z3N.dev.paddockai.padcode.dev",
    ],
  },
};

// Unlike the Apple association, Android trusts only the release build's signing certificate.
const ANDROID_ASSET_LINKS = [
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
];

const isInviteToken = Schema.is(ServerInviteRequest.fields.token);
const webClient = {
  client: Schema.Literal("web"),
  invite: Schema.optionalKey(ServerInviteRequest.fields.token),
};
const appClient = Schema.Literals(["ios", "android", "desktop"]);
const isAppClient = Schema.is(appClient);
const LoginState = Schema.Union([
  Schema.Struct({ ...webClient, state: Schema.String, verifier: Schema.String }),
  Schema.Struct({
    client: appClient,
    state: Schema.String,
    verifier: Schema.String,
    appChallenge: Schema.String,
  }),
]);
type LoginState = typeof LoginState.Type;
const decodeLoginState = Schema.decodeUnknownOption(LoginState);

const AppClient = Schema.Union([
  Schema.Struct(webClient),
  Schema.Struct({ client: appClient, appChallenge: Schema.String }),
]);
type AppClient = typeof AppClient.Type;

const PendingGrant = Schema.Struct({
  app: AppClient,
  userId: Schema.String,
  email: Schema.NullOr(Schema.String),
  deadline: Schema.Number,
  tokens: Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.String,
    expiresAt: Schema.Number,
  }),
});
type PendingGrant = typeof PendingGrant.Type;
const decodePendingGrant = Schema.decodeUnknownOption(PendingGrant);

const AppTokenRequest = Schema.Struct({ code: Schema.String, code_verifier: Schema.String });

const noStore = { "cache-control": "no-store" };

const htmlPage = (body: string, status: number) =>
  HttpServerResponse.text(body, {
    status,
    contentType: "text/html; charset=utf-8",
    headers: noStore,
  });

const searchParam = (params: HttpServerRequest.ParsedSearchParams["Service"], name: string) => {
  const value = params[name];
  return typeof value === "string" ? value : undefined;
};

const layerAppleAppSiteAssociation = HttpRouter.add(
  "GET",
  "/.well-known/apple-app-site-association",
  HttpServerResponse.jsonUnsafe(APPLE_APP_SITE_ASSOCIATION),
);

const layerAndroidAssetLinks = HttpRouter.add(
  "GET",
  "/.well-known/assetlinks.json",
  HttpServerResponse.jsonUnsafe(ANDROID_ASSET_LINKS),
);

const layerAppCallback = HttpRouter.add(
  "GET",
  APP_CALLBACK_PATH,
  Effect.succeed(htmlPage(Pages.appCallbackPage(), 200)),
);

const layerMe = HttpRouter.add(
  "GET",
  "/me",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const credentials = yield* Credentials.PaddockCredentials;
    const credential = yield* credentials.forUser(user.userId);
    return HttpServerResponse.jsonUnsafe(
      {
        userId: user.userId,
        email: user.email,
        projectId: credential.projectId,
        paddockBaseUrl: credential.baseUrl,
      },
      { headers: noStore },
    );
  }),
).pipe(Layer.provide(Auth.layerMiddleware));

const layerAppToken = HttpRouter.add(
  "POST",
  "/auth/app-token",
  Effect.gen(function* () {
    const input = yield* HttpServerRequest.schemaBodyJson(AppTokenRequest).pipe(
      Effect.mapError(
        () =>
          new ApiError({
            status: 400,
            code: "invalid_request",
            message: "code and code_verifier are required",
          }),
      ),
    );
    const taken = yield* Store.takeAppCode(input.code);
    if (
      taken === undefined ||
      !timingSafeEqualStrings(pkceChallenge(input.code_verifier), taken.appChallenge)
    ) {
      return yield* new ApiError({
        status: 400,
        code: "invalid_grant",
        message: "The code is invalid or expired",
      });
    }
    const token = yield* Store.createSession({ userId: taken.userId, kind: "app" });
    return HttpServerResponse.jsonUnsafe(
      {
        access_token: token,
        token_type: "Bearer",
        expires_in: Duration.toSeconds(Store.SESSION_TTL),
      },
      { headers: noStore },
    );
  }),
);

const layerLogout = HttpRouter.add(
  "POST",
  "/auth/logout",
  Effect.gen(function* () {
    const config = yield* ApiConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const credential = Auth.requestCredential(config, request);
    if (credential?.source === "cookie" && !Auth.fromAllowedOrigin(config, request)) {
      return yield* new ApiError({
        status: 403,
        code: "forbidden_origin",
        message: "Cross-origin sign-out is not allowed",
      });
    }
    if (credential !== undefined) yield* Store.revokeSession(credential.token);
    return Auth.sessionCookies(config).clear(HttpServerResponse.empty({ status: 204 }));
  }),
);

const layerPaddockLogin = Effect.fn("layerPaddockLogin")(function* (
  config: ApiConfigShape,
  login: PaddockLoginConfig,
) {
  const paddockLogin = yield* OAuth.make(login);
  const secure = config.publicUrl.protocol === "https:";
  const loginCookie = secure ? "__Secure-padcode_login" : "padcode_login";
  const grantCookie = secure ? "__Secure-padcode_grant" : "padcode_grant";
  const loginCookieOptions = {
    path: LOGIN_COOKIE_PATH,
    httpOnly: true,
    sameSite: "lax",
    secure,
  } as const;
  const loginKey = deriveKey(Redacted.value(login.sessionSecret), "padcode-login-state");
  const redirectUri = new URL("/auth/paddock/callback", config.publicUrl).toString();
  const continueUrl = new URL("/auth/paddock/continue", config.publicUrl);
  const cookies = Auth.sessionCookies(config);

  const consoleLocation = (raw: string | undefined) => {
    if (raw === undefined || !URL.canParse(raw)) return undefined;
    const url = new URL(raw);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === login.consoleUrl.origin &&
      url.username === "" &&
      url.password === ""
      ? url.toString()
      : undefined;
  };

  const complete = Effect.fn("PaddockLogin.complete")(function* (
    pending: PendingGrant,
    returned: boolean,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const clearGrant = HttpServerResponse.expireCookieUnsafe(grantCookie, loginCookieOptions);
    const page = (body: string, status: number) => clearGrant(htmlPage(body, status));
    const lookup = yield* paddockLogin.grant(pending.tokens.accessToken, continueUrl).pipe(
      Effect.tapError((error) => Effect.logWarning("cloud-api grant lookup failed", error.message)),
      Effect.option,
    );
    if (Option.isNone(lookup)) {
      return htmlPage(
        Pages.errorPage("Paddock could not set up your workspace.", config.webUrl),
        502,
      );
    }
    const grant = lookup.value;

    if (grant._tag === "GrantRequired") {
      const location = consoleLocation(grant.grantUrl);
      const now = yield* Clock.currentTimeMillis;
      const sealed = sealJson(loginKey, pending, pending.deadline, "grant");
      const setGrant = HttpServerResponse.setCookieUnsafe(grantCookie, sealed, {
        ...loginCookieOptions,
        maxAge: Duration.millis(Math.max(0, pending.deadline - now)),
      });
      if (location === undefined) {
        yield* Effect.logWarning("grant URL is not on the console", {
          userId: pending.userId,
          grantUrl: grant.grantUrl,
        });
      } else if (!returned) {
        return setGrant(HttpServerResponse.redirect(location, { headers: noStore }));
      }
      return setGrant(
        htmlPage(
          Pages.grantRequiredPage(
            location === undefined ? undefined : new URL(location),
            continueUrl,
          ),
          200,
        ),
      );
    }
    if (grant._tag === "Refused" && grant.code === "return_to_unregistered") {
      yield* Effect.logError("cloud-api does not list this return URL for padcode", {
        code: grant.code,
        returnTo: continueUrl.toString(),
      });
      return page(Pages.errorPage("Paddock could not set up your workspace.", config.webUrl), 502);
    }
    if (grant._tag === "Refused") {
      yield* Effect.logInfo("sign-in refused", {
        userId: pending.userId,
        status: grant.status,
        code: grant.code,
      });
      if (grant.status === 403) return page(Pages.notAllowedPage(config.webUrl), 403);
      return page(Pages.errorPage("Paddock could not set up your workspace.", config.webUrl), 502);
    }

    const bound = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SELECT pg_advisory_xact_lock(${SIGN_IN_LOCK}, hashtext(${pending.userId}))`;
          const bound = yield* Store.bindUser({
            userId: pending.userId,
            email: pending.email,
            projectId: grant.projectId,
          });
          if (bound) yield* Credentials.storeTokens(login, pending.userId, pending.tokens);
          return bound;
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (error) =>
            Effect.logError("sign-in could not be stored", error).pipe(Effect.as(undefined)),
        }),
      );
    if (bound === undefined) {
      return page(Pages.errorPage("Paddock could not set up your workspace.", config.webUrl), 502);
    }
    if (!bound) {
      yield* Effect.logInfo("sign-in refused", {
        userId: pending.userId,
        code: "project_mismatch",
      });
      return page(Pages.projectMismatchPage(config.webUrl), 409);
    }

    if (pending.app.client !== "web") {
      const appCode = yield* Store.createAppCode({
        userId: pending.userId,
        appChallenge: pending.app.appChallenge,
      });
      const location = new URL(APP_CALLBACK_PATH, config.publicUrl);
      location.searchParams.set("code", appCode);
      return clearGrant(HttpServerResponse.redirect(location, { headers: noStore }));
    }
    const token = yield* Store.createSession({ userId: pending.userId, kind: "web" });
    yield* Effect.logInfo("signed in", { userId: pending.userId });
    const destination =
      pending.app.invite === undefined
        ? config.webUrl
        : new URL(`join#${pending.app.invite}`, `${config.webUrl.href.replace(/\/$/, "")}/`);
    return clearGrant(
      cookies.set(HttpServerResponse.redirect(destination, { headers: noStore }), token),
    );
  });

  const start = Effect.gen(function* () {
    const params = yield* HttpServerRequest.ParsedSearchParams;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const client = searchParam(params, "client") ?? "web";
    const secrets = { state: randomToken(), verifier: randomToken(48) };
    let state: LoginState;
    if (request.method === "POST") {
      if (request.headers.origin !== config.webUrl.origin) {
        return htmlPage(Pages.errorPage("Unknown sign-in origin.", config.webUrl), 403);
      }
      const invalid = () => htmlPage(Pages.errorPage("Invalid invitation.", config.webUrl), 400);
      if (
        Object.keys(params).length !== 0 ||
        request.headers["content-type"] !== "application/x-www-form-urlencoded"
      )
        return invalid();
      // A base64url token needs no form escaping. Accept exactly one field, never a return URL.
      const body = yield* request.text.pipe(
        Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(53)),
        Effect.orElseSucceed(() => ""),
      );
      const invite = body.slice("token=".length);
      if (!body.startsWith("token=") || !isInviteToken(invite)) return invalid();
      state = { ...secrets, client: "web", invite };
    } else if (client === "web") {
      state = { ...secrets, client };
    } else if (isAppClient(client)) {
      const appChallenge = searchParam(params, "app_challenge");
      if (appChallenge === undefined || !/^[A-Za-z0-9_-]{43}$/.test(appChallenge)) {
        return htmlPage(
          Pages.errorPage("The app sent an invalid sign-in request.", config.webUrl),
          400,
        );
      }
      state = { ...secrets, client, appChallenge };
    } else {
      return htmlPage(Pages.errorPage("Unknown sign-in client.", config.webUrl), 400);
    }
    const now = yield* Clock.currentTimeMillis;
    const sealed = sealJson(loginKey, state, now + Duration.toMillis(LOGIN_TTL), "login");
    return HttpServerResponse.redirect(
      paddockLogin.authorizeUrl({
        state: state.state,
        codeChallenge: pkceChallenge(state.verifier),
        redirectUri,
      }),
      { status: request.method === "POST" ? 303 : 302, headers: noStore },
    ).pipe(
      HttpServerResponse.setCookieUnsafe(loginCookie, sealed, {
        ...loginCookieOptions,
        maxAge: LOGIN_TTL,
      }),
    );
  });

  const callback = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpServerRequest.ParsedSearchParams;
    const clearLogin = HttpServerResponse.expireCookieUnsafe(loginCookie, loginCookieOptions);
    const page = (body: string, status: number) => clearLogin(htmlPage(body, status));
    const fail = (status: number, message: string) =>
      page(Pages.errorPage(message, config.webUrl), status);

    const sealed = request.cookies[loginCookie];
    const now = yield* Clock.currentTimeMillis;
    const pending = Option.getOrUndefined(
      decodeLoginState(sealed ? openJson(loginKey, sealed, "login", now) : undefined),
    );
    const state = searchParam(params, "state");
    if (
      pending === undefined ||
      state === undefined ||
      !timingSafeEqualStrings(state, pending.state)
    ) {
      return fail(400, "The sign-in expired or was started elsewhere. Please try again.");
    }
    if (searchParam(params, "error") !== undefined) return fail(400, "Sign-in was cancelled.");
    const code = searchParam(params, "code");
    if (code === undefined) return fail(400, "The sign-in response had no code.");

    const exchanged = yield* paddockLogin
      .exchangeCode({ code, codeVerifier: pending.verifier, redirectUri })
      .pipe(
        Effect.tapError((error) => Effect.logWarning("oauth exchange failed", error.message)),
        Effect.option,
      );
    if (Option.isNone(exchanged)) return fail(502, "Paddock did not confirm the sign-in.");
    const app: AppClient =
      pending.client === "web"
        ? { client: "web", ...(pending.invite === undefined ? {} : { invite: pending.invite }) }
        : { client: pending.client, appChallenge: pending.appChallenge };
    const response = yield* complete(
      { app, ...exchanged.value, deadline: now + Duration.toMillis(GRANT_TTL) },
      false,
    );
    return clearLogin(response);
  });

  const resume = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const sealed = request.cookies[grantCookie];
    const now = yield* Clock.currentTimeMillis;
    const pending = Option.getOrUndefined(
      decodePendingGrant(sealed ? openJson(loginKey, sealed, "grant", now) : undefined),
    );
    if (pending === undefined) {
      return htmlPage(
        Pages.errorPage("The sign-in expired. Please sign in again.", config.webUrl),
        400,
      ).pipe(HttpServerResponse.expireCookieUnsafe(grantCookie, loginCookieOptions));
    }
    return yield* complete(pending, true);
  });

  return Layer.mergeAll(
    HttpRouter.add("GET", "/auth/paddock/start", start),
    HttpRouter.add("POST", "/auth/paddock/start", start),
    HttpRouter.add("GET", "/auth/paddock/callback", callback),
    HttpRouter.add("GET", "/auth/paddock/continue", resume),
    layerAppCallback,
  );
});

const layerDevLogin = (config: ApiConfigShape, login: DevLoginConfig) => {
  const cookies = Auth.sessionCookies(config);
  const signIn = Effect.gen(function* () {
    const bound = yield* Store.bindUser({
      userId: Credentials.DEV_USER_ID,
      email: DEV_EMAIL,
      projectId: login.projectId,
    });
    if (!bound) {
      return yield* new ApiError({
        status: 409,
        code: "project_mismatch",
        message: "The dev user is bound to a different project than PADCODE_DEV_PADDOCK_PROJECT",
      });
    }
    return yield* Store.createSession({ userId: Credentials.DEV_USER_ID, kind: "web" });
  });
  return Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/auth/dev",
      Effect.map(signIn, (token) =>
        cookies.set(HttpServerResponse.redirect(config.webUrl, { headers: noStore }), token),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/auth/dev",
      Effect.map(signIn, (token) => cookies.set(HttpServerResponse.empty({ status: 204 }), token)),
    ),
  );
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ApiConfig;
    const login =
      config.login._tag === "Dev"
        ? layerDevLogin(config, config.login)
        : yield* layerPaddockLogin(config, config.login);
    return Layer.mergeAll(
      login,
      layerMe,
      layerAppToken,
      layerLogout,
      layerAppleAppSiteAssociation,
      layerAndroidAssetLinks,
    );
  }),
);
