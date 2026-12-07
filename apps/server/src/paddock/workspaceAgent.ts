// @effect-diagnostics nodeBuiltinImport:off -- POSIX path math.
/**
 * A machine is a Paddock agent marked by `metadata.app` and named by `metadata.machineName`.
 * A workspace root is `/sandboxes/<agent id>/<path>` on its machine.
 */
import * as NodePath from "node:path";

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

const machineNameOf = (agent: PaddockAgent) => {
  const name = agent.metadata?.machineName;
  return typeof name === "string" ? name.trim() : "";
};

const byAge = (left: PaddockAgent, right: PaddockAgent) =>
  left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);

const isPadcodeAgent = (agent: PaddockAgent) => agent.metadata?.app === PADCODE_APP;

const listPadcodeAgents = attempt("list your machines", async () => {
  const agents: Array<PaddockAgent> = [];
  for await (const agent of paddockApi().agents.list({ limit: 100 })) {
    if (isPadcodeAgent(agent)) agents.push(agent);
  }
  return agents.toSorted(byAge);
});

const rankMachines = (
  agents: ReadonlyArray<PaddockAgent>,
  inUse: ReadonlyArray<string>,
): Array<PaddockAgent> => {
  const machines = agents.filter(
    (agent) => agent.metadata?.repo === undefined || inUse.includes(agent.id),
  );
  const first =
    inUse.map((id) => machines.find((agent) => agent.id === id)).find((agent) => agent) ??
    machines.find((agent) => agent.metadata?.workspace === "default") ??
    machines[0];
  return first === undefined ? [] : [first, ...machines.filter((agent) => agent !== first)];
};

const nextMachineName = (taken: ReadonlyArray<string>) => {
  let number = taken.length + 1;
  while (taken.includes(`Machine ${number}`)) number++;
  return `Machine ${number}`;
};

const readMachineAgent = (machineId: string) =>
  attempt("read the machine", () => paddockApi().agents.get(machineId)).pipe(
    Effect.filterOrFail(
      isPadcodeAgent,
      () =>
        new PaddockWorkspaceError({
          step: "find the machine",
          cause: new Error(`${machineId} is not a Padcode machine`),
        }),
    ),
  );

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

/** A path the user typed on a machine, as a path in its sandbox: `~` is the sandbox's home. */
export function sandboxPathOf(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "~") return SANDBOX_HOME;
  if (trimmed.startsWith("~/")) return posix.normalize(`${SANDBOX_HOME}/${trimmed.slice(2)}`);
  if (trimmed.startsWith("/")) return posix.normalize(trimmed);
  return posix.normalize(`${SANDBOX_WORKSPACE}/${trimmed}`);
}

export const machineIdOf = (path: string): string | undefined =>
  parseSandboxPath(path.trim())?.agentId;

export function toStoredRoot(path: string, machineId: string): string {
  const trimmed = path.trim();
  const location = parseSandboxPath(trimmed);
  return location
    ? toSandboxVirtualPath(location.agentId, location.path)
    : toSandboxVirtualPath(machineId, sandboxPathOf(trimmed));
}

export const toUserPath = (path: string): string => parseSandboxPath(path)?.path ?? path;

export const machinesInUse = (
  workspaces: ReadonlyArray<{ readonly workspaceRoot: string; readonly updatedAt: string }>,
): Array<string> => {
  const ids: Array<string> = [];
  for (const workspace of workspaces.toSorted((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  )) {
    const id = machineIdOf(workspace.workspaceRoot);
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids;
};

export const readMachinesInUse = <E>(
  workspaces: Effect.Effect<
    ReadonlyArray<{ readonly workspaceRoot: string; readonly updatedAt: string }>,
    E
  >,
) =>
  workspaces.pipe(
    Effect.map(machinesInUse),
    Effect.mapError((cause) => new PaddockWorkspaceError({ step: "read your workspaces", cause })),
  );

export class WorkspaceRootResolveError extends Schema.TaggedError<WorkspaceRootResolveError>()(
  "WorkspaceRootResolveError",
  { workspaceRoot: Schema.String, detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * The user's machines. `inUse` is `machinesInUse` of the user's workspaces: the first machine is
 * the one the latest workspace is on, else the agent marked `workspace: "default"`, else the
 * oldest. An agent marked with a `repo` is a machine only while a workspace is on it.
 */
export interface SandboxWorkspaceRootsShape {
  /** Whether a kept virtual path is in a sandbox whose agent was deleted; false when unknown. */
  readonly isInDeletedSandbox: (path: string) => Effect.Effect<boolean>;
  /** The first machine; created when the user has none. */
  readonly firstMachine: (
    inUse: ReadonlyArray<string>,
  ) => Effect.Effect<string, PaddockWorkspaceError>;
  /** The machine `root` is on, or the first machine when it names none or a deleted one. */
  readonly machineFor: (
    root: string | undefined,
    inUse: ReadonlyArray<string>,
  ) => Effect.Effect<string, PaddockWorkspaceError>;
  /** The first machine, or undefined when the user has none; creates nothing. */
  readonly findFirstMachine: (
    inUse: ReadonlyArray<string>,
  ) => Effect.Effect<string | undefined, PaddockWorkspaceError>;
  /** Readies git in the machine's sandbox before a workspace is kept on it; once per process. */
  readonly ready: (machineId: string) => Effect.Effect<void, PaddockWorkspaceError>;
  /** The first machine, then the others oldest first. */
  readonly listMachines: (
    inUse: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<Machine>, PaddockWorkspaceError>;
  /** Creates a machine on Padcode's template, named after the machines `listMachines` gives. */
  readonly createMachine: (
    inUse: ReadonlyArray<string>,
    name?: string,
  ) => Effect.Effect<Machine, PaddockWorkspaceError>;
  readonly renameMachine: (
    machineId: string,
    name: string,
  ) => Effect.Effect<Machine, PaddockWorkspaceError>;
  /** Deletes the machine's agent, its sandbox and every file in it. */
  readonly deleteMachine: (machineId: string) => Effect.Effect<void, PaddockWorkspaceError>;
}

export function makeSandboxWorkspaceRoots(): SandboxWorkspaceRootsShape {
  const lock = Semaphore.makeUnsafe(1);
  const prepared = new Set<string>();

  const createMachineAgent = Effect.fn("PaddockWorkspace.createMachine")(function* (name: string) {
    const api = paddockApi();
    const githubToken = latestSavedGitHubToken();
    const request = { metadata: { app: PADCODE_APP, machineName: name } };
    const create = (token: string | undefined) =>
      attempt("create the machine", () => createPadcodeAgent(api, request, token));
    const agent = yield* create(githubToken ?? undefined).pipe(
      Effect.catchIf(
        (error) => typeof githubToken === "string" && refusedBinding(error),
        (error) =>
          Effect.logWarning("Paddock refused the agent's GitHub token", error).pipe(
            Effect.andThen(create(undefined)),
          ),
      ),
    );
    yield* Effect.logInfo("Padcode machine created", { agentId: agent.id });
    return agent;
  });

  const ready = Effect.fn("PaddockWorkspace.ready")(function* (agentId: string) {
    if (prepared.has(agentId)) return;
    yield* prepareSandbox(agentId);
    prepared.add(agentId);
  });

  const createFirstMachine = (inUse: ReadonlyArray<string>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const [existing] = rankMachines(yield* listPadcodeAgents, inUse);
        if (existing !== undefined) return existing.id;
        const created = yield* createMachineAgent("Machine 1");
        const [oldest] = rankMachines(yield* listPadcodeAgents, []).toSorted(byAge);
        if (oldest === undefined || oldest.id === created.id) return created.id;
        yield* attempt("remove a duplicate machine", () => paddockApi().agents.delete(created.id));
        yield* Effect.logInfo("Padcode machine created twice; kept the older", {
          agentId: oldest.id,
          removed: created.id,
        });
        return oldest.id;
      }),
    );

  const findFirstMachine = (inUse: ReadonlyArray<string>) =>
    listPadcodeAgents.pipe(Effect.map((agents) => rankMachines(agents, inUse)[0]?.id));

  const nameMachines = Effect.fn("PaddockWorkspace.nameMachines")(function* (
    agents: ReadonlyArray<PaddockAgent>,
  ) {
    const taken = agents.map(machineNameOf).filter((name) => name !== "");
    const machines: Array<Machine> = [];
    for (const agent of agents) {
      let name = machineNameOf(agent);
      if (name === "") {
        name = nextMachineName(taken);
        taken.push(name);
        const machineName = name;
        yield* attempt("name the machine", () =>
          paddockApi().agents.update(agent.id, { metadata: { machineName } }),
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Padcode could not name a machine", { agentId: agent.id, error }),
          ),
        );
      }
      machines.push({ id: agent.id, name, createdAt: agent.createdAt });
    }
    return machines;
  });

  const listMachines = (inUse: ReadonlyArray<string>) =>
    lock.withPermits(1)(
      listPadcodeAgents.pipe(Effect.flatMap((agents) => nameMachines(rankMachines(agents, inUse)))),
    );

  const isInDeletedSandbox = (path: string) => {
    const location = parseSandboxPath(path);
    if (!location) return Effect.succeed(false);
    return attempt("read the machine", () => paddockApi().agents.get(location.agentId)).pipe(
      Effect.as(false),
      Effect.catch((error) =>
        Effect.succeed((error.cause as { code?: unknown } | undefined)?.code === "not_found"),
      ),
    );
  };

  const firstMachine = Effect.fn("PaddockWorkspace.firstMachine")(function* (
    inUse: ReadonlyArray<string>,
  ) {
    return (yield* findFirstMachine(inUse)) ?? (yield* createFirstMachine(inUse));
  });

  return {
    isInDeletedSandbox,
    machineFor: Effect.fn("PaddockWorkspace.machineFor")(function* (root, inUse) {
      const machineId = root === undefined ? undefined : machineIdOf(root);
      if (root !== undefined && machineId !== undefined && !(yield* isInDeletedSandbox(root)))
        return machineId;
      return yield* firstMachine(inUse);
    }),
    firstMachine,
    findFirstMachine,
    ready,
    listMachines,
    createMachine: (inUse, name) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const machines = yield* nameMachines(rankMachines(yield* listPadcodeAgents, inUse));
          const machineName =
            name?.slice(0, 64).trim() || nextMachineName(machines.map((machine) => machine.name));
          const agent = yield* createMachineAgent(machineName);
          return { id: agent.id, name: machineName, createdAt: agent.createdAt };
        }),
      ),
    renameMachine: (machineId, name) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const trimmed = name.slice(0, 64).trim();
          if (trimmed === "") return yield* fail("rename the machine", "the name is empty");
          yield* readMachineAgent(machineId);
          const agent = yield* attempt("rename the machine", () =>
            paddockApi().agents.update(machineId, { metadata: { machineName: trimmed } }),
          );
          return { id: agent.id, name: trimmed, createdAt: agent.createdAt };
        }),
      ),
    deleteMachine: Effect.fn("PaddockWorkspace.deleteMachine")(function* (machineId) {
      yield* readMachineAgent(machineId);
      yield* attempt("delete the machine", () => paddockApi().agents.delete(machineId));
      prepared.delete(machineId);
      yield* Effect.logInfo("Padcode machine deleted", { agentId: machineId });
    }),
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

const listMachineIds = listPadcodeAgents.pipe(
  Effect.map((agents) => agents.map((agent) => agent.id)),
);

/** Keeps the machines' GitHub token in step with Settings; runs for the server's lifetime. */
export const runWorkspaceGitHubTokenSync = Effect.suspend(() =>
  paddockBootstrapConfig() ? runPaddockGitHubTokenSync(listMachineIds) : Effect.void,
);
