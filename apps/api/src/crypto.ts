// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

export const randomToken = (bytes = 32) => NodeCrypto.randomBytes(bytes).toString("base64url");

export const sha256 = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest();

/** PKCE S256 challenge of `verifier` (RFC 7636). */
export const pkceChallenge = (verifier: string) => sha256(verifier).toString("base64url");

export const timingSafeEqualStrings = (left: string, right: string) =>
  NodeCrypto.timingSafeEqual(sha256(left), sha256(right));

const SEALED_V1 = 1;

/** AES-256-GCM: `version (1) | iv (12) | tag (16) | ciphertext`, bound to `aad`. */
export function encrypt(key: Uint8Array, plaintext: string, aad: string): Buffer {
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([SEALED_V1]), iv, cipher.getAuthTag(), body]);
}

export function decrypt(key: Uint8Array, sealed: Uint8Array, aad: string): string {
  const data = Buffer.from(sealed);
  if (data[0] !== SEALED_V1) throw new Error("unknown sealed value version");
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, data.subarray(1, 13));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(data.subarray(13, 29));
  return Buffer.concat([decipher.update(data.subarray(29)), decipher.final()]).toString("utf8");
}

export const deriveKey = (secret: Uint8Array, purpose: string) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", secret, Buffer.alloc(0), purpose, 32));

export function sealJson(
  key: Uint8Array,
  value: unknown,
  expiresAtMs: number,
  purpose: string,
): string {
  const payload = JSON.stringify({ v: value, exp: expiresAtMs });
  return encrypt(key, payload, purpose).toString("base64url");
}

/** The sealed value, or undefined when it is expired or was not sealed with `key` for `purpose`. */
export function openJson(key: Uint8Array, sealed: string, purpose: string, nowMs: number): unknown {
  try {
    const { v, exp } = JSON.parse(decrypt(key, Buffer.from(sealed, "base64url"), purpose)) as {
      v: unknown;
      exp: number;
    };
    return exp > nowMs ? v : undefined;
  } catch {
    return undefined;
  }
}
