import { createMachineEnvironmentAtoms } from "@t3tools/client-runtime/state/machines";
import type { EnvironmentId, Machine } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

export const machineEnvironment = createMachineEnvironmentAtoms(connectionAtomRuntime);

const NO_MACHINES: ReadonlyArray<Machine> = [];

/** Padcode: the machines (Paddock sandboxes) of an environment whose workspaces live on them. */
export function useMachines(environmentId: EnvironmentId | null) {
  const query = useEnvironmentQuery(
    environmentId === null ? null : machineEnvironment.list({ environmentId, input: {} }),
  );
  return {
    machines: query.data?.machines ?? NO_MACHINES,
    isPending: query.isPending,
    error: query.error,
  };
}
