// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { PaddockLoginConfig } from "./config.ts";

export class OAuthError extends Schema.TaggedError<OAuthError>()("OAuthError", {
  message: Schema.String,
}) {}

const isOAuthError = Schema.is(OAuthError);

export interface OAuthTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
}

export interface SignedInUser {
  readonly userId: string;
  readonly email: string | null;
  readonly tokens: OAuthTokens;
}

export type GrantLookup =
  | { readonly _tag: "Granted"; readonly projectId: string; readonly id: string }
  | { readonly _tag: "GrantRequired"; readonly grantUrl: string | undefined }
  | { readonly _tag: "Refused"; readonly status: number; readonly code: string };

const OAUTH_SCOPES = "openid profile email offline_access";
const JWKS_TTL_MS = 3_600_000;

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.Number,
  id_token: Schema.optionalKey(Schema.String),
});
const TokenError = Schema.Struct({ error: Schema.optionalKey(Schema.String) });
const Jwks = Schema.Struct({ keys: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) });
const JwtHeader = Schema.Struct({
  alg: Schema.optionalKey(Schema.String),
  kid: Schema.optionalKey(Schema.String),
});
const IdTokenClaims = Schema.Struct({
  iss: Schema.optionalKey(Schema.Unknown),
  aud: Schema.optionalKey(Schema.Unknown),
  exp: Schema.optionalKey(Schema.Unknown),
  sub: Schema.optionalKey(Schema.Unknown),
  email: Schema.optionalKey(Schema.Unknown),
});
const Grant = Schema.Struct({ id: Schema.NonEmptyString, projectId: Schema.String });
const CloudError = Schema.Struct({
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      details: Schema.optionalKey(
        Schema.Struct({
          reason: Schema.optionalKey(Schema.String),
          grantUrl: Schema.optionalKey(Schema.Unknown),
        }),
      ),
    }),
  ),
});

const fail = (message: string) => Effect.fail(new OAuthError({ message }));

const asOAuthError = (message: string) => (error: unknown) =>
  isOAuthError(error) ? error : new OAuthError({ message });

const decodeSegment = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  segment: string,
) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(
    Buffer.from(segment, "base64url").toString("utf8"),
  ).pipe(Effect.mapError(() => new OAuthError({ message: "malformed id token" })));

export const make = Effect.fn("PaddockLogin.make")(function* (config: PaddockLoginConfig) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.timeout(Duration.seconds(15)));
  const jwksCache = yield* Ref.make<
    { readonly keys: ReadonlyArray<NodeCrypto.JsonWebKey>; readonly at: number } | undefined
  >(undefined);

  const jwks = Effect.fn("PaddockLogin.jwks")(
    function* (refresh: boolean) {
      const now = yield* Clock.currentTimeMillis;
      const cached = yield* Ref.get(jwksCache);
      if (!refresh && cached !== undefined && now - cached.at < JWKS_TTL_MS) return cached.keys;
      const response = yield* client.get(`${config.clerkIssuer}/.well-known/jwks.json`);
      if (response.status !== 200) return yield* fail(`JWKS answered ${response.status}`);
      const { keys } = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Jwks)));
      const typed = keys as ReadonlyArray<NodeCrypto.JsonWebKey>;
      yield* Ref.set(jwksCache, { keys: typed, at: now });
      return typed;
    },
    Effect.mapError(asOAuthError("JWKS request failed")),
  );

  const verifyIdToken = Effect.fn("PaddockLogin.verifyIdToken")(function* (token: string) {
    const [encodedHeader, encodedPayload, encodedSignature] = token.split(".");
    if (!encodedHeader || !encodedPayload || !encodedSignature) {
      return yield* fail("malformed id token");
    }
    const header = yield* decodeSegment(JwtHeader, encodedHeader);
    if (header.alg !== "RS256") return yield* fail("id token is not RS256");
    const find = (keys: ReadonlyArray<NodeCrypto.JsonWebKey>) =>
      keys.find(
        (key) =>
          key.kty === "RSA" &&
          key.use !== "enc" &&
          (header.kid === undefined || key.kid === header.kid),
      );
    const jwk = find(yield* jwks(false)) ?? find(yield* jwks(true));
    if (jwk === undefined) return yield* fail("no signing key for the id token");
    const valid = yield* Effect.try({
      try: () =>
        NodeCrypto.verify(
          "RSA-SHA256",
          Buffer.from(`${encodedHeader}.${encodedPayload}`),
          NodeCrypto.createPublicKey({ key: jwk, format: "jwk" }),
          Buffer.from(encodedSignature, "base64url"),
        ),
      catch: () => new OAuthError({ message: "id token key is unusable" }),
    });
    if (!valid) return yield* fail("id token signature is invalid");
    const claims = yield* decodeSegment(IdTokenClaims, encodedPayload);
    const now = yield* Clock.currentTimeMillis;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== config.clerkIssuer) return yield* fail("id token issuer mismatch");
    if (!audiences.includes(config.clerkClientId)) {
      return yield* fail("id token audience mismatch");
    }
    if (typeof claims.exp !== "number" || claims.exp * 1000 < now - 60_000) {
      return yield* fail("id token expired");
    }
    if (typeof claims.sub !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(claims.sub)) {
      return yield* fail("id token has no usable subject");
    }
    return { sub: claims.sub, email: typeof claims.email === "string" ? claims.email : null };
  });

  const authorizeUrl = (input: {
    readonly state: string;
    readonly codeChallenge: string;
    readonly redirectUri: string;
  }) => {
    const url = new URL(`${config.clerkIssuer}/oauth/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: config.clerkClientId,
      redirect_uri: input.redirectUri,
      scope: OAUTH_SCOPES,
      state: input.state,
      code_challenge: input.codeChallenge,
      code_challenge_method: "S256",
    }).toString();
    return url.toString();
  };

  const basic = Buffer.from(
    `${encodeURIComponent(config.clerkClientId)}:${encodeURIComponent(Redacted.value(config.clerkClientSecret))}`,
  ).toString("base64");

  const tokenRequest = (params: Record<string, string>) =>
    client.execute(
      HttpClientRequest.post(`${config.clerkIssuer}/oauth/token`).pipe(
        HttpClientRequest.setHeaders({ authorization: `Basic ${basic}` }),
        HttpClientRequest.acceptJson,
        HttpClientRequest.bodyUrlParams(params),
      ),
    );

  const decodeTokens = (response: HttpClientResponse.HttpClientResponse) =>
    response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(TokenResponse)),
      Effect.mapError(() => new OAuthError({ message: "token response is malformed" })),
    );

  const expiresAt = Effect.fn("PaddockLogin.expiresAt")(function* (expiresIn: number) {
    return (yield* Clock.currentTimeMillis) + expiresIn * 1000;
  });

  const exchangeCode = Effect.fn("PaddockLogin.exchangeCode")(
    function* (input: {
      readonly code: string;
      readonly codeVerifier: string;
      readonly redirectUri: string;
    }) {
      const response = yield* tokenRequest({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      });
      if (response.status !== 200) {
        return yield* fail(`token endpoint answered ${response.status}`);
      }
      const tokens = yield* decodeTokens(response);
      if (tokens.id_token === undefined) return yield* fail("token response has no id_token");
      if (tokens.refresh_token === undefined) {
        return yield* fail("token response has no refresh_token (offline_access not granted)");
      }
      const claims = yield* verifyIdToken(tokens.id_token);
      return {
        userId: claims.sub,
        email: claims.email,
        tokens: {
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: yield* expiresAt(tokens.expires_in),
        },
      } satisfies SignedInUser;
    },
    Effect.mapError(asOAuthError("token request failed")),
  );

  const refresh = Effect.fn("PaddockLogin.refresh")(
    function* (refreshToken: string) {
      const response = yield* tokenRequest({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      });
      if (response.status === 400) {
        const body = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(TokenError)),
          Effect.orElseSucceed((): typeof TokenError.Type => ({})),
        );
        if (body.error === "invalid_grant") return undefined;
      }
      if (response.status !== 200) {
        return yield* fail(`token endpoint answered ${response.status}`);
      }
      const tokens = yield* decodeTokens(response);
      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token ?? refreshToken,
        expiresAt: yield* expiresAt(tokens.expires_in),
      } satisfies OAuthTokens as OAuthTokens | undefined;
    },
    Effect.mapError(asOAuthError("token refresh failed")),
  );

  const grant = Effect.fn("PaddockLogin.grant")(
    function* (accessToken: string, returnTo?: URL) {
      const request = HttpClientRequest.get(`${config.cloudApiUrl}/apps/grant`).pipe(
        HttpClientRequest.bearerToken(accessToken),
        HttpClientRequest.acceptJson,
      );
      const response = yield* client.execute(
        returnTo === undefined
          ? request
          : HttpClientRequest.setUrlParam(request, "return_to", returnTo.toString()),
      );
      if (response.status === 200) {
        const granted = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Grant)),
          Effect.mapError(() => new OAuthError({ message: "grant response is malformed" })),
        );
        return {
          _tag: "Granted",
          id: granted.id,
          projectId: granted.projectId,
        } satisfies GrantLookup as GrantLookup;
      }
      const body = yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CloudError)),
        Effect.orElseSucceed((): typeof CloudError.Type => ({})),
      );
      const reason = body.error?.details?.reason;
      if (response.status === 404 && reason === "grant_required") {
        const grantUrl = body.error?.details?.grantUrl;
        return {
          _tag: "GrantRequired",
          grantUrl: typeof grantUrl === "string" ? grantUrl : undefined,
        } satisfies GrantLookup as GrantLookup;
      }
      return {
        _tag: "Refused",
        status: response.status,
        code: reason ?? body.error?.code ?? "unknown",
      } satisfies GrantLookup as GrantLookup;
    },
    Effect.mapError(asOAuthError("cloud-api request failed")),
  );

  return { authorizeUrl, exchangeCode, refresh, grant };
}, Effect.provide(FetchHttpClient.layer));

export type PaddockLogin = Effect.Success<ReturnType<typeof make>>;
