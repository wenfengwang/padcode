import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import { ApiConfig, type ApiConfigShape } from "./config.ts";
import { ApiError } from "./http.ts";
import * as Store from "./store.ts";

/** The signed-in user of the request, provided to routes behind `layerMiddleware`. */
export class CurrentUser extends Context.Service<CurrentUser, Store.SessionUser>()(
  "@t3tools/padcode-api/auth/CurrentUser",
) {}

/**
 * The session cookie, set by the API for the web app. With `PADCODE_COOKIE_DOMAIN` it covers the
 * web host and the API host below it; otherwise it is host-only. `padcode_signed_in` carries no
 * credential: it only tells the web app that a session cookie exists.
 */
export const sessionCookies = (config: ApiConfigShape) => {
  const secure = config.publicUrl.protocol === "https:";
  const domain = Option.getOrUndefined(config.cookieDomain);
  const options = { path: "/", sameSite: "lax", secure, ...(domain ? { domain } : {}) } as const;
  const session = secure ? "__Secure-padcode_session" : "padcode_session";
  const hint = "padcode_signed_in";
  return {
    session,
    set: (response: HttpServerResponse.HttpServerResponse, token: string) =>
      response.pipe(
        HttpServerResponse.setCookieUnsafe(session, token, {
          ...options,
          httpOnly: true,
          maxAge: Store.SESSION_TTL,
        }),
        HttpServerResponse.setCookieUnsafe(hint, "1", { ...options, maxAge: Store.SESSION_TTL }),
      ),
    clear: (response: HttpServerResponse.HttpServerResponse) =>
      response.pipe(
        HttpServerResponse.expireCookieUnsafe(session, options),
        HttpServerResponse.expireCookieUnsafe(hint, options),
      ),
  };
};

export interface RequestCredential {
  readonly token: string;
  readonly source: "bearer" | "cookie";
}

export const requestCredential = (
  config: ApiConfigShape,
  request: HttpServerRequest.HttpServerRequest,
): RequestCredential | undefined => {
  const header = request.headers.authorization;
  if (header !== undefined && /^Bearer /i.test(header)) {
    const token = header.slice(7).trim();
    return token ? { token, source: "bearer" } : undefined;
  }
  const cookie = request.cookies[sessionCookies(config).session];
  return cookie ? { token: cookie, source: "cookie" } : undefined;
};

/** A request a browser sent from the web app, or from no page at all (no Origin header). */
export const fromAllowedOrigin = (
  config: ApiConfigShape,
  request: HttpServerRequest.HttpServerRequest,
) => {
  const origin = request.headers.origin;
  return origin === undefined || config.webOrigins.includes(origin);
};

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const unauthenticated = new ApiError({
  status: 401,
  code: "unauthenticated",
  message: "Sign in to continue",
});

/**
 * Resolves the session from `Authorization: Bearer <app token>` or the session cookie and provides
 * `CurrentUser`; answers 401 without one. Cookie requests that change state must come from a web
 * origin, since the cookie also rides along on requests other sites trigger.
 */
export const layerMiddleware = HttpRouter.middleware<{ provides: CurrentUser }>()(
  Effect.gen(function* () {
    const config = yield* ApiConfig;
    const sql = yield* SqlClient.SqlClient;
    return (app) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const credential = requestCredential(config, request);
        if (credential === undefined) return yield* unauthenticated;
        if (
          credential.source === "cookie" &&
          !SAFE_METHODS.has(request.method) &&
          !fromAllowedOrigin(config, request)
        ) {
          return yield* new ApiError({
            status: 403,
            code: "forbidden_origin",
            message: "Cross-origin request refused",
          });
        }
        const user = yield* Store.sessionUser(credential.token).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orDie,
        );
        if (user === undefined) return yield* unauthenticated;
        return yield* app.pipe(Effect.provideService(CurrentUser, user));
      });
  }),
).layer;
