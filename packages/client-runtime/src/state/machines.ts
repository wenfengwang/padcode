import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** The machines (sandboxes) of a Padcode environment, and the commands that change them. */
export function createMachineEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:machines:list",
    tag: WS_METHODS.machinesList,
    staleTimeMs: 30_000,
  });
  const refreshList = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => registry.refresh(list({ environmentId, input: {} })));
  return {
    list,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:machines:create",
      tag: WS_METHODS.machinesCreate,
      onSuccess: ({ environmentId }, registry) => refreshList(registry, environmentId),
    }),
    rename: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:machines:rename",
      tag: WS_METHODS.machinesRename,
      onSuccess: ({ environmentId }, registry) => refreshList(registry, environmentId),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:machines:delete",
      tag: WS_METHODS.machinesDelete,
      onSuccess: ({ environmentId }, registry) => refreshList(registry, environmentId),
    }),
  };
}
