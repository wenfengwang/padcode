// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Digest is effectful; this resolves the dev token synchronously at startup.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId } from "@t3tools/contracts";
import * as Mac from "effect/crypto/Mac";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";

import type { ServerConfig } from "../config.ts";

export const REUSABLE_DEV_SESSION_PREFIX = "dev-auth-";
// The database schema requires an expiry for a configured token with no normal session TTL.
export const REUSABLE_DEV_SESSION_EXPIRES_AT = DateTime.makeUnsafe("9999-12-31T23:59:59.999Z");

export function resolveReusableDevAuth(
  config: Pick<ServerConfig["Service"], "mode" | "devUrl" | "devAuthToken" | "routerSecret">,
) {
  // The Padcode router's secret works like a reusable dev token: one fixed owner session that the
  // router presents as a bearer token on every request it forwards to this server.
  const token =
    config.mode === "web" && config.routerSecret !== undefined
      ? config.routerSecret
      : config.mode !== "web" || config.devUrl === undefined
        ? undefined
        : config.devAuthToken;
  if (token === undefined) {
    return undefined;
  }
  if (Redacted.value(token).length === 0) {
    return undefined;
  }
  const hash = NodeCrypto.createHash("sha256").update(Redacted.value(token)).digest();
  const tokenId = hash.toString("hex");
  return {
    credential: Redacted.value(token),
    sessionId: AuthSessionId.make(`${REUSABLE_DEV_SESSION_PREFIX}${tokenId}`),
    cookieName: `t3_dev_session_${tokenId}`,
    label: config.routerSecret === undefined ? "Reusable dev token" : "Padcode",
    matches: (credential: string) =>
      Mac.timingSafeEqual(hash, NodeCrypto.createHash("sha256").update(credential).digest()),
  };
}
