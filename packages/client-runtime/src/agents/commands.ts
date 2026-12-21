import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { AtomRegistry } from "effect/reactivity";
import { mFallback, msg, type M } from "gt-i18n";

import type { AtomCommand } from "../state/runtime.ts";
import type { AgentDirectory, AgentEntry } from "./directory.ts";

/** The Padcode API calls that create, rename, delete and upgrade the signed-in user's agents. */
export interface AgentCommandsApi {
  /** Creates the agent on the sandbox provider instance with this id. */
  readonly createAgent: (name: string, sandboxProvider: string) => Promise<{ readonly id: string }>;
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
  readonly resolve?: M;
  readonly toError: (cause: unknown) => E;
  /** Whether a failure says the agent no longer exists. */
  readonly isGone: (error: E) => boolean;
  readonly directory: Pick<AgentDirectory<unknown>, "agentEntryAtom" | "refreshAgentDirectory">;
}): {
  readonly create: AtomCommand<
    { readonly name: string; readonly sandboxProvider: string },
    string,
    E
  >;
  readonly rename: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly name: string },
    void,
    E
  >;
  readonly remove: AtomCommand<{ readonly environmentId: EnvironmentId }, void, E>;
  readonly upgrade: AtomCommand<{ readonly environmentId: EnvironmentId }, void, E>;
} {
  const call = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: input.toError });
  const resolve = input.resolve ?? mFallback;
  const requireOwner = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ): Effect.Effect<AgentEntry, E> => {
    const entry = registry.get(input.directory.agentEntryAtom(environmentId));
    return entry?.agent.role === "owner"
      ? Effect.succeed(entry)
      : Effect.fail(input.toError(resolve(msg("Only the server owner can manage this server."))));
  };
  return {
    create: {
      label: "agents:create",
      run: (registry, { name, sandboxProvider }) =>
        call(() => input.api.createAgent(name.trim(), sandboxProvider)).pipe(
          Effect.tap(() => Effect.sync(() => input.directory.refreshAgentDirectory(registry))),
          Effect.map((agent) => agent.id),
        ),
    },
    rename: {
      label: "agents:rename",
      run: (registry, { environmentId, name }) =>
        requireOwner(registry, environmentId).pipe(
          Effect.flatMap((entry) => {
            const next = name.trim();
            if (next === "" || next === entry.displayName) return Effect.void;
            return call(() => input.api.renameAgent(environmentId, next)).pipe(
              Effect.tap(() => Effect.sync(() => input.directory.refreshAgentDirectory(registry))),
              Effect.asVoid,
            );
          }),
        ),
    },
    remove: {
      label: "agents:delete",
      run: (registry, { environmentId }) =>
        requireOwner(registry, environmentId).pipe(
          Effect.flatMap(() =>
            call(() => input.api.deleteAgent(environmentId)).pipe(
              Effect.ensuring(Effect.sync(() => input.directory.refreshAgentDirectory(registry))),
              Effect.catchIf(input.isGone, () => Effect.void),
              Effect.asVoid,
            ),
          ),
        ),
    },
    upgrade: {
      label: "agents:upgrade",
      run: (registry, { environmentId }) =>
        requireOwner(registry, environmentId).pipe(
          Effect.flatMap(() =>
            call(() => input.api.upgradeAgent(environmentId)).pipe(
              Effect.tap(() => Effect.sync(() => input.directory.refreshAgentDirectory(registry))),
              Effect.asVoid,
            ),
          ),
        ),
    },
  };
}
