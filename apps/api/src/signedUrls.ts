import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { ApiConfig } from "./config.ts";
import type { SignedUrl } from "./contract/files.ts";
import { deriveKey, openJson, sealJson } from "./crypto.ts";
import { ApiError, respondWithError } from "./http.ts";

const TTL_MS = 60 * 60_000;

/**
 * A signed URL's answer runs in an opaque origin (an agent's page must not act as the user on this
 * origin), never sniffs its type, and does not leak its URL to the pages it links to.
 */
const signedHeaders = {
  "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-downloads",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

/** Answers a signed URL's request with the signed headers, refusals and failures included. */
export const serve = <E, R>(answer: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  answer.pipe(
    Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), respondWithError),
    Effect.map((response) => HttpServerResponse.setHeaders(response, signedHeaders)),
  );

export const expired = new ApiError({
  status: 403,
  code: "url_expired",
  message: "This link expired. Open the file again.",
});

export type ByteRange =
  | { readonly start: number; readonly end?: number }
  | { readonly suffix: number };

/**
 * The single byte range of a `Range` header; undefined for none, several or a malformed one,
 * which are answered with the whole resource.
 */
export const requestedRange = (header: string | undefined): ByteRange | undefined => {
  const match = header === undefined ? null : /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return undefined;
  const [, first = "", last = ""] = match;
  if (first === "") return last === "" || Number(last) === 0 ? undefined : { suffix: Number(last) };
  const start = Number(first);
  if (last === "") return { start };
  const end = Number(last);
  return end < start ? undefined : { start, end };
};

export const make = Effect.gen(function* () {
  const config = yield* ApiConfig;
  // Derived from the voice key secret, the one 32-byte secret every deployment has.
  const key = deriveKey(Redacted.value(config.voiceKeySecret), "padcode-signed-urls");
  const base = config.publicUrl.toString().replace(/\/+$/, "");

  /** Seals `value` for `purpose` into a token, and builds the URL from it. */
  const sign = <A>(purpose: string, value: A, url: (token: string) => string) =>
    Effect.map(Clock.currentTimeMillis, (now): SignedUrl => {
      const expiresAt = now + TTL_MS;
      return {
        url: `${base}${url(sealJson(key, value, expiresAt, purpose))}`,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
      };
    });

  /** The value a token of `purpose` carries, or `expired` for a stale, foreign or forged one. */
  const open = <A>(purpose: string, decode: (input: unknown) => Option.Option<A>, token: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.fromOption(decode(openJson(key, token, purpose, now))).pipe(
        Effect.mapError(() => expired),
      ),
    );

  return { sign, open };
});
