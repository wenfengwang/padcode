import { msg } from "gt-react";

import { openCommandPalette } from "../commandPaletteBus";
import { readLastUsedProjectKey } from "../hooks/useHandleNewThread";
import { m } from "../i18n/messages";
import { type ChatThreadActionContext, startNewThreadFromContext } from "../lib/chatThreadActions";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { retryFailedAgentSessionLists } from "../state/paddockSessions";
import { defaultProjectWaitFailureAtom } from "../state/projects";
import { resolveScopedNewThreadProjectRef } from "./Sidebar.logic";
import { toastManager } from "./ui/toast";

export function startNewThreadOrPickServer(
  context: ChatThreadActionContext,
  selectedServers: readonly SidebarProjectSnapshot[] | null,
  preferCurrent: boolean,
) {
  if (selectedServers?.length === 0) {
    openCommandPalette({ open: "new-thread-in" });
    return;
  }
  const selected = resolveScopedNewThreadProjectRef({
    shiftKey: preferCurrent,
    scopedProjectGroups: selectedServers ?? [],
    viewed: context.activeThread ?? context.activeDraftThread,
  });
  if (selected) {
    void context.handleNewThread(selected);
    return;
  }
  void startNewThreadFromContext(context).then((started) => {
    if (started) return;
    reportDefaultProjectWait();
    openCommandPalette({ open: "new-thread-in" });
  });
}

/**
 * New thread opened the workspace picker instead of the last workspace: when that is because the
 * last workspace's agent could not list its threads, say so with Retry.
 */
function reportDefaultProjectWait(): void {
  const failure = appAtomRegistry.get(defaultProjectWaitFailureAtom(readLastUsedProjectKey()));
  if (failure === null) return;
  const id = toastManager.add({
    type: "error",
    title: m(
      msg`Some sessions on ${{ agent: failure.agentName }} did not load: ${{ error: m(failure.error) }}`,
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
