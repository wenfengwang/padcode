import { createMachineEnvironmentAtoms } from "@t3tools/client-runtime/state/machines";
import type { EnvironmentId, Machine } from "@t3tools/contracts";
import { useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

export const machineEnvironment = createMachineEnvironmentAtoms(connectionAtomRuntime);

const NO_MACHINES: ReadonlyArray<Machine> = [];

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

const creatingIn = new Set<EnvironmentId>();

export function useCreateMachine() {
  const create = useAtomCommand(machineEnvironment.create, { reportFailure: false });
  const [creating, setCreating] = useState(false);
  const createMachine = async (environmentId: EnvironmentId) => {
    if (creatingIn.has(environmentId)) return null;
    creatingIn.add(environmentId);
    setCreating(true);
    return create({ environmentId, input: {} }).finally(() => {
      creatingIn.delete(environmentId);
      setCreating(false);
    });
  };
  return { creating, createMachine };
}
