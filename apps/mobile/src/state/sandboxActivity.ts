import { createPaddockSandboxActivity } from "@t3tools/client-runtime/state/paddock-sandbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { isAppActive } from "../lib/appState";
import { fetchAgents } from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { padcodeUserIdAtom } from "./padcodeAuthState";

export const sandboxActivity = createPaddockSandboxActivity({
  readAgents: fetchAgents,
  isActive: () => isAppActive() && appAtomRegistry.get(padcodeUserIdAtom) !== null,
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
