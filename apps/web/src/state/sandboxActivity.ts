import { agentSandboxLabel } from "@t3tools/client-runtime/agents/sandbox-status";
import { createPaddockSandboxActivity } from "@t3tools/client-runtime/state/paddock-sandbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { getDocumentActivity } from "../lib/documentActivity";
import { fetchAgents } from "../padcodeApi";
import { m } from "../i18n/messages";

export const sandboxActivity = createPaddockSandboxActivity({
  readAgents: fetchAgents,
  isActive: () => getDocumentActivity().visible,
});

export function useSandboxUserAction(environmentIds: ReadonlyArray<EnvironmentId>): void {
  const key = environmentIds.join(" ");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening this view is the user's action on these agents' sandboxes
  useEffect(() => {
    for (const environmentId of key.split(" ")) {
      if (environmentId !== "") sandboxActivity.userAction(environmentId as EnvironmentId);
    }
  }, [key]);
}

/** Records `cause` when it is a failed wake and returns the sandbox status line for it; null otherwise. */
export function reportSandboxWakeFailure(
  environmentId: EnvironmentId,
  cause: unknown,
): string | null {
  if (!sandboxActivity.reportFailure(environmentId, cause)) return null;
  return agentSandboxLabel(sandboxActivity.status(environmentId), m).text;
}
