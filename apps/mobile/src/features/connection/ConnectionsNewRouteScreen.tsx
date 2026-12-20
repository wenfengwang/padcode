import { T, useGT } from "gt-react-native";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAuth } from "@clerk/expo";
import * as Haptics from "expo-haptics";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { AppText as Text, AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";
import {
  type SignInOutcome,
  useRemoteConnections,
} from "../../state/use-remote-environment-registry";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { CloudEnvironmentRows } from "./CloudEnvironmentRows";
import { padcodeApiHost } from "./paddockSignIn";
import { splitEnvironmentSections } from "./environmentSections";
import { leaveSettingsPage } from "../settings/settings-navigation";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";

export function ConnectionsNewRouteScreen() {
  return <PaddockSignInForm />;
}

function useConnectSubmit() {
  const gt = useGT();
  const navigation = useNavigation();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records unmount so a connect that settles after this form is gone does not update or navigate
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async (connect: () => Promise<SignInOutcome>) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setSubmitError(null);
    setIsSubmitting(true);
    const outcome = await connect().catch((): SignInOutcome => ({
      ok: false,
      error: gt`Failed to connect to the server.`,
    }));
    inFlightRef.current = false;
    if (!mountedRef.current) return;
    setIsSubmitting(false);
    setSubmitError(outcome.error);
    if (!navigation.isFocused() || outcome.cancelled) return;
    void Haptics.notificationAsync(
      outcome.ok
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Error,
    );
    if (outcome.ok) {
      // Replacing with Home would nest it inside any sheet below; return to the opener.
      if (!navigation.canGoBack()) {
        navigation.dispatch(StackActions.replace("Home"));
      } else {
        leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsEnvironments");
      }
    }
  };

  return { isSubmitting, submitError, setSubmitError, submit };
}

function PaddockSignInForm() {
  const navigation = useNavigation();
  const gt = useGT();
  const { onSignInWithPaddock } = useRemoteConnections();
  const insets = useSafeAreaInsets();
  const headerIconColor = useUniwindTheme()["--color-icon"];
  const [address, setAddress] = useState(padcodeApiHost);
  const { isSubmitting, submitError, setSubmitError, submit } = useConnectSubmit();
  const signInDisabled = isSubmitting || address.trim().length === 0;
  const signIn = () => {
    if (!signInDisabled) void submit(() => onSignInWithPaddock());
  };

  return (
    <SettingsScreen
      title={gt`Sign in with Paddock`}
      actions={[
        {
          accessibilityLabel: isSubmitting
            ? gt({ context: "connection status" })`Connecting`
            : gt`Sign in with Paddock`,
          loading: isSubmitting,
          icon: "checkmark",
          tintColor: headerIconColor,
          disabled: signInDisabled,
          onPress: signIn,
        },
      ]}
    >
      <ScrollView
        nestedScrollEnabled
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 4,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <View collapsable={false} className="gap-6.5">
          <View collapsable={false} className="gap-2">
            <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
              <T>Sign in with Paddock</T>
            </Text>
            <View
              collapsable={false}
              className={cn(
                "overflow-hidden rounded-[26px] border-continuous border bg-grouped-card",
                submitError ? "border-danger-foreground" : "border-transparent",
              )}
            >
              <LabeledInputRow
                label={gt`Address`}
                keyboardType="url"
                placeholder="code.paddockai.dev"
                returnKeyType="go"
                value={address}
                onChangeText={(value) => {
                  setAddress(value);
                  setSubmitError(null);
                }}
                onSubmitEditing={signIn}
              />
              <View className="ml-4 border-t border-border-subtle" />
              <ListRow
                label={
                  isSubmitting
                    ? gt({ context: "connection status" })`Connecting`
                    : gt`Sign in with Paddock`
                }
                disabled={signInDisabled}
                onPress={signIn}
              />
              <ListRow
                label={gt`Join server`}
                disabled={isSubmitting}
                onPress={() => navigation.navigate("JoinServer")}
              />
            </View>
            <Text
              accessibilityLiveRegion="polite"
              className={cn(
                "px-4 text-sm leading-normal",
                submitError ? "text-danger-foreground" : "text-foreground-muted",
              )}
            >
              {submitError ??
                gt`Opens Paddock to sign in, then connects to your workspace on this server.`}
            </Text>
          </View>

          {hasCloudPublicConfig() ? <T3ConnectSection /> : null}
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}

function T3ConnectSection() {
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const navigation = useNavigation();
  const { connectedEnvironments, onSetEnvironmentEnabled, onRemoveEnvironmentPress } =
    useRemoteConnections();
  const { connectedCloudEnvironments } = splitEnvironmentSections({
    connectedEnvironments,
    cloudEnvironments: null,
  });

  return (
    <View collapsable={false} className="gap-2">
      <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
        <T>Or use the managed relay</T>
      </Text>
      {isSignedIn ? (
        <CloudEnvironmentRows
          connectedCloudEnvironments={connectedCloudEnvironments}
          onSetEnvironmentEnabled={onSetEnvironmentEnabled}
          onRemoveEnvironment={onRemoveEnvironmentPress}
          showHeader={false}
        />
      ) : (
        <ListRow
          label={gt`Sign in to ${{ product: "T3 Connect" }}`}
          description={gt`Reach your machines from anywhere, no network setup.`}
          disabled={!isLoaded}
          onPress={() => navigation.navigate("SettingsAuth")}
        />
      )}
    </View>
  );
}

function LabeledInputRow({
  label,
  ...inputProps
}: Omit<AppTextInputProps, "accessibilityLabel" | "className"> & {
  readonly label: string;
}) {
  return (
    <View collapsable={false} className="min-h-[48px] flex-row items-center gap-3 px-4">
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="w-20 text-base leading-[23px] text-foreground-muted"
      >
        {label}
      </Text>
      <AppTextInput
        {...inputProps}
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        lineBreakModeIOS="middle"
        textAlignVertical="center"
        className="min-h-[48px] flex-1 self-stretch rounded-none border-0 bg-transparent p-0 text-base leading-[23px]"
      />
    </View>
  );
}
