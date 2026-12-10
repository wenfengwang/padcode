import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as Notifications from "expo-notifications";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { Linking, Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m as resolveMessage } from "../../i18n/messages";

import { AppText as Text } from "../../components/ui/AppText";
import {
  isAtomCommandInterrupted,
  reportAtomCommandResult,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { supportsAgentAwarenessPush } from "../agent-awareness/capabilities";
import {
  openAndroidLiveUpdateSettings,
  supportsAndroidLiveUpdateSettings,
} from "../agent-awareness/androidNotifications";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import {
  getPushRegistrationStatus,
  refreshPushRegistration,
  subscribePushRegistrationStatus,
} from "../agent-awareness/pushRegistration";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import { runtime } from "../../lib/runtime";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { usePadcodeAuth } from "../../state/padcodeAuthState";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { resolveAgentAwarenessPlatformPresentation } from "./SettingsRouteScreen.logic";

const saveLocalPreference = (liveActivitiesEnabled: boolean) =>
  void saveMobilePreferences.run(appAtomRegistry, { liveActivitiesEnabled });

type NotificationStatus = "checking" | "enabled" | "disabled" | "unsupported";

const notificationStatusAtom = makePermissionStatusAtom<NotificationStatus>({
  label: "mobile:notification-permission",
  initial: "checking",
  read: async () => {
    if (Platform.OS !== "ios" && Platform.OS !== "android") return "unsupported";
    const result = await settlePromise(() => Notifications.getPermissionsAsync());
    if (result._tag === "Failure") {
      reportAtomCommandResult(result, { label: "notification permission refresh" });
      return "disabled";
    }
    return result.value.granted ? "enabled" : "disabled";
  },
});

function useDeviceRegistered(): boolean {
  const status = useSyncExternalStore(
    subscribePushRegistrationStatus,
    getPushRegistrationStatus,
    () => "unknown" as const,
  );
  return status === "registered";
}

function useLiveActivitiesPreferenceEnabled(): boolean {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value.liveActivitiesEnabled !== false
    : true;
}

export function SettingsNotificationsRouteScreen() {
  const gt = useGT();
  const auth = usePadcodeAuth();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const liveActivitiesPreferenceSaved =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.liveActivitiesEnabled !== false;
  if (auth.status !== "signedIn") {
    return (
      <SettingsScreen title={gt`Notifications`}>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-6 px-5 pt-4"
        >
          <Text className="text-base text-foreground-muted">
            {gt`Sign in to ${{ product: "Padcode" }} to get notifications on this device.`}
          </Text>
          {liveActivitiesPreferenceSaved ? (
            <SettingsSection title={gt`Agent activity`}>
              <SettingsRow
                icon="bolt.circle"
                label={gt`Turn off Live Activity preference`}
                onPress={() => saveLocalPreference(false)}
              />
            </SettingsSection>
          ) : null}
        </ScrollView>
      </SettingsScreen>
    );
  }

  return <SignedInSettingsNotificationsRouteScreen />;
}

function SignedInSettingsNotificationsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const agentAwarenessPushAvailable = supportsAgentAwarenessPush();
  const agentAwarenessPlatform = resolveAgentAwarenessPlatformPresentation(Platform.OS, m);
  const agentAwarenessSubtitle =
    Platform.OS === "android" && !agentAwarenessPushAvailable
      ? gt`Install a newer app build to enable notifications`
      : agentAwarenessPlatform.subtitle;
  const insets = useSafeAreaInsets();
  const notificationStatus = useAtomValue(notificationStatusAtom);
  const setNotificationStatus = useAtomSet(notificationStatusAtom);
  const deviceRegistered = useDeviceRegistered();
  const liveActivitiesPreferenceEnabled = useLiveActivitiesPreferenceEnabled();

  const requestNotifications = async () => {
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(
        requestAgentNotificationPermission.pipe(
          Effect.tap((permission) =>
            permission.type === "granted"
              ? Effect.promise(() => refreshPushRegistration())
              : Effect.void,
          ),
        ),
      ),
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Notifications unavailable`,
          error instanceof Error
            ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
            : gt`Could not request notification permission.`,
        );
      }
      return;
    }
    if (result.value.type === "granted") {
      setNotificationStatus("enabled");
      if (getPushRegistrationStatus() !== "registered") {
        Dialog.alert(
          gt`Couldn't finish enabling notifications`,
          gt`Notification access was granted, but this device could not be registered with ${{ product: "Padcode" }}. Notifications will start once registration succeeds.`,
        );
      }
      return;
    }
    if (result.value.type === "unsupported") {
      setNotificationStatus("unsupported");
      Dialog.alert(
        gt`Notifications unavailable`,
        gt`Agent notifications are unavailable on this platform.`,
      );
      return;
    }
    setNotificationStatus("disabled");
    if (result.value.canAskAgain) {
      Dialog.alert(gt`Notifications disabled`, gt`Notifications were not enabled.`);
      return;
    }
    Dialog.alert(
      gt`Notifications disabled`,
      gt`Notifications were denied for this app. Open Settings to enable them.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
  };

  const handleDeviceNotificationsChange = (enabled: boolean) => {
    if (enabled) {
      void requestNotifications();
      return;
    }

    Dialog.alert(
      gt`Disable notifications`,
      gt`Open system Settings to disable notifications for ${{ product: "Padcode" }}.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
  };

  return (
    <SettingsScreen title={gt`Notifications`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <SettingsSection title={gt`Agent activity`}>
          <SettingsSwitchRow
            icon="bell.badge"
            label={gt`Device Notifications`}
            disabled={
              !agentAwarenessPlatform.supported ||
              !agentAwarenessPushAvailable ||
              notificationStatus === "checking" ||
              notificationStatus === "unsupported"
            }
            subtitle={agentAwarenessSubtitle}
            value={
              agentAwarenessPushAvailable && notificationStatus === "enabled" && deviceRegistered
            }
            onValueChange={handleDeviceNotificationsChange}
          />
          <SettingsSwitchRow
            disabled={!agentAwarenessPlatform.supported || !agentAwarenessPushAvailable}
            icon="bolt.circle"
            label={
              Platform.OS === "android"
                ? supportsAndroidLiveUpdateSettings()
                  ? gt`Agent Live Updates`
                  : gt`Ongoing Agent Activity`
                : gt`Live Activity Updates`
            }
            subtitle={agentAwarenessSubtitle}
            value={agentAwarenessPushAvailable && liveActivitiesPreferenceEnabled}
            onValueChange={saveLocalPreference}
          />
          {supportsAndroidLiveUpdateSettings() ? (
            <SettingsRow
              icon="bolt.circle"
              label={gt`Live Update Settings`}
              onPress={() => {
                void openAndroidLiveUpdateSettings().catch(() => {
                  Dialog.alert(
                    gt`Couldn't open Settings`,
                    gt`Open Android Settings, select ${{ product: "Padcode" }}, then enable Live Updates in Notifications.`,
                  );
                });
              }}
            />
          ) : null}
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}
