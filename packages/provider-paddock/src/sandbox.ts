// @effect-diagnostics nodeBuiltinImport:off -- path math and hashing for ids; acceptance fault-injection markers.
// @effect-diagnostics globalFetch:off
// @effect-diagnostics globalConsole:off
// @effect-diagnostics globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { Paddock } from "@paddockai/server";

/**
 * T3 paths of Paddock sandboxes. A project root or worktree on the T3 side is
 * `/sandboxes/<agentId>/<sandbox path without its leading slash>`, so the agent is found from
 * the path alone: `/sandboxes/agt_01.../home/user/workspace/repo` is `/home/user/workspace/repo`
 * (the daemon's WorkDir is /home/user/workspace) in that agent's sandbox. Paths without the prefix
 * stay local to the T3 server.
 */
export const SANDBOX_ROOT = "/sandboxes";

const AGENT_ID = /^agt_[0-9a-z]{26}$/;

export interface SandboxLocation {
  readonly agentId: string;
  /** Absolute, normalized path inside the sandbox. */
  readonly path: string;
}

export function isSandboxPath(path: string): boolean {
  return parseSandboxPath(path) !== undefined;
}

export function parseSandboxPath(path: string): SandboxLocation | undefined {
  if (!path.startsWith(`${SANDBOX_ROOT}/`)) return undefined;
  const rest = path.slice(SANDBOX_ROOT.length + 1);
  const slash = rest.indexOf("/");
  const agentId = slash < 0 ? rest : rest.slice(0, slash);
  if (!AGENT_ID.test(agentId)) return undefined;
  const inner = slash < 0 ? "/" : rest.slice(slash);
  return { agentId, path: NodePath.posix.normalize(inner || "/") };
}

export function toSandboxVirtualPath(agentId: string, sandboxPath: string): string {
  const normalized = NodePath.posix.normalize(
    sandboxPath.startsWith("/") ? sandboxPath : `/${sandboxPath}`,
  );
  return normalized === "/"
    ? `${SANDBOX_ROOT}/${agentId}`
    : `${SANDBOX_ROOT}/${agentId}${normalized}`;
}

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/**
 * A Paddock id (`<prefix>_<26 chars>`, the layout of the SDK's newId) whose time part is `timeMs`
 * and whose random part is the first 80 bits of sha256(seed). The same seed and time give the
 * same id, so a create or send retried with it is recognized by Paddock as the same request.
 */
export function deriveId(prefix: string, seed: string, timeMs: number): string {
  const random = NodeCrypto.createHash("sha256").update(seed).digest().subarray(0, 10);
  let n = BigInt(Math.max(0, Math.floor(timeMs))) & 0xffffffffffffn;
  for (const [i, x] of random.entries()) {
    let byte = BigInt(x);
    if (i === 0) byte = (byte & 0x0fn) | 0x70n;
    if (i === 2) byte = (byte & 0x3fn) | 0x80n;
    n = (n << 8n) | byte;
  }
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = ALPHABET.charAt(Number(n & 31n)) + out;
    n >>= 5n;
  }
  return `${prefix}_${out}`;
}

/** Fixed time part of derived agent ids, so an agent id depends only on its seed. */
const AGENT_ID_EPOCH_MS = Date.UTC(2026, 0, 1);

/** The agent that holds the checkout of `repoUrl` for this T3 server (one sandbox per checkout). */
export function deriveAgentId(seed: string): string {
  return deriveId("agt", `paddock-code:agent:${seed}`, AGENT_ID_EPOCH_MS);
}

/** The Paddock message id of a T3 message: retries of its send are answered with the first receipt. */
export function deriveMessageId(t3MessageId: string, createdAtMs: number): string {
  return deriveId("msg", `paddock-code:message:${t3MessageId}`, createdAtMs);
}

export interface PaddockEnvironment {
  readonly apiKey: string;
  readonly baseUrl: string;
}

export function paddockEnvironment(
  env: Record<string, string | undefined> = process.env,
): PaddockEnvironment | undefined {
  const apiKey = env.PADDOCK_API_KEY?.trim();
  if (!apiKey) return undefined;
  return {
    apiKey,
    baseUrl: env.PADDOCK_BASE_URL?.trim() || "https://api.paddockai.dev/v1",
  };
}

let shared: Paddock | undefined;
let override: Paddock | undefined;

/**
 * The server's one Paddock client, built from PADDOCK_API_KEY and PADDOCK_BASE_URL. Credentials are
 * always passed explicitly: the SDK must never fall back to a CLI credentials file on the host.
 */
export function paddockApi(): Paddock {
  if (override) return override;
  if (shared) return shared;
  const env = paddockEnvironment();
  if (!env) throw new Error("PADDOCK_API_KEY is not set; the Paddock provider is unavailable.");
  const fetch = faultInjectingFetch(process.env);
  shared = new Paddock({ apiKey: env.apiKey, baseUrl: env.baseUrl, ...(fetch ? { fetch } : {}) });
  return shared;
}

const isSend = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  (init?.method ?? "GET").toUpperCase() === "POST" &&
  /\/agents\/[^/]+\/messages$/.test(new URL(String(input instanceof Request ? input.url : input)).pathname);

/**
 * Acceptance fault injection (plan §10, m1-retry), off unless its variables are set:
 * - PADDOCK_FAULT_DROP_SEND_RESPONSES=N: the first N send responses are dropped after Paddock
 *   handled them, so the SDK retries the send with the same Idempotency-Key and message id.
 * - PADDOCK_FAULT_EXIT_AFTER_SEND=<marker file>: the process exits right after the first send
 *   Paddock accepted, before T3 records it, unless the marker file exists (it is created first).
 */
export function faultInjectingFetch(env: Record<string, string | undefined>): typeof fetch | undefined {
  let drops = Number(env.PADDOCK_FAULT_DROP_SEND_RESPONSES ?? 0) || 0;
  const exitMarker = env.PADDOCK_FAULT_EXIT_AFTER_SEND?.trim();
  if (drops <= 0 && !exitMarker) return undefined;
  return async (input, init) => {
    const response = await globalThis.fetch(input, init);
    if (!isSend(input, init) || !response.ok) return response;
    if (drops > 0) {
      drops--;
      console.warn("paddock fault injection: dropping a send response");
      throw new TypeError("fetch failed (paddock fault injection)");
    }
    if (exitMarker && !NodeFs.existsSync(exitMarker)) {
      NodeFs.writeFileSync(exitMarker, new Date().toISOString());
      console.warn("paddock fault injection: exiting after a send");
      process.exit(75);
    }
    return response;
  };
}

/** Tests replace the client with one pointed at a fake server. */
export function setPaddockApiForTesting(client: Paddock | undefined): void {
  override = client;
}
