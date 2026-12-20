import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { androidWorkspaceNavigationState } from "../../../lib/android-workspace-navigation";
import { resetRootStack } from "../../../lib/root-stack-reset";
import { useHomeListOptions } from "../../home/home-list-options";
import { Keyboard } from "react-native";

import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabControls } from "./WorkspaceTabsContext";
import type { WorkspaceTab } from "./workspace-tabs-state";

/** Opens a workspace tab, Settings included, from a tab bar, rail, toolbar or command. */
export function useSelectWorkspaceTab() {
  const dispatch = useWorkspaceTabControls()?.dispatch;
  const { openWorkspaceTab } = useAdaptiveWorkspaceLayout();
  return (tab: WorkspaceTab | "settings") => {
    Keyboard.dismiss();
    openWorkspaceTab(tab);
    if (tab !== "settings") dispatch?.({ type: "select", tab });
  };
}

export function useOpenServerSessions(available: ReadonlySet<EnvironmentId>) {
  const navigation = useNavigation();
  const { setSelectedEnvironmentId } = useHomeListOptions(available);
  const workspace = useWorkspaceTabControls();
  const { setPrimarySidebarSearchQuery, revealPrimarySidebar } = useAdaptiveWorkspaceLayout();
  return (environmentId: EnvironmentId) => {
    if (!available.has(environmentId)) return;
    Keyboard.dismiss();
    setSelectedEnvironmentId(environmentId);
    setPrimarySidebarSearchQuery("");
    workspace?.cancelSearch("threads");
    workspace?.dispatch({ type: "select", tab: "threads" });
    revealPrimarySidebar();
    resetRootStack(navigation, androidWorkspaceNavigationState);
  };
}
