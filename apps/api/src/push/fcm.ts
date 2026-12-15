// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { FcmConfig } from "../config.ts";
import {
  encodeJson,
  fcmMessage,
  type Notification,
  PushKeyInvalid,
  PushUnavailable,
  type SendOutcome,
} from "./notification.ts";

const REQUEST_TIMEOUT = Duration.seconds(5);
const ACCESS_TOKEN_TTL = Duration.minutes(50);
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const FCM_ERROR = "type.googleapis.com/google.firebase.fcm.v1.FcmError";
const DEAD_TOKEN_CODES = new Set(["UNREGISTERED", "SENDER_ID_MISMATCH", "INVALID_ARGUMENT"]);

export interface FcmEndpoints {
  readonly token: string;
  readonly api: string;
}

export interface FcmTarget {
  readonly token: string;
  readonly appId: string;
}

export interface FcmSender {
  readonly send: (
    target: FcmTarget,
    notification: Notification,
  ) => Effect.Effect<SendOutcome, PushUnavailable>;
}

const AccessToken = Schema.Struct({ access_token: Schema.NonEmptyString });

const FcmErrorBody = Schema.Struct({
  error: Schema.Struct({
    status: Schema.optional(Schema.String),
    details: Schema.optional(
      Schema.Array(
        Schema.Struct({
          "@type": Schema.optional(Schema.String),
          errorCode: Schema.optional(Schema.String),
        }),
      ),
    ),
  }),
});
const decodeErrorBody = Schema.decodeUnknownOption(FcmErrorBody);

const base64Url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

const unavailable = (status: number | null, reason: string | null) =>
  new PushUnavailable({ service: "fcm", status, reason });

export const makeFcm = Effect.fn("makeFcm")(function* (config: FcmConfig, endpoints: FcmEndpoints) {
  const http = yield* HttpClient.HttpClient;
  const key = yield* Effect.try({
    try: () => NodeCrypto.createPrivateKey(Redacted.value(config.privateKey)),
    catch: () =>
      new PushKeyInvalid({ message: "FCM_SERVICE_ACCOUNT_JSON has no valid private_key" }),
  });
  if (key.asymmetricKeyType !== "rsa") {
    return yield* new PushKeyInvalid({
      message: "FCM_SERVICE_ACCOUNT_JSON private_key is not an RSA key",
    });
  }

  const exchange = <A>(
    request: HttpClientRequest.HttpClientRequest,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, PushUnavailable>,
  ) =>
    http.execute(request).pipe(
      Effect.mapError(() => unavailable(null, "request failed")),
      Effect.flatMap(read),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () => Effect.fail(unavailable(null, "request failed")),
      }),
    );

  const authorize = Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const header = base64Url(encodeJson({ alg: "RS256", typ: "JWT" }));
    const claims = base64Url(
      encodeJson({
        iss: config.clientEmail,
        scope: SCOPE,
        aud: endpoints.token,
        iat: now,
        exp: now + 3600,
      }),
    );
    const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${claims}`), key);
    const body = yield* exchange(
      HttpClientRequest.post(endpoints.token).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: `${header}.${claims}.${base64Url(signature)}`,
        }),
      ),
      (response) =>
        response.status === 200
          ? HttpClientResponse.schemaBodyJson(AccessToken)(response).pipe(
              Effect.mapError(() => unavailable(response.status, "authorize")),
            )
          : Effect.logWarning("fcm authorization failed", { status: response.status }).pipe(
              Effect.andThen(Effect.fail(unavailable(response.status, "authorize"))),
            ),
    );
    return body.access_token;
  });
  const [accessToken, invalidate] = yield* Effect.cachedInvalidateWithTTL(
    authorize,
    ACCESS_TOKEN_TTL,
  );

  const send = Effect.fn("Fcm.send")(function* (target: FcmTarget, notification: Notification) {
    const token = yield* accessToken.pipe(Effect.tapError(() => invalidate));
    const response = yield* exchange(
      HttpClientRequest.post(
        `${endpoints.api}/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`,
      ).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.bodyJsonUnsafe({
          message: fcmMessage(target.token, target.appId, notification),
        }),
      ),
      (response) =>
        (response.status >= 200 && response.status < 300
          ? Effect.succeed<unknown>(null)
          : response.json.pipe(Effect.orElseSucceed(() => null))
        ).pipe(Effect.map((body) => ({ status: response.status, body }))),
    );
    if (response.status >= 200 && response.status < 300) return "sent" as const;
    if (response.status === 401) {
      yield* invalidate;
      return yield* unavailable(response.status, "unauthorized");
    }
    const code = Option.match(decodeErrorBody(response.body), {
      onNone: () => undefined,
      onSome: ({ error }) =>
        error.details?.find((detail) => detail["@type"] === FCM_ERROR)?.errorCode ?? error.status,
    });
    if (response.status === 404 || (code !== undefined && DEAD_TOKEN_CODES.has(code))) {
      return "unregistered" as const;
    }
    if (response.status === 429 || response.status >= 500) {
      return yield* unavailable(response.status, code ?? null);
    }
    yield* Effect.logWarning("fcm rejected a push", { status: response.status, code });
    return "rejected" as const;
  });

  return { send } satisfies FcmSender;
});
