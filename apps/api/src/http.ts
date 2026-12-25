import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import { ApiConfig } from "./config.ts";
import { SETTINGS_CURSOR_HEADER } from "./contract/settings.ts";
import { VOICE_REVISION_HEADER } from "./contract/voice.ts";
import { MIGRATIONS_TABLE } from "./db.ts";
import * as Web from "./web.ts";

/**
 * A failure the client should see. Every error response has the body
 * `{"error": {"code": string, "message": string, "retryAt"?: string, "retryAfterMs"?: number}}`;
 * `code` is stable, `message` is for people, `retryAt` (RFC 3339) is when a retry may succeed and
 * `retryAfterMs` how long to wait before one.
 */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  status: Schema.Int,
  code: Schema.String,
  message: Schema.String,
  retryAt: Schema.optionalKey(Schema.String),
  retryAfterMs: Schema.optionalKey(Schema.Number),
}) {}

export const isApiError = Schema.is(ApiError);

const errorResponse = (
  error: Pick<ApiError, "status" | "code" | "message" | "retryAt" | "retryAfterMs">,
) =>
  HttpServerResponse.jsonUnsafe(
    {
      error: {
        code: error.code,
        message: error.message,
        ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      },
    },
    { status: error.status, headers: { "cache-control": "no-store" } },
  );

export const respondWithError = <E>(cause: Cause.Cause<E>) => {
  const failure = Cause.findErrorOption(cause);
  if (failure._tag === "Some") {
    const error = failure.value;
    if (isApiError(error)) return Effect.succeed(errorResponse(error));
    if (HttpServerError.isHttpServerError(error)) {
      switch (error.reason._tag) {
        case "RouteNotFound":
          return Effect.succeed(
            errorResponse({ status: 404, code: "not_found", message: "Not found" }),
          );
        case "RequestParseError":
          return Effect.succeed(
            errorResponse({ status: 400, code: "bad_request", message: "Malformed request" }),
          );
      }
    }
  }
  return Effect.logError("request failed", cause).pipe(
    Effect.as(errorResponse({ status: 500, code: "internal", message: "Internal server error" })),
  );
};

const layerMiddleware = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ApiConfig;
    const cors = HttpMiddleware.cors({
      allowedOrigins: (origin) => config.webOrigins.includes(origin),
      allowedHeaders: [
        "content-type",
        "authorization",
        "last-event-id",
        "range",
        VOICE_REVISION_HEADER,
      ],
      exposedHeaders: ["content-range", SETTINGS_CURSOR_HEADER],
      credentials: true,
      maxAge: 600,
    });
    const web = Option.isSome(config.web)
      ? { host: config.web.value.host, serve: yield* Web.make(config.web.value) }
      : undefined;
    return HttpRouter.middleware<{ handles: ApiError }>()(
      (app) => {
        const api = cors(
          app.pipe(
            Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), respondWithError),
          ),
        );
        return web === undefined
          ? api
          : HttpServerRequest.HttpServerRequest.use((request) =>
              Web.requestHost(request) === web.host ? web.serve : api,
            );
      },
      { global: true },
    );
  }),
);

const layerHealthz = HttpRouter.add(
  "GET",
  "/healthz",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly version: number | null }>`
      SELECT max(migration_id) AS version FROM ${sql(MIGRATIONS_TABLE)}
    `.pipe(
      Effect.timeout(Duration.seconds(2)),
      Effect.map(([row]) =>
        HttpServerResponse.jsonUnsafe(
          { status: "ok", schemaVersion: row?.version ?? 0 },
          { headers: { "cache-control": "no-store" } },
        ),
      ),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("health check failed", cause).pipe(
            Effect.as(
              errorResponse({
                status: 503,
                code: "database_unavailable",
                message: "Database unavailable",
              }),
            ),
          ),
      ),
    );
  }),
);

export const layerRoutes = layerHealthz.pipe(Layer.provideMerge(layerMiddleware));
