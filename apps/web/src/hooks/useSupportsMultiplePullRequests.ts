import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";

import { agentEnvironmentIdsAtom } from "~/state/paddockSessions";

export function useSupportsMultiplePullRequests(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    agentEnvironmentIdsAtom,
    (agents) => environmentId !== null && agents.has(environmentId),
  );
}
