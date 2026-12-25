import { useAtomMount } from "@effect/atom-react";
import { PaddockProvider } from "@paddockai/react";
import { useGT } from "gt-react-native";
import { type ReactNode, useEffect } from "react";
import { AppState } from "react-native";

import { LoadingScreen } from "./components/LoadingScreen";
import type { Me } from "./padcodeApi";
import { reconnectPadcodeEvents } from "./padcodeEvents";
import { agentDirectoryAtom, agentScopeFor, fetchAgentToken, refreshAgents } from "./state/agents";
import { startFollowUpQueueSync } from "./state/followUpQueue";
import { startScheduledTaskSync } from "./state/scheduledTasks";
import { usePadcodeAuth } from "./state/padcodeAuthState";
import { paddockClientFor } from "./state/paddockClient";
import { PaddockRecentSessions } from "./state/paddockRecentSessions";
import { agentSessionListsAtom, reconnectAgentSessionLists } from "./state/paddockSessions";
import { startReadStateSync } from "./state/readState";
import { startUserSettingsSync } from "./state/userSettings";
import { startVoiceConfigSync } from "./state/voiceConfig";

/**
 * The signed-in shell: the user's Paddock client (`PaddockProvider`), their agents' session
 * lists, read state and settings.
 */
export function PadcodePaddockProvider({ children }: { readonly children: ReactNode }) {
  const auth = usePadcodeAuth();
  const gt = useGT();
  if (auth.status === "loading") return <LoadingScreen message={gt`Loading…`} />;
  if (auth.status === "signedOut") return children;
  return (
    <SignedInPaddockProvider key={auth.me.userId} me={auth.me}>
      {children}
    </SignedInPaddockProvider>
  );
}

function SignedInPaddockProvider({
  me,
  children,
}: {
  readonly me: Me;
  readonly children: ReactNode;
}) {
  const client = paddockClientFor(me, fetchAgentToken, agentScopeFor);
  useAtomMount(agentDirectoryAtom);
  useAtomMount(agentSessionListsAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the signed-in user's settings in step with the API and /events while the shell is mounted
  useEffect(() => startUserSettingsSync(me.userId), [me.userId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dictation and settings share the user's /voice/config and /events subscription
  useEffect(() => startVoiceConfigSync(me.userId), [me.userId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the user's read state (unread markers) in step with the API and /events while the shell is mounted
  useEffect(() => startReadStateSync(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the user's follow-up queues in step with the API and /events while the shell is mounted
  useEffect(() => startFollowUpQueueSync(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the user's scheduled tasks in step with the API and /events while the shell is mounted
  useEffect(() => startScheduledTaskSync(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- back in the foreground, the /events stream and the session lists resume, and the agent list is read again
  useEffect(() => {
    let previous = AppState.currentState;
    const subscription = AppState.addEventListener("change", (state) => {
      const resumed = state === "active" && previous !== "active";
      previous = state;
      if (!resumed) return;
      reconnectPadcodeEvents();
      reconnectAgentSessionLists();
      refreshAgents();
    });
    return () => subscription.remove();
  }, []);
  return (
    <PaddockProvider client={client}>
      <PaddockRecentSessions userId={me.userId} />
      {children}
    </PaddockProvider>
  );
}
