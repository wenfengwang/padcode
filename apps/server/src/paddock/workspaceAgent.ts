// @effect-diagnostics nodeBuiltinImport:off -- POSIX path math.
import * as NodePath from "node:path";

/**
 * A machine is a Paddock agent marked by `metadata.app` and named by `metadata.machineName`.
 * A workspace root is `/sandboxes/<agent id>/<path>` on its machine; a path typed without a
 * machine goes to the user's first machine, created on first use.
 */
import type { Machine } from "@t3tools/contracts";
import {
  paddockApi,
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

const PADCODE_APP = "paddock-code";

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

const fail = (step: string, message: string) =>
  Effect.fail(new PaddockWorkspaceError({ step, cause: new Error(message) }));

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

interface PaddockAgent {
  readonly id: string;
  readonly metadata: Record<string, unknown> | null;
  readonly createdAt: string;
}

const isMachineAgent = (agent: PaddockAgent) => agent.metadata?.app === PADCODE_APP;

const machineNameOf = (agent: PaddockAgent) => {
  const name = agent.metadata?.machineName;
  return typeof name === "string" ? name.trim() : "";
};

const listMachineAgents = attempt("list your machines", async () => {
  const agents: Array<PaddockAgent> = [];
  for await (const agent of paddockApi().agents.list({ limit: 100 })) {
    if (isMachineAgent(agent)) agents.push(agent);
  }
  return agents.toSorted(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
  );
});

const toMachines = (agents: ReadonlyArray<PaddockAgent>): Array<Machine> =>
  agents.map((agent, index) => ({
    id: agent.id,
    name: machineNameOf(agent) || `Machine ${index + 1}`,
    createdAt: agent.createdAt,
  }));

const nextMachineName = (machines: ReadonlyArray<Machine>) => {
  const taken = new Set(machines.map((machine) => machine.name));
  let number = machines.length + 1;
  while (taken.has(`Machine ${number}`)) number++;
  return `Machine ${number}`;
};

const readMachineAgent = (machineId: string) =>
  attempt("read the machine", () => paddockApi().agents.get(machineId)).pipe(
    Effect.filterOrFail(
      isMachineAgent,
      () =>
        new PaddockWorkspaceError({
          step: "find the machine",
          cause: new Error(`${machineId} is not a Padcode machine`),
        }),
    ),
  );

/** Readies git in the sandbox; idempotent. */
const prepareSandbox = Effect.fn("PaddockWorkspace.prepare")(function* (agentId: string) {
  const result = yield* attempt("prepare your sandbox", () =>
    paddockApi().sandbox.exec(agentId, {
      command: ["bash", "-lc", GIT_SETUP],
      timeoutSeconds: 120,
    }),
  );
  if (result.exitCode !== 0)
    return yield* fail(
      "prepare your sandbox",
      `exit ${result.exitCode}: ${(result.stderr || result.stdout).slice(-2000)}`,
    );
});

/** A path the user typed, as a path in the sandbox (see the module comment). */
export function sandboxPathOf(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "~") return SANDBOX_HOME;
  if (trimmed.startsWith("~/")) return posix.normalize(`${SANDBOX_HOME}/${trimmed.slice(2)}`);
  if (trimmed.startsWith("/")) return posix.normalize(trimmed);
  return posix.normalize(`${SANDBOX_WORKSPACE}/${trimmed}`);
}

export class WorkspaceRootResolveError extends Schema.TaggedError<WorkspaceRootResolveError>()(
  "WorkspaceRootResolveError",
  { workspaceRoot: Schema.String, detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface SandboxWorkspaceRootsShape {
  /** A path the user entered, as the virtual path the server keeps (creating a first machine if none). */
  readonly toStoredRoot: (path: string) => Effect.Effect<string, WorkspaceRootResolveError>;
  /** A kept virtual path on any machine, as the path the user sees in that machine's sandbox. */
  readonly toUserPath: (path: string) => string;
  /** Whether a kept virtual path is in a sandbox whose agent was deleted; false when unknown. */
  readonly isInDeletedSandbox: (path: string) => Effect.Effect<boolean>;
  /** The user's machines, oldest first; creates the first one when there is none. */
  readonly listMachines: Effect.Effect<ReadonlyArray<Machine>, PaddockWorkspaceError>;
  /** Creates a machine on Padcode's template and readies its sandbox. */
  readonly createMachine: (name?: string) => Effect.Effect<Machine, PaddockWorkspaceError>;
  readonly renameMachine: (
    machineId: string,
    name: string,
  ) => Effect.Effect<Machine, PaddockWorkspaceError>;
  /** Deletes the machine's agent, its sandbox and every file in it. */
  readonly deleteMachine: (machineId: string) => Effect.Effect<void, PaddockWorkspaceError>;
}

export function makeSandboxWorkspaceRoots(): SandboxWorkspaceRootsShape {
  const lock = Semaphore.makeUnsafe(1);
  let firstMachineId: string | undefined;

  const createMachineAgent = Effect.fn("PaddockWorkspace.createMachine")(function* (name: string) {
    const api = paddockApi();
    // Unknown before the token sync's first read: the sync sets it on the agent later.
    const githubToken = latestSavedGitHubToken();
    const request = { metadata: { app: PADCODE_APP, machineName: name } };
    const create = (token: string | undefined) =>
      attempt("create the machine", () => createPadcodeAgent(api, request, token));
    const agent = yield* create(githubToken ?? undefined).pipe(
      // A deployment that cannot bind secrets (InstaBox) or a value Paddock refuses still gets
      // its agent, on the plain version.
      Effect.catchIf(
        (error) => typeof githubToken === "string" && refusedBinding(error),
        (error) =>
          Effect.logWarning("Paddock refused the agent's GitHub token", error).pipe(
            Effect.andThen(create(undefined)),
          ),
      ),
    );
    yield* Effect.logInfo("Padcode machine created", { agentId: agent.id });
    yield* prepareSandbox(agent.id);
    return agent;
  });

  const listMachines = lock.withPermits(1)(
    Effect.gen(function* () {
      const agents = yield* listMachineAgents;
      if (agents.length > 0) return toMachines(agents);
      return toMachines([yield* createMachineAgent("Machine 1")]);
    }),
  );

  /** The first machine, readied once per server process, for paths typed without a machine. */
  const firstMachine = lock.withPermits(1)(
    Effect.gen(function* () {
      if (firstMachineId !== undefined) return firstMachineId;
      const [oldest] = yield* listMachineAgents;
      if (oldest === undefined) {
        firstMachineId = (yield* createMachineAgent("Machine 1")).id;
      } else {
        yield* prepareSandbox(oldest.id);
        firstMachineId = oldest.id;
      }
      return firstMachineId;
    }),
  );

  return {
    toStoredRoot: (path) => {
      const trimmed = path.trim();
      // Normalized, so `..` cannot climb out of /sandboxes/<agent id> into a local path.
      const location = parseSandboxPath(trimmed);
      if (location) return Effect.succeed(toSandboxVirtualPath(location.agentId, location.path));
      return firstMachine.pipe(
        Effect.map((agentId) => toSandboxVirtualPath(agentId, sandboxPathOf(trimmed))),
        Effect.mapError(
          (cause) =>
            new WorkspaceRootResolveError({ workspaceRoot: path, detail: cause.message, cause }),
        ),
      );
    },
    toUserPath: (path) => parseSandboxPath(path)?.path ?? path,
    isInDeletedSandbox: (path) => {
      const location = parseSandboxPath(path);
      if (!location) return Effect.succeed(false);
      return attempt("read the machine", () => paddockApi().agents.get(location.agentId)).pipe(
        Effect.as(false),
        Effect.catch((error) =>
          Effect.succeed((error.cause as { code?: unknown } | undefined)?.code === "not_found"),
        ),
      );
    },
    listMachines,
    createMachine: (name) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const machineName = name?.trim() || nextMachineName(toMachines(yield* listMachineAgents));
          const agent = yield* createMachineAgent(machineName);
          return { id: agent.id, name: machineName, createdAt: agent.createdAt };
        }),
      ),
    renameMachine: Effect.fn("PaddockWorkspace.renameMachine")(function* (machineId, name) {
      const trimmed = name.trim();
      if (trimmed === "") return yield* fail("rename the machine", "the name is empty");
      yield* readMachineAgent(machineId);
      const agent = yield* attempt("rename the machine", () =>
        paddockApi().agents.update(machineId, { metadata: { machineName: trimmed } }),
      );
      return { id: agent.id, name: trimmed, createdAt: agent.createdAt };
    }),
    deleteMachine: (machineId) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          yield* readMachineAgent(machineId);
          yield* attempt("delete the machine", () => paddockApi().agents.delete(machineId));
          yield* Effect.logInfo("Padcode machine deleted", { agentId: machineId });
          if (firstMachineId === machineId) firstMachineId = undefined;
        }),
      ),
  };
}

let processRoots: SandboxWorkspaceRootsShape | undefined;

/**
 * Set when Paddock is configured: every workspace root is a directory on one of the user's
 * machines. Project creation and updates (from any client, the HTTP API or MCP), folder
 * browsing, the machines API and the server config read it; clones are refused. One per server
 * process: every connection and service shares the machines' state.
 */
export class SandboxWorkspaceRoots extends Context.Reference<
  SandboxWorkspaceRootsShape | undefined
>("t3/paddock/SandboxWorkspaceRoots", {
  defaultValue: () =>
    paddockBootstrapConfig() ? (processRoots ??= makeSandboxWorkspaceRoots()) : undefined,
}) {}

const listMachineIds = listMachineAgents.pipe(
  Effect.map((agents) => agents.map((agent) => agent.id)),
);

/** Keeps the machines' GitHub token in step with Settings; runs for the server's lifetime. */
export const runWorkspaceGitHubTokenSync = Effect.suspend(() =>
  paddockBootstrapConfig() ? runPaddockGitHubTokenSync(listMachineIds) : Effect.void,
);
