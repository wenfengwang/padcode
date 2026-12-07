import { createMachineEnvironmentAtoms } from "@t3tools/client-runtime/state/machines";
import type { EnvironmentId, Machine } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironment } from "./environments";
import { useEnvironmentQuery } from "./query";

export const machineEnvironment = createMachineEnvironmentAtoms(connectionAtomRuntime);

const NO_MACHINES: ReadonlyArray<Machine> = [];

/** Padcode: the machines (Paddock sandboxes) of an environment whose workspaces live on them. */
export function useMachines(environmentId: EnvironmentId | null) {
  const hasMachines =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.sandboxWorkspaces !==
    undefined;
  const query = useEnvironmentQuery(
    environmentId !== null && hasMachines
      ? machineEnvironment.list({ environmentId, input: {} })
      : null,
  );
  return {
    hasMachines,
    machines: query.data?.machines ?? NO_MACHINES,
    isPending: query.isPending,
    error: query.error,
  };
}
