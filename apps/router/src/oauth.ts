/**
 * Login with Paddock: the router is a confidential OAuth client of Clerk (authorization code with
 * PKCE S256), and cloud-api turns the user's Clerk access token into their project and app key.
 */
import * as NodeCrypto from "node:crypto";

import type { RouterConfig } from "./config.ts";

export const OAUTH_SCOPES = "openid profile email";

export function authorizeUrl(
  config: RouterConfig,
  input: { state: string; codeChallenge: string; redirectUri: string },
): string {
  const url = new URL(`${config.clerk.issuer}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clerk.clientId,
    redirect_uri: input.redirectUri,
    scope: OAUTH_SCOPES,
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
  }).toString();
  return url.toString();
}

export interface SignedInUser {
  readonly userId: string;
  readonly email: string | null;
  readonly accessToken: string;
}

export class OAuthError extends Error {}

/** Exchanges the authorization code and returns the user named by the verified id token. */
export async function exchangeCode(
  config: RouterConfig,
  input: { code: string; codeVerifier: string; redirectUri: string },
): Promise<SignedInUser> {
  const basic = Buffer.from(
    `${encodeURIComponent(config.clerk.clientId)}:${encodeURIComponent(config.clerk.clientSecret)}`,
  ).toString("base64");
  const response = await fetch(`${config.clerk.issuer}/oauth/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${basic}`,
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new OAuthError(`token endpoint answered ${response.status}`);
  }
  const tokens = (await response.json()) as { access_token?: string; id_token?: string };
  if (!tokens.access_token || !tokens.id_token) {
    throw new OAuthError("token response has no access_token or id_token");
  }
  const claims = await verifyIdToken(config, tokens.id_token);
  return {
    userId: claims.sub,
    email: typeof claims.email === "string" ? claims.email : null,
    accessToken: tokens.access_token,
  };
}

interface IdTokenClaims {
  readonly sub: string;
  readonly email?: unknown;
}

let jwksCache: { issuer: string; keys: ReadonlyArray<NodeCrypto.JsonWebKey>; at: number } | null =
  null;

async function jwks(issuer: string, refresh: boolean) {
  if (!refresh && jwksCache?.issuer === issuer && Date.now() - jwksCache.at < 3_600_000) {
    return jwksCache.keys;
  }
  const response = await fetch(`${issuer}/.well-known/jwks.json`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new OAuthError(`JWKS answered ${response.status}`);
  const { keys } = (await response.json()) as { keys: NodeCrypto.JsonWebKey[] };
  jwksCache = { issuer, keys, at: Date.now() };
  return keys;
}

/** Verifies an RS256 id token from Clerk: signature, issuer, audience and expiry. */
export async function verifyIdToken(config: RouterConfig, token: string): Promise<IdTokenClaims> {
  const [encodedHeader, encodedPayload, encodedSignature] = token.split(".");
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    throw new OAuthError("malformed id token");
  }
  const header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as {
    alg?: string;
    kid?: string;
  };
  if (header.alg !== "RS256") throw new OAuthError("id token is not RS256");
  const find = (keys: ReadonlyArray<NodeCrypto.JsonWebKey>) =>
    keys.find((key) => header.kid === undefined || key.kid === header.kid);
  const jwk =
    find(await jwks(config.clerk.issuer, false)) ?? find(await jwks(config.clerk.issuer, true));
  if (!jwk) throw new OAuthError("no signing key for the id token");
  const valid = NodeCrypto.verify(
    "RSA-SHA256",
    Buffer.from(`${encodedHeader}.${encodedPayload}`),
    NodeCrypto.createPublicKey({ key: jwk, format: "jwk" }),
    Buffer.from(encodedSignature, "base64url"),
  );
  if (!valid) throw new OAuthError("id token signature is invalid");
  const claims = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as {
    iss?: string;
    aud?: string | string[];
    exp?: number;
    sub?: string;
    email?: unknown;
  };
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== config.clerk.issuer) throw new OAuthError("id token issuer mismatch");
  if (!audiences.includes(config.clerk.clientId))
    throw new OAuthError("id token audience mismatch");
  if (typeof claims.exp !== "number" || claims.exp * 1000 < Date.now() - 60_000) {
    throw new OAuthError("id token expired");
  }
  if (typeof claims.sub !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(claims.sub)) {
    throw new OAuthError("id token has no usable subject");
  }
  return { sub: claims.sub, email: claims.email };
}

export type ConnectResult =
  | {
      readonly ok: true;
      readonly userId: string;
      readonly projectId: string;
      readonly key?: string;
      readonly keyId?: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly bindUrl?: string;
    };

/** `POST /apps/connect`: the user's project, and a new key (revoking the previous) when asked. */
export async function connectApp(
  config: RouterConfig,
  input: { accessToken: string; issueKey: boolean },
): Promise<ConnectResult> {
  const response = await fetch(`${config.cloudApiUrl}/apps/connect`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.accessToken}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ issueKey: input.issueKey }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json().catch(() => ({}))) as {
    userId?: string;
    projectId?: string;
    key?: string;
    keyId?: string;
    error?: { code?: string; details?: { reason?: string; bindUrl?: unknown } };
  };
  if (!response.ok || !body.projectId || !body.userId) {
    const bindUrl = body.error?.details?.bindUrl;
    return {
      ok: false,
      status: response.status,
      // The reason is the specific one (403 forbidden / not_allowed: not on the allowlist).
      code:
        body.error?.details?.reason ??
        body.error?.code ??
        (response.ok ? "invalid_response" : "unknown"),
      ...(typeof bindUrl === "string" ? { bindUrl } : {}),
    };
  }
  return {
    ok: true,
    userId: body.userId,
    projectId: body.projectId,
    ...(body.key ? { key: body.key } : {}),
    ...(body.keyId ? { keyId: body.keyId } : {}),
  };
}
