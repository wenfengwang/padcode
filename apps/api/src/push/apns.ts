// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttp2 from "node:http2";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { ApnsConfig } from "../config.ts";
import {
  apnsPayload,
  encodeJson,
  type Notification,
  PushKeyInvalid,
  PushUnavailable,
  type SendOutcome,
} from "./notification.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const IDLE_CLOSE_MS = 10 * 60_000;
/** APNs accepts a provider token for an hour and throttles refreshing it more than every 20 minutes. */
const TOKEN_REUSE_SECONDS = 45 * 60;
const EXPIRATION_SECONDS = 60 * 60;

const DEAD_TOKEN_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);
const STALE_PROVIDER_TOKEN_REASONS = new Set(["ExpiredProviderToken", "InvalidProviderToken"]);

export interface ApnsOrigins {
  readonly sandbox: string;
  readonly production: string;
}

export interface ApnsTarget {
  readonly token: string;
  readonly topic: string;
  readonly environment: "sandbox" | "production";
}

export interface ApnsSender {
  readonly bundleIds: ReadonlyArray<string>;
  readonly send: (
    target: ApnsTarget,
    notification: Notification,
  ) => Effect.Effect<SendOutcome, PushUnavailable>;
}

interface Http2Response {
  readonly status: number;
  readonly body: string;
}

const base64Url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

const decodeReason = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.optional(Schema.String) })),
);

const reasonOf = (body: string): string | null =>
  Option.match(decodeReason(body), {
    onNone: () => null,
    onSome: (parsed) => parsed.reason ?? null,
  });

const unavailable = (status: number | null, reason: string | null) =>
  new PushUnavailable({ service: "apns", status, reason });

export const makeApns = Effect.fn("makeApns")(function* (config: ApnsConfig, origins: ApnsOrigins) {
  const key = yield* Effect.try({
    try: () => NodeCrypto.createPrivateKey(Redacted.value(config.privateKey)),
    catch: () => new PushKeyInvalid({ message: "APNS_PRIVATE_KEY is not a PEM private key" }),
  });
  if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    return yield* new PushKeyInvalid({ message: "APNS_PRIVATE_KEY is not a P-256 key (.p8)" });
  }

  let providerToken: { readonly issuedAt: number; readonly jwt: string } | undefined;
  const jwt = (nowSeconds: number) => {
    if (providerToken !== undefined && nowSeconds - providerToken.issuedAt < TOKEN_REUSE_SECONDS) {
      return providerToken.jwt;
    }
    const header = base64Url(encodeJson({ alg: "ES256", kid: config.keyId }));
    const claims = base64Url(encodeJson({ iss: config.teamId, iat: nowSeconds }));
    const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${claims}`), {
      key,
      dsaEncoding: "ieee-p1363",
    });
    providerToken = { issuedAt: nowSeconds, jwt: `${header}.${claims}.${base64Url(signature)}` };
    return providerToken.jwt;
  };

  const sessions = new Map<string, NodeHttp2.ClientHttp2Session>();
  const forget = (origin: string, session: NodeHttp2.ClientHttp2Session) => {
    if (sessions.get(origin) === session) sessions.delete(origin);
  };
  const sessionFor = (origin: string) => {
    const existing = sessions.get(origin);
    if (existing !== undefined && !existing.closed && !existing.destroyed) return existing;
    const session = NodeHttp2.connect(origin);
    session.on("error", () => forget(origin, session));
    session.on("goaway", () => forget(origin, session));
    session.on("close", () => forget(origin, session));
    session.setTimeout(IDLE_CLOSE_MS, () => session.close());
    sessions.set(origin, session);
    return session;
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const session of sessions.values()) session.destroy();
      sessions.clear();
    }),
  );

  const post = (origin: string, path: string, headers: Record<string, string>, body: string) =>
    Effect.callback<Http2Response, PushUnavailable>((resume) => {
      let done = false;
      const finish = (effect: Effect.Effect<Http2Response, PushUnavailable>) => {
        if (done) return;
        done = true;
        resume(effect);
      };
      let stream: NodeHttp2.ClientHttp2Stream;
      try {
        stream = sessionFor(origin).request({
          ":method": "POST",
          ":path": path,
          "content-type": "application/json",
          ...headers,
        });
      } catch {
        finish(Effect.fail(unavailable(null, "connect")));
        return;
      }
      let status = 0;
      const chunks: Array<Buffer> = [];
      stream.setTimeout(REQUEST_TIMEOUT_MS, () => {
        finish(Effect.fail(unavailable(null, "timeout")));
        stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
      });
      stream.on("response", (responseHeaders) => {
        status = Number(responseHeaders[":status"]);
      });
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("end", () =>
        finish(
          status === 0
            ? Effect.fail(unavailable(null, "no response"))
            : Effect.succeed({ status, body: Buffer.concat(chunks).toString("utf8") }),
        ),
      );
      stream.on("error", () => finish(Effect.fail(unavailable(null, "stream error"))));
      stream.on("close", () => finish(Effect.fail(unavailable(null, "stream closed"))));
      stream.end(body);
      return Effect.sync(() => {
        done = true;
        if (!stream.closed) stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
      });
    });

  const send = Effect.fn("Apns.send")(function* (target: ApnsTarget, notification: Notification) {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const response = yield* post(
      origins[target.environment],
      `/3/device/${target.token}`,
      {
        authorization: `bearer ${jwt(now)}`,
        "apns-topic": target.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(now + EXPIRATION_SECONDS),
        "apns-collapse-id": notification.data.sessionId.slice(0, 64),
      },
      encodeJson(apnsPayload(notification)),
    );
    if (response.status === 200) return "sent" as const;
    const reason = reasonOf(response.body);
    if (response.status === 410 || (reason !== null && DEAD_TOKEN_REASONS.has(reason))) {
      return "unregistered" as const;
    }
    if (response.status === 403 && reason !== null && STALE_PROVIDER_TOKEN_REASONS.has(reason)) {
      providerToken = undefined;
      return yield* unavailable(response.status, reason);
    }
    if (response.status === 429 || response.status >= 500) {
      return yield* unavailable(response.status, reason);
    }
    yield* Effect.logWarning("apns rejected a push", { status: response.status, reason });
    return "rejected" as const;
  });

  return { bundleIds: config.bundleIds, send } satisfies ApnsSender;
});
