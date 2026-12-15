import { StackActions, useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";

import { useOpenThreadInspector } from "./thread-inspector-navigation";
import type { SubagentThreadTarget } from "./threadAgentsPresentation";

export function useOpenSubagentThread(source: {
  readonly environmentId: string;
  readonly threadId: string;
}) {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  return (child: SubagentThreadTarget) => {
    void Haptics.selectionAsync();
    if (
      openInspector(source, {
        type: "thread",
        environmentId: child.environmentId,
        threadId: child.threadId,
      })
    )
      return;
    // Replace this leaf sheet so the child enters the workspace stack expected by Home's Back button.
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };
}
