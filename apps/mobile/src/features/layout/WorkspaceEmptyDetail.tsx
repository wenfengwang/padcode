import { T, useGT } from "gt-react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Platform, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { NewThreadButton } from "../../components/NewThreadButton";
import { JoinServerButton } from "../connection/JoinServerButton";
import { FloatingActionButton } from "../../components/ui/FloatingActionButton";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { workspaceUsesColumns, type WorkspaceTab } from "./workspace/workspace-tabs-state";
import type { HomeEmptyState } from "../home/home-empty-state";

export function WorkspaceEmptyDetail(props: {
  readonly tab?: WorkspaceTab | "settings";
  readonly onStartNewTask?: () => void;
  readonly connection?: HomeEmptyState & { readonly onPress: () => void };
}) {
  const gt = useGT();
  const pullRequests = props.tab === "pullRequests";
  const issues = props.tab === "issues";
  const settings = props.tab === "settings";
  if (props.tab !== undefined && props.tab !== "settings" && !workspaceUsesColumns(props.tab))
    return <View className="flex-1 bg-screen" />;
  return (
    <ScreenContent surface="screen">
      <View
        className={
          Platform.OS === "android"
            ? "flex-1 items-center justify-center px-10"
            : "flex-1 items-center justify-center bg-screen px-10"
        }
      >
        {props.connection ? (
          <View className="w-full max-w-[430px]">
            <EmptyState
              title={props.connection.title}
              detail={props.connection.detail}
              variant="plain"
              action={
                <FloatingActionButton
                  label={props.connection.actionLabel}
                  icon="plus"
                  variant="extended"
                  tone="primary"
                  onPress={props.connection.onPress}
                />
              }
            />
            {props.connection.showsAction ? (
              <View className="mt-3">
                <JoinServerButton />
              </View>
            ) : null}
          </View>
        ) : (
          <View className="max-w-[360px] items-center gap-3">
            <SymbolView
              name="sidebar.left"
              size={34}
              tintColorClassName="accent-icon-subtle"
              type="hierarchical"
            />
            <Text className="text-center text-xl font-t3-bold">
              {settings
                ? gt`Select a setting`
                : pullRequests
                  ? gt`Select a pull request`
                  : issues
                    ? gt`Select an issue`
                    : gt`Select a session`}
            </Text>
            <Text className="text-center text-base text-foreground-muted">
              {settings
                ? gt`Choose a page from the sidebar.`
                : pullRequests
                  ? gt`Choose a pull request from the sidebar to review it.`
                  : issues
                    ? gt`Choose an issue from the sidebar to read it.`
                    : gt`Choose a session from the sidebar or start a new session.`}
            </Text>
            {props.onStartNewTask && !pullRequests && !issues && !settings ? (
              Platform.OS === "android" ? (
                <NewThreadButton extended className="mt-2" onPress={props.onStartNewTask} />
              ) : (
                <Pressable
                  accessibilityRole="button"
                  className="mt-2 flex-row items-center gap-2 rounded-full bg-primary px-5 py-3 active:opacity-70"
                  onPress={props.onStartNewTask}
                >
                  <Text className="text-base font-t3-bold text-primary-foreground">
                    <T>New session</T>
                  </Text>
                </Pressable>
              )
            ) : null}
          </View>
        )}
      </View>
    </ScreenContent>
  );
}
