// @effect-diagnostics nodeBuiltinImport:off -- one synchronous HMAC for the agent id seed, and POSIX path math.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

/**
 * A Padcode workspace is a directory in the user's one Paddock sandbox, added by its path (`/x`,
 * `~/x`, or a bare name under the sandbox's workspace directory) and kept as the virtual
 * `/sandboxes/<agent id>/...` path. The sandbox's agent is created on first use.
 */
import {
  deriveAgentId,
  paddockApi,
  paddockEnvironment,
  parseSandboxPath,
  toSandboxVirtualPath,
} from "@t3tools/provider-paddock/sandbox";
import { createPadcodeAgent } from "@t3tools/provider-paddock/template";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { paddockBootstrapConfig } from "./bootstrap.ts";
import { latestSavedGitHubToken, runPaddockGitHubTokenSync } from "./githubToken.ts";

const posix = NodePath.posix;

/** The daemon's WorkDir in a Paddock sandbox: the files API root and the default exec cwd. */
export const SANDBOX_WORKSPACE = "/home/user/workspace";
const SANDBOX_HOME = "/home/user";

export class PaddockWorkspaceError extends Schema.TaggedError<PaddockWorkspaceError>()(
  "PaddockWorkspaceError",
  { step: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    const cause = this.cause as { message?: unknown } | undefined;
    return `Padcode could not ${this.step}${typeof cause?.message === "string" ? `: ${cause.message}` : ""}.`;
  }
}

const attempt = <A>(step: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new PaddockWorkspaceError({ step, cause }) });

/**
 * What an agent id is derived from. Agent ids are chosen by the client, so the seed is keyed by a
 * secret: under the Padcode router (one Paddock project per user) the router's per-user key, else
 * the server's Paddock API key. Two users' agents differ, and nobody can predict, and so
 * take, another user's id.
 */
export function agentIdSeed(
  name: string,
  project: { readonly id: string; readonly key: Uint8Array } | undefined,
): string {
  if (!project) return name;
  const mac = NodeCrypto.createHmac("sha256", project.key)
    .update(`${project.id}\n${name}`)
    .digest("hex");
  return `project:${mac}`;
}

/** The user's workspace agent: one per user (Paddock project), on Padcode's template. */
const WORKSPACE_AGENT_NAME = "padcode:workspace#padcode-template";

/**
 * The workspace agent's id in each generation. Paddock never reuses a deleted agent's id, so
 * when the agent of one generation was deleted the next generation's id replaces it.
 * Generation 0 is the seed's own id.
 */
export const workspaceAgentIds =
  (seed: string) =>
  (generation: number): string =>
    deriveAgentId(generation === 0 ? seed : `${seed}#${generation}`);

/**
 * The workspace agent's ids. Under the router they are keyed by the router's per-user key
 * (PADDOCK_AGENT_ID_KEY) over the user's project; otherwise by the server's Paddock API key.
 */
function workspaceAgentIdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): ((generation: number) => string) | undefined {
  const config = paddockBootstrapConfig(env);
  if (!config) return undefined;
  const key = config.agentIdKey ?? new TextEncoder().encode(env.PADDOCK_API_KEY?.trim() ?? "");
  return workspaceAgentIds(
    agentIdSeed(WORKSPACE_AGENT_NAME, { id: config.projectId ?? "local", key }),
  );
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Answers `get` with GITHUB_TOKEN, which in the sandbox holds Paddock's placeholder, not the token. */
const GIT_CREDENTIAL_HELPER =
  '!f() { test "$1" = get && test -n "$GITHUB_TOKEN" && printf "username=x-access-token\\npassword=%s\\n" "$GITHUB_TOKEN"; }; f';

/** Git in the sandbox: the GitHub credential helper and an identity for commits made from the app. */
const GIT_SETUP = [
  "set -e",
  // Git answers a credential prompt with the placeholder; Paddock replaces the header outside.
  `git config --global credential.https://github.com.helper ${shellQuote(GIT_CREDENTIAL_HELPER)}`,
  'git config --global user.name >/dev/null || git config --global user.name "Padcode"',
  'git config --global user.email >/dev/null || git config --global user.email "paddock-code@paddockai.dev"',
  `mkdir -p ${shellQuote(SANDBOX_WORKSPACE)}`,
].join("\n");

const refusedBinding = (error: PaddockWorkspaceError) => {
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return code === "unsupported" || code === "invalid_request";
};

const isAlreadyExists = (error: PaddockWorkspaceError) => {
  const cause = error.cause as { code?: unknown; status?: unknown } | undefined;
  return cause?.code === "already_exists" || cause?.code === "conflict" || cause?.status === 409;
};

const isIdOfDeletedAgent = (error: PaddockWorkspaceError) =>
  (error.cause as { details?: { reason?: unknown } } | undefined)?.details?.reason ===
  "agent_id_exists";

const agentExists = (agentId: string) =>
  attempt("read your Paddock agent", () =>
    paddockApi()
      .agents.get(agentId)
      .then(
        () => true,
        (cause: { code?: string }) => {
          if (cause?.code === "not_found") return false;
          throw cause;
        },
      ),
  );

/**
 * Creates the workspace agent `agentId` when it is new; another server creating it first is fine.
 * False when the id is taken but no agent of the user has it: the agent was deleted.
 */
const createWorkspaceAgent = Effect.fn("PaddockWorkspace.create")(function* (agentId: string) {
  if (yield* agentExists(agentId)) return true;
  const api = paddockApi();
  // Unknown before the token sync's first read: the sync sets it on the agent later.
  const githubToken = latestSavedGitHubToken();
  const request = { id: agentId, metadata: { app: "paddock-code", workspace: "default" } };
  const create = (token: string | undefined) =>
    attempt("create your Paddock agent", () => createPadcodeAgent(api, request, token));
  return yield* create(githubToken ?? undefined).pipe(
    // A deployment that cannot bind secrets (InstaBox) or a value Paddock refuses still gets its
    // agent, on the plain version.
    Effect.catchIf(
      (error) => typeof githubToken === "string" && refusedBinding(error),
      (error) =>
        Effect.logWarning("Paddock refused the agent's GitHub token", error).pipe(
          Effect.andThen(create(undefined)),
        ),
    ),
    Effect.tap(() => Effect.logInfo("Paddock workspace agent created", { agentId })),
    Effect.as(true),
    Effect.catchIf(isAlreadyExists, (error) =>
      agentExists(agentId).pipe(
        Effect.filterOrFail(
          (exists) => exists || isIdOfDeletedAgent(error),
          () => error,
        ),
      ),
    ),
  );
});

const MAX_WORKSPACE_AGENT_GENERATIONS = 64;

/** The first generation's workspace agent that exists or can be created. */
const resolveWorkspaceAgent = Effect.fn("PaddockWorkspace.resolve")(function* (
  agentIdAt: (generation: number) => string,
) {
  for (let generation = 0; generation < MAX_WORKSPACE_AGENT_GENERATIONS; generation++) {
    const agentId = agentIdAt(generation);
    if (yield* createWorkspaceAgent(agentId)) return agentId;
    yield* Effect.logWarning("Paddock workspace agent was deleted; using the next id", {
      agentId,
    });
  }
  return yield* new PaddockWorkspaceError({
    step: "create your Paddock agent",
    cause: new Error(`the last ${MAX_WORKSPACE_AGENT_GENERATIONS} workspace agents were deleted`),
  });
});

/** Readies git in the sandbox; idempotent, so it runs once per server process. */
const prepareSandbox = Effect.fn("PaddockWorkspace.prepare")(function* (agentId: string) {
  const result = yield* attempt("prepare your sandbox", () =>
    paddockApi().sandbox.exec(agentId, {
      command: ["bash", "-lc", GIT_SETUP],
      timeoutSeconds: 120,
    }),
  );
  if (result.exitCode !== 0)
    return yield* new PaddockWorkspaceError({
      step: "prepare your sandbox",
      cause: new Error(`exit ${result.exitCode}: ${(result.stderr || result.stdout).slice(-2000)}`),
    });
});

/** A path the user typed, as a path in the sandbox (see the module comment). */
export function sandboxPathOf(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "~") return SANDBOX_HOME;
  if (trimmed.startsWith("~/")) return posix.normalize(`${SANDBOX_HOME}/${trimmed.slice(2)}`);
  if (trimmed.startsWith("/")) return posix.normalize(trimmed);
  return posix.normalize(`${SANDBOX_WORKSPACE}/${trimmed}`);
}

// One per server process: every connection and service shares the agent and its readiness.
const lock = Semaphore.makeUnsafe(1);
let ready: { readonly first: string; readonly agentId: string } | undefined;

const readyAgentId = (first: string) => (ready?.first === first ? ready.agentId : undefined);

/** The workspace agent's id, after creating it if it is new and readying its sandbox. */
const ensureWorkspaceAgent = (agentIdAt: (generation: number) => string, first: string) =>
  lock.withPermits(1)(
    Effect.suspend(() => {
      const agentId = readyAgentId(first);
      if (agentId !== undefined) return Effect.succeed(agentId);
      return resolveWorkspaceAgent(agentIdAt).pipe(
        Effect.tap(prepareSandbox),
        Effect.tap((resolved) => Effect.sync(() => (ready = { first, agentId: resolved }))),
      );
    }),
  );

export class WorkspaceRootResolveError extends Schema.TaggedError<WorkspaceRootResolveError>()(
  "WorkspaceRootResolveError",
  { workspaceRoot: Schema.String, detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface SandboxWorkspaceRootsShape {
  /** A path the user entered, as the virtual path the server keeps (creating the agent if new). */
  readonly toStoredRoot: (path: string) => Effect.Effect<string, WorkspaceRootResolveError>;
  /** A kept virtual path of the user's sandbox, as the path the user sees in it. */
  readonly toUserPath: (path: string) => string;
  /** Whether a kept virtual path is in a sandbox whose agent was deleted; false when unknown. */
  readonly isInDeletedSandbox: (path: string) => Effect.Effect<boolean>;
}

export function makeSandboxWorkspaceRoots(
  agentIdAt: (generation: number) => string,
): SandboxWorkspaceRootsShape {
  const first = agentIdAt(0);
  return {
    toStoredRoot: (path) => {
      const trimmed = path.trim();
      // Normalized, so `..` cannot climb out of /sandboxes/<agent id> into a local path.
      const location = parseSandboxPath(trimmed);
      if (location) return Effect.succeed(toSandboxVirtualPath(location.agentId, location.path));
      return ensureWorkspaceAgent(agentIdAt, first).pipe(
        Effect.map((agentId) => toSandboxVirtualPath(agentId, sandboxPathOf(trimmed))),
        Effect.mapError(
          (cause) =>
            new WorkspaceRootResolveError({ workspaceRoot: path, detail: cause.message, cause }),
        ),
      );
    },
    toUserPath: (path) => {
      const location = parseSandboxPath(path);
      return location?.agentId === (readyAgentId(first) ?? first) ? location.path : path;
    },
    isInDeletedSandbox: (path) => {
      const location = parseSandboxPath(path);
      if (!location) return Effect.succeed(false);
      return agentExists(location.agentId).pipe(
        Effect.map((exists) => !exists),
        Effect.orElseSucceed(() => false),
      );
    },
  };
}

/**
 * Set when Paddock is configured: every workspace root is a directory in the user's sandbox.
 * Project creation and updates (from any client, the HTTP API or MCP), folder browsing and the
 * server config read it; clones are refused.
 */
export class SandboxWorkspaceRoots extends Context.Reference<
  SandboxWorkspaceRootsShape | undefined
>("t3/paddock/SandboxWorkspaceRoots", {
  defaultValue: () => {
    const agentIdAt = paddockEnvironment() ? workspaceAgentIdsFromEnv() : undefined;
    return agentIdAt === undefined ? undefined : makeSandboxWorkspaceRoots(agentIdAt);
  },
}) {}

/** The Padcode agents in the user's project: the workspace agent and older repository agents. */
const listPadcodeAgents = attempt("list your Paddock agents", async () => {
  const ids: Array<string> = [];
  for await (const agent of paddockApi().agents.list({ limit: 100 })) {
    if (agent.metadata?.app === "paddock-code") ids.push(agent.id);
  }
  return ids;
});

/** Keeps the Padcode agents' GitHub token in step with Settings; runs for the server's lifetime. */
export const runWorkspaceGitHubTokenSync = Effect.suspend(() =>
  paddockBootstrapConfig() ? runPaddockGitHubTokenSync(listPadcodeAgents) : Effect.void,
);
