import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { SourceControlAppSignIn } from "@t3tools/client-runtime/source-control-clients";
import { AsyncResult } from "effect/reactivity";
import * as Clipboard from "expo-clipboard";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";

import * as Dialog from "../../../components/ui/Dialog";
import { disconnectGitHub, toPadcodeApiError } from "../../../padcodeApi";
import { gitHubStatusAtom } from "../../../state/github";
import { connectGitHub } from "../../connection/githubConnect";
import { SettingsRow } from "./SettingsRow";

const openUrl = (url: string) => void tryOpenExternalUrl(url, "provider-auth");

export function AppSignInRow(props: {
  readonly label: string;
  readonly appSignIn: SourceControlAppSignIn;
}) {
  const gt = useGT();
  const { appSignIn } = props;
  const statusResult = useAtomValue(gitHubStatusAtom);
  const refreshStatus = useAtomRefresh(gitHubStatusAtom);
  const status = AsyncResult.getOrElse(statusResult, () => null);
  const signedIn = status?.connected === true && !status.needsReconnect;
  const [pending, setPending] = useState(false);
  const [deviceCode, setDeviceCode] = useState<{
    readonly userCode: string;
    readonly verificationUri: string;
  } | null>(null);

  const showCode = (prompt: { readonly userCode: string; readonly verificationUri: string }) => {
    void Clipboard.setStringAsync(prompt.userCode).catch(() => undefined);
    Dialog.alert(
      prompt.userCode,
      gt`Enter this code on ${{ host: "GitHub" }}, then approve ${{ app: appSignIn.appName }}. It is copied. The server finishes signing in even if you leave the app.`,
      [
        { text: gt`Cancel`, style: "cancel", onPress: () => setDeviceCode(null) },
        {
          text: gt`Open ${{ host: "GitHub" }}`,
          onPress: () => openUrl(prompt.verificationUri),
        },
      ],
    );
  };

  const signIn = () => {
    setPending(true);
    return connectGitHub()
      .then(
        (result) => {
          if (result._tag === "Failed") {
            Dialog.alert(gt`Sign-in did not finish`, gt`GitHub could not be connected. Try again.`);
          }
        },
        (cause: unknown) =>
          Dialog.alert(gt`Could not start the sign-in`, toPadcodeApiError(cause).message),
      )
      .then(() => {
        setPending(false);
        refreshStatus();
      });
  };

  const signOut = async () => {
    try {
      await disconnectGitHub();
    } catch (cause) {
      Dialog.alert(gt`Could not sign out`, toPadcodeApiError(cause).message);
    }
    refreshStatus();
  };

  const onPress = () => {
    if (signedIn) {
      Dialog.alert(
        appSignIn.appName,
        gt`Signed in. Your agents use git and gh on ${{ host: "GitHub" }} as you, in the repositories your account can reach. An organization that restricts OAuth apps must grant ${{ app: appSignIn.appName }} access first.`,
        [
          { text: gt`Grant organization access`, onPress: () => openUrl(appSignIn.installUrl) },
          { text: gt`Sign out`, style: "destructive", onPress: () => void signOut() },
          { text: gt`Cancel`, style: "cancel" },
        ],
      );
    } else if (deviceCode !== null) {
      showCode(deviceCode);
    } else if (!pending) {
      void signIn();
    }
  };

  return (
    <SettingsRow
      icon="person.crop.circle"
      label={props.label}
      value={
        signedIn
          ? (status?.login ?? gt`Signed in`)
          : pending
            ? gt`Starting…`
            : deviceCode !== null
              ? gt`Enter ${{ code: deviceCode.userCode }}`
              : status?.needsReconnect === true
                ? gt`Sign in again`
                : gt`Sign in`
      }
      disabled={status?.enabled !== true}
      onPress={onPress}
    />
  );
}
