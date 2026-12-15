// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

export const randomToken = (bytes = 32) => NodeCrypto.randomBytes(bytes).toString("base64url");

export const sha256 = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest();

export const pkceChallenge = (verifier: string) => sha256(verifier).toString("base64url");

export const timingSafeEqualStrings = (left: string, right: string) =>
  NodeCrypto.timingSafeEqual(sha256(left), sha256(right));

export function encrypt(key: Uint8Array, plaintext: string, aad: string): Buffer {
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function decrypt(key: Uint8Array, sealed: Uint8Array, aad: string): string {
  const data = Buffer.from(sealed);
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}

export const hmacSha256 = (key: Uint8Array, value: string) =>
  NodeCrypto.createHmac("sha256", key).update(value, "utf8").digest();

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
