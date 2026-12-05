/** Router configuration, read once from the environment at start. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface RouterConfig {
  /** Public origin users reach, e.g. https://ade.paddockai.dev. Builds the OAuth redirect URI. */
  readonly publicUrl: URL;
  readonly host: string;
  readonly port: number;
  readonly clerk: {
    readonly issuer: string;
    readonly clientId: string;
    readonly clientSecret: string;
  };
  /** Paddock cloud-api base, e.g. https://api.staging.paddockai.dev/cloud/v1. */
  readonly cloudApiUrl: string;
  /** Paddock framework API the user's T3 server calls with the user's key. */
  readonly paddockBaseUrl: string;
  readonly databaseUrl: string;
  /** 32 bytes for AES-256-GCM over stored Paddock keys. */
  readonly keySecret: Buffer;
  /** Signs login state and derives each child's router secret. */
  readonly sessionSecret: Buffer;
  /** GCS bucket for users' state; unset keeps state on local disk only (tests and local dev). */
  readonly stateBucket: string | undefined;
  /** Where in the bucket users' prefixes start: `users/<id>` below it. */
  readonly statePrefix: string;
  readonly idleMs: number;
  readonly maxUsers: number;
  /** PADCODE_IOS_LOGIN=1 turns on the app sign-in (`/auth/paddock/start?client=ios`). */
  readonly iosLogin: boolean;
  /** V8 old-space cap of each user's server, in MB (idle RSS is ~450 MB). */
  readonly childHeapMb: number;
  /** Lease owner name: the pod name (required, so two pods never share one). */
  readonly podName: string;
  /** Root of the per-user directories (an emptyDir on GKE). */
  readonly dataDir: string;
  /** The T3 server entry, `node <t3Bin> serve`. */
  readonly t3Bin: string;
  readonly litestreamBin: string;
  /** Variables passed through to every user's T3 server (PADDOCK_HARNESS, PADDOCK_BOOTSTRAP_REPO). */
  readonly childEnv: Readonly<Record<string, string>>;
}

const CHILD_PASSTHROUGH = ["PADDOCK_HARNESS", "PADDOCK_BOOTSTRAP_REPO"] as const;

/** Secrets may come from the environment or, as the deployment mounts them, from files. */
const SECRET_NAMES = [
  "DATABASE_URL",
  "PADCODE_KEY_SECRET",
  "PADCODE_SESSION_SECRET",
  "CLERK_OAUTH_CLIENT_SECRET",
] as const;

/**
 * The environment with each secret filled in from `$PADCODE_SECRETS_DIR/<NAME>` (default
 * /etc/padcode/secrets) when the variable itself is unset.
 */
export function withSecretFiles(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dir = env.PADCODE_SECRETS_DIR?.trim() || "/etc/padcode/secrets";
  const filled: NodeJS.ProcessEnv = { ...env };
  for (const name of SECRET_NAMES) {
    if (filled[name]?.trim()) continue;
    const file = NodePath.join(dir, name);
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.statSync(file);
    } catch {
      continue; // Not mounted: `required` reports it if it is needed.
    }
    // Users' servers run as other uids on this pod: they must not be able to read it.
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`${file} is readable by group or others; mount it with mode 0400`);
    }
    filled[name] = NodeFS.readFileSync(file, "utf8").trim();
  }
  return filled;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** A secret given as 64 hex characters or base64 of 32 bytes. */
function secretBytes(env: NodeJS.ProcessEnv, name: string): Buffer {
  const value = required(env, name);
  const bytes = /^[0-9a-f]{64}$/i.test(value)
    ? Buffer.from(value, "hex")
    : Buffer.from(value, "base64");
  if (bytes.length !== 32) throw new Error(`${name} must be 32 bytes (64 hex or base64)`);
  return bytes;
}

function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

export function readConfig(source: NodeJS.ProcessEnv = process.env): RouterConfig {
  const env = withSecretFiles(source);
  const publicUrl = new URL(required(env, "PADCODE_PUBLIC_URL"));
  const childEnv: Record<string, string> = {};
  for (const name of CHILD_PASSTHROUGH) {
    const value = env[name]?.trim();
    if (value) childEnv[name] = value;
  }
  // `gs://bucket` or `gs://bucket/some/prefix`.
  const [bucket, ...prefix] = (env.PADCODE_STATE_BUCKET ?? "")
    .trim()
    .replace(/^gs:\/\//, "")
    .split("/")
    .filter(Boolean);
  return {
    publicUrl,
    host: env.PADCODE_HOST?.trim() || "0.0.0.0",
    port: positiveNumber(env, "PORT", 8080),
    clerk: {
      issuer: required(env, "CLERK_OAUTH_ISSUER").replace(/\/+$/, ""),
      clientId: required(env, "CLERK_OAUTH_CLIENT_ID"),
      clientSecret: required(env, "CLERK_OAUTH_CLIENT_SECRET"),
    },
    cloudApiUrl: required(env, "CLOUD_API_URL").replace(/\/+$/, ""),
    paddockBaseUrl: required(env, "PADDOCK_BASE_URL"),
    databaseUrl: required(env, "DATABASE_URL"),
    keySecret: secretBytes(env, "PADCODE_KEY_SECRET"),
    sessionSecret: secretBytes(env, "PADCODE_SESSION_SECRET"),
    stateBucket: bucket || undefined,
    statePrefix: prefix.map((part) => `${part}/`).join(""),
    idleMs: positiveNumber(env, "PADCODE_IDLE_MINUTES", 10) * 60_000,
    maxUsers: positiveNumber(env, "PADCODE_MAX_USERS", 12),
    iosLogin: env.PADCODE_IOS_LOGIN?.trim() === "1",
    childHeapMb: positiveNumber(env, "PADCODE_CHILD_HEAP_MB", 768),
    podName: required(env, "POD_NAME"),
    dataDir: env.PADCODE_DATA_DIR?.trim() || "/data",
    t3Bin: env.PADCODE_T3_BIN?.trim() || "/app/dist/bin.mjs",
    litestreamBin: env.PADCODE_LITESTREAM_BIN?.trim() || "litestream",
    childEnv,
  };
}
