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
  parseSandboxPath,
  paddockApi,
  toSandboxVirtualPath,
} from "@t3tools/provider-paddock/sandbox";
import { createPadcodeAgent } from "@t3tools/provider-paddock/template";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { paddockBootstrapConfig } from "./bootstrap.ts";
import { readSavedGitHubToken, runPaddockGitHubTokenSync } from "./githubToken.ts";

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
 * a random secret of this data directory. Two users' agents differ, and nobody can predict, and so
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

const workspaceAgentId = Effect.fn("PaddockWorkspace.agentId")(function* () {
  const config = paddockBootstrapConfig();
  const id = config?.projectId ?? "local";
  if (config?.agentIdKey !== undefined) {
    return deriveAgentId(agentIdSeed(WORKSPACE_AGENT_NAME, { id, key: config.agentIdKey }));
  }
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const key = yield* secrets
    .getOrCreateRandom("paddock-agent-id-seed", 32)
    .pipe(
      Effect.mapError(
        (cause) => new PaddockWorkspaceError({ step: "read the agent id seed", cause }),
      ),
    );
  return deriveAgentId(agentIdSeed(WORKSPACE_AGENT_NAME, { id, key }));
});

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

/** Creates the workspace agent when it is new, and readies git in its sandbox. */
const createWorkspaceAgent = Effect.fn("PaddockWorkspace.create")(function* (agentId: string) {
  const api = paddockApi();
  const existing = yield* attempt("read your Paddock agent", () =>
    api.agents.get(agentId).catch((cause: { code?: string }) => {
      if (cause?.code === "not_found") return undefined;
      throw cause;
    }),
  );
  if (existing) return;
  // Unreadable (a locked secret provider) counts as none; the token sync sets it later.
  const githubToken = yield* readSavedGitHubToken.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read the saved GitHub token", cause).pipe(Effect.as(null)),
    ),
  );
  const request = { id: agentId, metadata: { app: "paddock-code", workspace: "default" } };
  yield* attempt("create your Paddock agent", () =>
    createPadcodeAgent(api, request, githubToken ?? undefined),
  ).pipe(
    // A deployment that cannot bind secrets (InstaBox) or a value Paddock refuses still gets its
    // agent, on the plain version.
    Effect.catchIf(
      (error) => githubToken !== null && refusedBinding(error),
      (error) =>
        Effect.logWarning("Paddock refused the agent's GitHub token", error).pipe(
          Effect.andThen(
            attempt("create your Paddock agent", () => createPadcodeAgent(api, request, undefined)),
          ),
        ),
    ),
  );
  const result = yield* attempt("prepare your sandbox", () =>
    api.sandbox.exec(agentId, { command: ["bash", "-lc", GIT_SETUP], timeoutSeconds: 120 }),
  );
  if (result.exitCode !== 0)
    return yield* new PaddockWorkspaceError({
      step: "prepare your sandbox",
      cause: new Error(`exit ${result.exitCode}: ${(result.stderr || result.stdout).slice(-2000)}`),
    });
  yield* Effect.logInfo("Paddock workspace agent created", { agentId });
});

/** A path the user typed, as a path in the sandbox (see the module comment). */
export function sandboxPathOf(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "~") return SANDBOX_HOME;
  if (trimmed.startsWith("~/")) return posix.normalize(`${SANDBOX_HOME}/${trimmed.slice(2)}`);
  if (trimmed.startsWith("/")) return posix.normalize(trimmed);
  return posix.normalize(`${SANDBOX_WORKSPACE}/${trimmed}`);
}

export const makeWorkspaceAgent = Effect.gen(function* () {
  const lock = yield* Semaphore.make(1);
  let ready: string | undefined;
  /** The workspace agent's id, after creating it if it is new. */
  const ensure = lock.withPermits(1)(
    Effect.suspend(() =>
      ready !== undefined
        ? Effect.succeed(ready)
        : workspaceAgentId().pipe(
            Effect.tap(createWorkspaceAgent),
            Effect.tap((agentId) => Effect.sync(() => (ready = agentId))),
          ),
    ),
  );
  /** A path the user typed, as the virtual path of the workspace agent's sandbox. */
  const toVirtualPath = (path: string) =>
    parseSandboxPath(path.trim())
      ? Effect.succeed(path)
      : ensure.pipe(Effect.map((agentId) => toSandboxVirtualPath(agentId, sandboxPathOf(path))));
  /** A virtual path of the workspace agent's sandbox, as the user's path in it. */
  const toUserPath = (virtualPath: string) =>
    ensure.pipe(
      Effect.map((agentId) => {
        const location = parseSandboxPath(virtualPath);
        return location?.agentId === agentId ? location.path : virtualPath;
      }),
    );
  return { ensure, toVirtualPath, toUserPath } as const;
});

/** The workspace agent, once it exists: the one agent whose GitHub token this server keeps. */
const existingWorkspaceAgent = workspaceAgentId().pipe(
  Effect.flatMap((agentId) =>
    attempt("read your Paddock agent", () =>
      paddockApi()
        .agents.get(agentId)
        .then(
          () => [agentId],
          (cause: { code?: string }) => {
            if (cause?.code === "not_found") return [];
            throw cause;
          },
        ),
    ),
  ),
);

/** Keeps the workspace agent's GitHub token in step with Settings; runs for the server's lifetime. */
export const runWorkspaceGitHubTokenSync = Effect.suspend(() =>
  paddockBootstrapConfig() ? runPaddockGitHubTokenSync(existingWorkspaceAgent) : Effect.void,
);
