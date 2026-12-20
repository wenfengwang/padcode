import { msg } from "gt-react";

import { readLastUsedProjectKey } from "../hooks/useHandleNewThread";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { retryFailedAgentSessionLists } from "../state/paddockSessions";
import { defaultProjectWaitFailureAtom } from "../state/projects";
import { toastManager } from "./ui/toast";

/**
 * New thread opened the workspace picker instead of the last workspace: when that is because the
 * last workspace's agent could not list its threads, say so with Retry.
 */
export function reportDefaultProjectWait(): void {
  const failure = appAtomRegistry.get(defaultProjectWaitFailureAtom(readLastUsedProjectKey()));
  if (failure === null) return;
  const id = toastManager.add({
    type: "error",
    title: m(
      msg`Some sessions on ${{ agent: failure.agentName }} did not load: ${{ error: failure.error }}`,
    ),
    actionProps: {
      children: m(msg("Retry")),
      onClick: () => {
        toastManager.close(id);
        retryFailedAgentSessionLists();
      },
    },
  });
}
