import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { AtomCommand } from "../state/runtime.ts";
import type { AgentDirectory } from "./directory.ts";

/** The Padcode API calls that create, rename, delete and upgrade the signed-in user's agents. */
export interface AgentCommandsApi {
  readonly createAgent: (name: string) => Promise<unknown>;
  readonly renameAgent: (agentId: string, name: string) => Promise<unknown>;
  readonly deleteAgent: (agentId: string) => Promise<unknown>;
  readonly upgradeAgent: (agentId: string) => Promise<unknown>;
}

/**
 * Creating, renaming, deleting and upgrading agents, for every app. Each command reads the agent
 * directory again once the Padcode API answers; a delete also when it fails, and an agent that is
 * already gone counts as deleted. A rename to an empty or unchanged name does nothing.
 */
export function createAgentCommands<E>(input: {
  readonly api: AgentCommandsApi;
  readonly toError: (cause: unknown) => E;
  /** Whether a failure says the agent no longer exists. */
  readonly isGone: (error: E) => boolean;
  readonly directory: Pick<AgentDirectory<unknown>, "agentEntryAtom" | "refreshAgentDirectory">;
}): {
  readonly create: AtomCommand<{ readonly name: string }, void, E>;
  readonly rename: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly name: string },
    void,
    E
  >;
  readonly remove: AtomCommand<{ readonly environmentId: EnvironmentId }, void, E>;
  readonly upgrade: AtomCommand<{ readonly environmentId: EnvironmentId }, void, E>;
} {
  const call = (run: () => Promise<unknown>) =>
    Effect.tryPromise({ try: run, catch: input.toError });
  return {
    create: {
      label: "agents:create",
      run: (registry, { name }) =>
        call(() => input.api.createAgent(name.trim())).pipe(
          Effect.tap(() => Effect.sync(() => input.directory.refreshAgentDirectory(registry))),
          Effect.asVoid,
        ),
    },
    rename: {
      label: "agents:rename",
      run: (registry, { environmentId, name }) => {
        const next = name.trim();
        const current = registry.get(input.directory.agentEntryAtom(environmentId))?.displayName;
        if (next === "" || next === current) return Effect.void;
        return call(() => input.api.renameAgent(environmentId, next)).pipe(
          Effect.tap(() => Effect.sync(() => input.directory.refreshAgentDirectory(registry))),
          Effect.asVoid,
        );
      },
    },
    remove: {
      label: "agents:delete",
      run: (registry, { environmentId }) =>
        call(() => input.api.deleteAgent(environmentId)).pipe(
          Effect.ensuring(Effect.sync(() => input.directory.refreshAgentDirectory(registry))),
          Effect.catchIf(input.isGone, () => Effect.void),
          Effect.asVoid,
        ),
    },
    upgrade: {
      label: "agents:upgrade",
      run: (registry, { environmentId }) =>
        call(() => input.api.upgradeAgent(environmentId)).pipe(
          Effect.tap(() => Effect.sync(() => input.directory.refreshAgentDirectory(registry))),
          Effect.asVoid,
        ),
    },
  };
}
