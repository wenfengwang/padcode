import * as NodeCrypto from "node:crypto";

export const randomToken = (bytes = 32) => NodeCrypto.randomBytes(bytes).toString("base64url");

export const sha256 = (value: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(value).digest();

/** PKCE S256 challenge of `verifier` (RFC 7636). */
export const pkceChallenge = (verifier: string) => sha256(verifier).toString("base64url");

export function timingSafeEqualStrings(left: string, right: string): boolean {
  // Hashing first gives equal lengths, so the comparison leaks nothing about either length.
  return NodeCrypto.timingSafeEqual(sha256(left), sha256(right));
}

/** Version byte of `encrypt`'s output, so the scheme or key can change later. */
const SEALED_V1 = 1;

/** AES-256-GCM: `version (1) | iv (12) | tag (16) | ciphertext`, bound to `aad`. */
export function encrypt(key: Buffer, plaintext: string, aad: string): Buffer {
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([SEALED_V1]), iv, cipher.getAuthTag(), body]);
}

export function decrypt(key: Buffer, sealed: Uint8Array, aad: string): string {
  const data = Buffer.from(sealed);
  if (data[0] !== SEALED_V1) throw new Error("unknown sealed value version");
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, data.subarray(1, 13));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(data.subarray(13, 29));
  return Buffer.concat([decipher.update(data.subarray(29)), decipher.final()]).toString("utf8");
}

/** A key for one purpose, derived from the session secret. */
export const deriveKey = (secret: Buffer, purpose: string) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", secret, Buffer.alloc(0), purpose, 32));

/** Seals a short-lived JSON value into a cookie-safe string. Expired or tampered values open to undefined. */
export function sealJson(key: Buffer, value: unknown, ttlMs: number, purpose: string): string {
  const payload = JSON.stringify({ v: value, exp: Date.now() + ttlMs });
  return encrypt(key, payload, purpose).toString("base64url");
}

export function openJson<T>(key: Buffer, sealed: string, purpose: string): T | undefined {
  try {
    const { v, exp } = JSON.parse(decrypt(key, Buffer.from(sealed, "base64url"), purpose)) as {
      v: T;
      exp: number;
    };
    return exp > Date.now() ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The key a user's T3 server derives its workspace agent id with (PADDOCK_AGENT_ID_KEY): stable
 * for the user, so the id survives losing their files, and unpredictable to anyone else.
 */
export const agentIdKey = (sessionSecret: Buffer, userId: string) =>
  NodeCrypto.createHmac("sha256", deriveKey(sessionSecret, "padcode-agent-id"))
    .update(userId)
    .digest("hex");
