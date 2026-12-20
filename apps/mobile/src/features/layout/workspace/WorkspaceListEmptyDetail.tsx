import { useGT } from "gt-react-native";
import { Platform } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import { Toolbar } from "../../../components/ui/Toolbar";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { useWorkspacePaneState } from "../adaptive-workspace-context";
import type { HomeEmptyState } from "../../home/home-empty-state";
import { WorkspaceEmptyDetail } from "../WorkspaceEmptyDetail";

/**
 * The thread list's route in split view, where the list is the sidebar beside it: an empty
 * detail. iOS clears the list's bar and keeps only New task.
 */
export function WorkspaceListEmptyDetail(props: {
  readonly emptyState: HomeEmptyState | undefined;
  readonly onAddConnection: () => void;
  readonly onStartNewTask: () => void;
}) {
  const gt = useGT();
  const { panes } = useWorkspacePaneState();
  return (
    <>
      <NativeStackScreenOptions
        options={{
          title: "",
          headerTitle: "",
          unstable_headerLeftItems: () => [],
          headerSearchBarOptions: undefined,
          unstable_headerRightItems: () => [],
          unstable_headerToolbarItems: () => [],
        }}
      />
      <Toolbar placement="left">
        <Toolbar.Button
          accessibilityLabel={gt`New session`}
          icon="square.and.pencil"
          onPress={props.onStartNewTask}
        />
      </Toolbar>
      <AppBar embedded title={gt({ context: "screen title, list of chat threads" })`Sessions`} />
      <WorkspaceEmptyDetail
        connection={
          Platform.OS === "android" && props.emptyState
            ? { ...props.emptyState, onPress: props.onAddConnection }
            : undefined
        }
        onStartNewTask={
          Platform.OS === "android" && panes.primarySidebarVisible
            ? undefined
            : props.onStartNewTask
        }
      />
    </>
  );
}
