import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { SourceControlAppSignIn } from "@t3tools/client-runtime/source-control-clients";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";

import * as Dialog from "../../../components/ui/Dialog";
import { disconnectGitHub, toPadcodeApiError } from "../../../padcodeApi";
import { subscribePadcodeEvents } from "../../../padcodeEvents";
import { gitHubStatusAtom } from "../../../state/github";
import { connectGitHub } from "../../connection/githubConnect";
import { SettingsRow } from "./SettingsRow";

const openUrl = (url: string) => void tryOpenExternalUrl(url, "provider-auth");

/** Connects the user's GitHub account to Padcode through the forge's own app. */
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads the GitHub status when another device connects or disconnects GitHub (/events github.changed)
  useEffect(
    () =>
      subscribePadcodeEvents({
        onEvent: (event) => {
          if (event.type === "github.changed") refreshStatus();
        },
        onLoad: refreshStatus,
      }),
    [refreshStatus],
  );

  const signIn = async () => {
    setPending(true);
    try {
      const result = await connectGitHub();
      if (result._tag === "Failed") {
        Dialog.alert(gt`Sign-in did not finish`, gt`GitHub could not be connected. Try again.`);
      }
    } catch (cause) {
      Dialog.alert(gt`Could not start the sign-in`, toPadcodeApiError(cause).message);
    } finally {
      setPending(false);
      refreshStatus();
    }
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
        gt`Signed in. Your agents use git and gh on ${{ host: "GitHub" }} as you, in repositories where the app is installed.`,
        [
          { text: gt`Install on an organization`, onPress: () => openUrl(appSignIn.installUrl) },
          { text: gt`Sign out`, style: "destructive", onPress: () => void signOut() },
          { text: gt`Cancel`, style: "cancel" },
        ],
      );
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
            : status?.needsReconnect === true
              ? gt`Sign in again`
              : gt`Sign in`
      }
      disabled={status?.enabled !== true}
      onPress={onPress}
    />
  );
}
