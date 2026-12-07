// @effect-diagnostics globalTimers:off -- Promise-side backoff of a refused exec.
/**
 * Helpers for routing `/sandboxes/<agentId>/<path>` (T3's name for `<path>` in that agent's sandbox)
 * to Paddock: path translation, the env a remote command may get, errors, and collected exec.
 */
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";

import {
  paddockApi,
  parseSandboxPath,
  toSandboxVirtualPath,
  type SandboxLocation,
} from "@t3tools/provider-paddock/sandbox";

export { paddockApi, parseSandboxPath, toSandboxVirtualPath, type SandboxLocation };

export type PaddockClient = ReturnType<typeof paddockApi>;
export type ExecRequest = Parameters<PaddockClient["sandbox"]["exec"]>[1];
export type ExecResult = Awaited<ReturnType<PaddockClient["sandbox"]["exec"]>>;
export type ExecFrame =
  ReturnType<PaddockClient["sandbox"]["execStream"]> extends AsyncIterable<infer F> ? F : never;
export type WatchFrame =
  ReturnType<PaddockClient["sandbox"]["watch"]> extends AsyncIterable<infer F> ? F : never;
export type PtyConnection = Awaited<ReturnType<PaddockClient["sandbox"]["pty"]["attach"]>>;
export type FileEntry = Awaited<ReturnType<PaddockClient["files"]["write"]>>;

const VIRTUAL_PREFIX = /\/sandboxes\/(agt_[0-9a-z]{26})(?=\/|$|[^0-9a-z_])/g;

/**
 * Replaces each `/sandboxes/<agentId>` prefix inside `text` with the sandbox path it names, so
 * `-C /sandboxes/agt_x/w/repo` and `--git-dir=/sandboxes/agt_x/w/repo/.git` reach the sandbox as
 * `-C /w/repo` and `--git-dir=/w/repo/.git`. Fails on a path of another agent: one command runs
 * in one sandbox.
 */
export function toSandboxText(text: string, agentId: string): string {
  return text.replace(VIRTUAL_PREFIX, (match, id: string, offset: number) => {
    if (id !== agentId) {
      throw new Error(`A command for ${agentId} names a path of ${id}.`);
    }
    // `/sandboxes/agt_x` alone is the sandbox's root; `/sandboxes/agt_x/a` is `/a`.
    return text.charAt(offset + match.length) === "/" ? "" : "/";
  });
}

/** The first sandbox agent named by any of `texts`, at the start of a path or after `=`. */
export function findSandboxAgent(texts: ReadonlyArray<string>): string | undefined {
  for (const text of texts) {
    VIRTUAL_PREFIX.lastIndex = 0;
    const match = VIRTUAL_PREFIX.exec(text);
    if (match) {
      VIRTUAL_PREFIX.lastIndex = 0;
      return match[1];
    }
  }
  return undefined;
}

/**
 * Host-only variables that must not reach a sandbox even when a caller set them: they name the
 * server's own files and helpers (askpass scripts, trace files, Node options).
 */
const HOST_ONLY_ENV = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "USER",
  "LOGNAME",
  "PWD",
  "OLDPWD",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SHLVL",
  "HOSTNAME",
  "_",
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
  "WATCH_REPORT_DEPENDENCIES",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "SSH_AUTH_SOCK",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "GIT_TRACE2",
  "GIT_TRACE2_PERF",
  "PADDOCK_API_KEY",
  "PADDOCK_BASE_URL",
  // The sandbox's GITHUB_TOKEN is Paddock's placeholder; a real token must never replace it.
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
]);

/** Variables that name a file: sent only when it is in the command's own sandbox. */
const SANDBOX_FILE_ENV = new Set(["GIT_TRACE2_EVENT"]);

/**
 * Variables that move a repository's index or object store: a command that sets one outside its
 * own sandbox is refused, since Git without it would write the repository's own.
 */
const SANDBOX_LOCATION_ENV = new Set(["GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]);

/**
 * The part of a command's environment its caller set on purpose. T3 callers pass the whole server
 * environment plus their own variables; only a variable whose value differs from the server's own
 * is sent, so the sandbox keeps its login environment and never sees the server's secrets.
 * Sandbox paths in values are translated.
 */
export function remoteEnv(
  env: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined,
  agentId: string,
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (env === undefined) return out;
  for (const [key, raw] of Object.entries(env)) {
    if (raw === undefined || HOST_ONLY_ENV.has(key)) continue;
    const value = Redacted.isRedacted(raw) ? Redacted.value(raw) : raw;
    if (SANDBOX_FILE_ENV.has(key) && parseSandboxPath(value)?.agentId !== agentId) continue;
    if (hostEnv[key] === value) continue;
    if (SANDBOX_LOCATION_ENV.has(key) && parseSandboxPath(value)?.agentId !== agentId) {
      throw new Error(`A command for ${agentId} sets ${key} outside its sandbox: ${value}`);
    }
    out[key] = toSandboxText(value, agentId);
  }
  return out;
}

const statusTag = (cause: unknown): PlatformError.SystemErrorTag => {
  const error = cause as
    | { status?: unknown; code?: unknown; message?: unknown; details?: { reason?: unknown } }
    | undefined;
  const status = typeof error?.status === "number" ? error.status : undefined;
  const code = typeof error?.code === "string" ? error.code : undefined;
  const message = typeof error?.message === "string" ? error.message : "";
  if (status === 404 || code === "not_found") return "NotFound";
  if (status === 401 || status === 403) return "PermissionDenied";
  // A file read of a directory, or a listing of a file: `409 conflict` with reason `file_type`.
  if (error?.details?.reason === "file_type" || /not_a_directory/.test(message)) {
    return "BadResource";
  }
  if (/already exists|exists/.test(message) && status === 409) return "AlreadyExists";
  if (status === 408 || status === 504) return "TimedOut";
  if (status === 429 || status === 503) return "Busy";
  return "Unknown";
};

/** A Paddock or connection failure of `module.method` on `path`, as a `PlatformError`. */
export const toPlatformError =
  (module: string, method: string, path?: string) =>
  (cause: unknown): PlatformError.PlatformError =>
    PlatformError.isPlatformError(cause)
      ? cause
      : PlatformError.systemError({
          _tag: statusTag(cause),
          module,
          method,
          pathOrDescriptor: path,
          description: cause instanceof Error ? cause.message : String(cause),
          cause,
        });

/** The `_tag` a failed coreutils command's stderr names. */
function stderrTag(stderr: string): PlatformError.SystemErrorTag {
  if (/No such file or directory/i.test(stderr)) return "NotFound";
  if (/Permission denied|Operation not permitted/i.test(stderr)) return "PermissionDenied";
  if (/File exists/i.test(stderr)) return "AlreadyExists";
  if (/Directory not empty/i.test(stderr)) return "DirectoryNotEmpty";
  if (/Not a directory|Is a directory|Too many levels of symbolic links/i.test(stderr)) {
    return "BadResource";
  }
  if (/Device or resource busy/i.test(stderr)) return "Busy";
  return "Unknown";
}

/**
 * Paddock runs at most 16 execs at once per agent and refuses more with 429. T3 runs git, file
 * operations and searches side by side, so execs of one agent wait for one of these slots.
 */
const EXEC_SLOTS_PER_AGENT = 12;
const execSlots = new Map<string, { active: number; readonly waiting: Array<() => void> }>();

/** Waits for an exec slot of `agentId`; the returned function gives it back (once). */
export async function acquireExecSlot(agentId: string): Promise<() => void> {
  let slots = execSlots.get(agentId);
  if (slots === undefined) {
    slots = { active: 0, waiting: [] };
    execSlots.set(agentId, slots);
  }
  const held = slots;
  if (held.active < EXEC_SLOTS_PER_AGENT) held.active += 1;
  else await new Promise<void>((resolve) => held.waiting.push(resolve));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = held.waiting.shift();
    if (next) next();
    else if (--held.active === 0) execSlots.delete(agentId);
  };
}

const isRateLimited = (cause: unknown) =>
  (cause as { status?: unknown } | undefined)?.status === 429;

/**
 * Runs one command in the sandbox and collects its output. Exec does not run a shell; `command[0]`
 * is the program. A failed request is a `PlatformError` of `module.method` on `path`.
 */
export const execCollect = (
  agentId: string,
  request: ExecRequest,
  context: { readonly module: string; readonly method: string; readonly path?: string },
): Effect.Effect<ExecResult, PlatformError.PlatformError> =>
  Effect.tryPromise({
    try: async (signal) => {
      const release = await acquireExecSlot(agentId);
      try {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await paddockApi().sandbox.exec(agentId, request, { signal });
          } catch (cause) {
            // A refused exec never ran, so it is safe to send again.
            if (!isRateLimited(cause) || attempt >= 4 || signal.aborted) throw cause;
            await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
          }
        }
      } finally {
        release();
      }
    },
    catch: toPlatformError(context.module, context.method, context.path),
  });

/** Fails with the `_tag` of a nonzero exit's stderr; succeeds with stdout. */
export const execChecked = (
  agentId: string,
  request: ExecRequest,
  context: { readonly module: string; readonly method: string; readonly path?: string },
): Effect.Effect<string, PlatformError.PlatformError> =>
  Effect.flatMap(execCollect(agentId, request, context), (result) =>
    result.exitCode === 0
      ? Effect.succeed(result.stdout)
      : Effect.fail(
          PlatformError.systemError({
            _tag: stderrTag(result.stderr),
            module: context.module,
            method: context.method,
            pathOrDescriptor: context.path,
            description: result.stderr.trim().split("\n")[0] || `exit ${result.exitCode}`,
          }),
        ),
  );
