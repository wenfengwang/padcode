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

import type { PaddockLoginConfig } from "./config.ts";

export class OAuthError extends Schema.TaggedError<OAuthError>()("OAuthError", {
  message: Schema.String,
}) {}

const isOAuthError = Schema.is(OAuthError);

export interface SignedInUser {
  readonly userId: string;
  readonly email: string | null;
  readonly accessToken: Redacted.Redacted;
}

export type ConnectResult =
  | {
      readonly ok: true;
      readonly userId: string;
      readonly projectId: string;
      readonly key: string | undefined;
      readonly keyId: string | undefined;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly bindUrl: string | undefined;
    };

const OAUTH_SCOPES = "openid profile email";
const JWKS_TTL_MS = 3_600_000;

const TokenResponse = Schema.Struct({ access_token: Schema.String, id_token: Schema.String });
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
const ConnectBody = Schema.Struct({
  userId: Schema.optionalKey(Schema.String),
  projectId: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
  keyId: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      details: Schema.optionalKey(
        Schema.Struct({
          reason: Schema.optionalKey(Schema.String),
          bindUrl: Schema.optionalKey(Schema.Unknown),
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

/**
 * Login with Paddock: Padcode is a confidential OAuth client of Clerk (authorization code with
 * PKCE S256), and cloud-api turns the user's Clerk access token into their project and app key.
 */
export const make = Effect.fn("PaddockLogin.make")(function* (config: PaddockLoginConfig) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.timeout(Duration.seconds(30)));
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
      keys.find((key) => header.kid === undefined || key.kid === header.kid);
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

  /** Exchanges the authorization code and returns the user named by the verified id token. */
  const exchangeCode = Effect.fn("PaddockLogin.exchangeCode")(
    function* (input: {
      readonly code: string;
      readonly codeVerifier: string;
      readonly redirectUri: string;
    }) {
      const basic = Buffer.from(
        `${encodeURIComponent(config.clerkClientId)}:${encodeURIComponent(Redacted.value(config.clerkClientSecret))}`,
      ).toString("base64");
      const response = yield* client.execute(
        HttpClientRequest.post(`${config.clerkIssuer}/oauth/token`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Basic ${basic}` }),
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyUrlParams({
            grant_type: "authorization_code",
            code: input.code,
            redirect_uri: input.redirectUri,
            code_verifier: input.codeVerifier,
          }),
        ),
      );
      if (response.status !== 200) {
        return yield* fail(`token endpoint answered ${response.status}`);
      }
      const tokens = yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(TokenResponse)),
        Effect.mapError(
          () => new OAuthError({ message: "token response has no access_token or id_token" }),
        ),
      );
      const claims = yield* verifyIdToken(tokens.id_token);
      return {
        userId: claims.sub,
        email: claims.email,
        accessToken: Redacted.make(tokens.access_token),
      } satisfies SignedInUser;
    },
    Effect.mapError(asOAuthError("token request failed")),
  );

  /** cloud-api `POST /apps/connect`: the user's project, and a new key (revoking the previous) when asked. */
  const connectApp = Effect.fn("PaddockLogin.connectApp")(
    function* (input: { readonly accessToken: Redacted.Redacted; readonly issueKey: boolean }) {
      const response = yield* client.execute(
        HttpClientRequest.post(`${config.cloudApiUrl}/apps/connect`).pipe(
          HttpClientRequest.bearerToken(Redacted.value(input.accessToken)),
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyJsonUnsafe({ issueKey: input.issueKey }),
        ),
      );
      const ok = response.status >= 200 && response.status < 300;
      const body = yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ConnectBody)),
        Effect.orElseSucceed((): typeof ConnectBody.Type => ({})),
      );
      if (!ok || !body.projectId || !body.userId) {
        const bindUrl = body.error?.details?.bindUrl;
        return {
          ok: false,
          status: response.status,
          code:
            body.error?.details?.reason ??
            body.error?.code ??
            (ok ? "invalid_response" : "unknown"),
          bindUrl: typeof bindUrl === "string" ? bindUrl : undefined,
        } satisfies ConnectResult as ConnectResult;
      }
      return {
        ok: true,
        userId: body.userId,
        projectId: body.projectId,
        key: body.key || undefined,
        keyId: body.keyId || undefined,
      } satisfies ConnectResult as ConnectResult;
    },
    Effect.mapError(asOAuthError("cloud-api request failed")),
  );

  return { authorizeUrl, exchangeCode, connectApp };
}, Effect.provide(FetchHttpClient.layer));

export type PaddockLogin = Effect.Success<ReturnType<typeof make>>;
