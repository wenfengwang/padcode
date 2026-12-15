import { useGT } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";

import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { promptNewAgent } from "../../state/agentCommands";
import { usePadcodeAuth } from "../../state/padcodeAuthState";
import { useConnectionsReady } from "../../state/workspace";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { LocalEnvironmentList } from "./LocalEnvironmentList";
import { PullRequestRoutingSettings } from "./PullRequestRoutingSettings";

export function ConnectionsRouteScreen() {
  const gt = useGT();
  const {
    connectedEnvironments,
    onReconnectEnvironment,
    onRemoveEnvironmentPress,
    onSetEnvironmentEnabled,
    onUpdateEnvironment,
  } = useRemoteConnections();
  const navigation = useNavigation();
  const signedIn = usePadcodeAuth().status === "signedIn";
  const agentsReady = useConnectionsReady();
  const insets = useSafeAreaInsets();
  const [expandedId, setExpandedId] = useState<EnvironmentId | null>(null);
  const handleToggle = (environmentId: EnvironmentId) => {
    setExpandedId((prev) => (prev === environmentId ? null : environmentId));
  };

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <AppBar
        title={gt`Servers`}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Close servers`}
        actions={[
          {
            accessibilityLabel: gt`Add server`,
            icon: "plus",
            onPress: signedIn ? promptNewAgent : () => navigation.navigate("ConnectionsNew"),
          },
        ]}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
          paddingHorizontal: 20,
          paddingTop: 16,
        }}
      >
        {agentsReady || connectedEnvironments.length > 0 ? (
          <LocalEnvironmentList
            environments={connectedEnvironments}
            expandedId={expandedId}
            onToggle={handleToggle}
            connectionReadOnly
            onReconnect={onReconnectEnvironment}
            onRemove={onRemoveEnvironmentPress}
            onSetEnabled={onSetEnvironmentEnabled}
            onUpdate={onUpdateEnvironment}
          />
        ) : null}
        <PullRequestRoutingSettings />
      </ScrollView>
    </View>
  );
}
