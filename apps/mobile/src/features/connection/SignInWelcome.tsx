import { useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { BrandMark } from "../../components/BrandMark";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  signInWithPaddockOutcome,
  type SignInOutcome,
} from "../../state/use-remote-environment-registry";

export function SignInWelcome() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records unmount so a sign-in that settles after the saved connection hides this screen does not update it
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces the sign-in error to VoiceOver through AccessibilityInfo
  useEffect(() => {
    if (error) AccessibilityInfo.announceForAccessibility(error);
  }, [error]);

  const signIn = async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setError(null);
    setIsSigningIn(true);
    const outcome = await signInWithPaddockOutcome()
      .catch((): SignInOutcome => ({
        ok: false,
        error: gt`Failed to connect to the server.`,
      }))
      .finally(() => {
        inFlightRef.current = false;
      });
    if (outcome.cancelled) {
      if (mountedRef.current) setIsSigningIn(false);
      return;
    }
    void Haptics.notificationAsync(
      outcome.ok
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Error,
    );
    if (!mountedRef.current) return;
    setIsSigningIn(false);
    setError(outcome.error);
  };

  return (
    <View
      accessibilityViewIsModal
      className="bg-screen"
      style={[
        StyleSheet.absoluteFill,
        {
          paddingTop: insets.top,
          paddingBottom: Math.max(insets.bottom, 24),
          paddingLeft: insets.left + 32,
          paddingRight: insets.right + 32,
        },
      ]}
    >
      <View className="flex-1 items-center justify-center">
        <View className="w-full max-w-[430px] items-center gap-6">
          <BrandMark compact />
          <View className="items-center gap-2">
            <Text className="text-center text-2xl font-t3-bold text-foreground">
              <T>Welcome to Padcode</T>
            </Text>
            <Text className="text-center text-base leading-normal text-foreground-muted">
              <T>Sign in to see your machines, workspaces and threads.</T>
            </Text>
          </View>
          <Button
            label={gt`Sign in with Paddock`}
            tone="primary"
            fullWidth
            loading={isSigningIn}
            onPress={() => void signIn()}
          />
          <Button
            label={gt`Join server`}
            tone="secondary"
            fullWidth
            disabled={isSigningIn}
            onPress={() => navigation.navigate("JoinServer")}
          />
          {error ? (
            <Text className="text-center text-sm leading-normal text-danger-foreground">
              {error}
            </Text>
          ) : null}
        </View>
      </View>
      <View className="items-center">
        <Button
          label={gt`Use a different server`}
          tone="text"
          size="compact"
          fullWidth
          onPress={() => navigation.navigate("ConnectionsNew")}
        />
      </View>
    </View>
  );
}
