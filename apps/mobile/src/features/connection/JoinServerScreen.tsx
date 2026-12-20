import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  invalidServerInvite,
  serverAccessNotice,
  useServerInvite,
} from "@t3tools/client-runtime/padcode-servers";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { uuidv4 } from "../../lib/uuid";
import { type Me, padcodeServers, padcodeWebUrl } from "../../padcodeApi";
import { agentDirectoryAtom, refreshAgents } from "../../state/agents";
import { usePadcodeAuth } from "../../state/padcodeAuthState";
import { signInWithPaddockOutcome } from "../../state/use-remote-environment-registry";
import { selectWorkspaceDetail } from "../layout/workspace/workspace-detail-selection";
import { ConnectionFormField } from "./ConnectionFormField";
import { serverInvitation } from "./serverInvitation";

export function JoinServerScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const auth = usePadcodeAuth();
  const { id, token, invalid } = serverInvitation.useInvitation();
  const [link, setLink] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discard the in-memory credential when the native stack dismisses this screen
  useEffect(() => navigation.addListener("beforeRemove", serverInvitation.clear), [navigation]);
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Join server`}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Cancel`}
      />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 py-6"
      >
        {!token ? (
          <>
            <Text className="text-base text-foreground-muted">
              {invalid
                ? m(invalidServerInvite)
                : gt`Paste the invitation link to preview the server.`}
            </Text>
            <ConnectionFormField
              label={gt`Invitation link`}
              value={link}
              onChangeText={setLink}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
            />
            <Button
              label={gt`Preview`}
              tone="primary"
              disabled={!link.trim()}
              onPress={() => {
                serverInvitation.receive(link, padcodeWebUrl());
                setLink("");
              }}
            />
          </>
        ) : auth.status === "signedIn" ? (
          <InvitePreview key={`${id}:${auth.me.userId}`} token={token} me={auth.me} />
        ) : auth.status === "loading" ? (
          <Text>{gt`Loading…`}</Text>
        ) : (
          <InviteSignIn />
        )}
      </ScreenScrollView>
    </View>
  );
}

function InviteSignIn() {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signIn = async () => {
    if (busy) return;
    setBusy(true);
    const result = await signInWithPaddockOutcome().catch(() => null);
    if (!result?.ok) setError(result?.error ?? gt`Sign-in was cancelled or failed. Try again.`);
    setBusy(false);
  };
  return (
    <>
      <Text className="text-base text-foreground-muted">{gt`Sign in with your account to preview the invitation. You decide whether to join.`}</Text>
      <Button
        label={gt`Sign in with Paddock`}
        tone="primary"
        loading={busy}
        onPress={() => void signIn()}
      />
      {error ? (
        <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </>
  );
}

function InvitePreview({ token, me }: { readonly token: string; readonly me: Me }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { state, confirm, retry } = useServerInvite({
    token,
    servers: padcodeServers,
    directory: useAtomValue(agentDirectoryAtom),
    refresh: refreshAgents,
    enter: (environmentId) => {
      navigation.dispatch(
        selectWorkspaceDetail({
          name: "Thread",
          params: {
            draft: { requestId: uuidv4(), environmentId, projectId: AGENT_WORKSPACE_PATH },
          },
        }),
      );
    },
  });
  if (state.status === "pending") return <Text>{gt`Loading…`}</Text>;
  if (state.status === "unauthorized") return <InviteSignIn />;
  if (!("server" in state))
    return (
      <>
        <Text accessibilityLiveRegion="polite" className="text-base text-danger-foreground">
          {state.status === "invalid"
            ? m(invalidServerInvite)
            : gt`Could not open this invitation.`}
        </Text>
        {state.status === "failed" ? <Button label={gt`Retry`} onPress={retry} /> : null}
      </>
    );
  const { server } = state;
  const joined = server.role !== null;
  return (
    <>
      <Text className="text-xl font-t3-bold text-foreground">{server.name}</Text>
      <Text className="text-sm text-foreground-muted">{gt`Signed in as ${{ account: me.email || me.userId }}`}</Text>
      <Text className="text-base leading-normal text-foreground">{m(serverAccessNotice)}</Text>
      <Text className="text-sm text-foreground-muted">
        {joined
          ? gt`You already have access to this server.`
          : gt`Expires ${{ time: new Date(server.expiresAt).toLocaleString() }}`}
      </Text>
      {state.status === "opening" ? (
        <>
          <Text>{gt`Loading…`}</Text>
          <Button label={gt`Retry`} onPress={retry} />
        </>
      ) : (
        <Button
          label={joined ? gt`Open server` : gt`Join server`}
          tone="primary"
          loading={state.status === "accepting"}
          onPress={() => void confirm()}
        />
      )}
    </>
  );
}
