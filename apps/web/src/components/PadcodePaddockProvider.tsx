import { useAtomMount } from "@effect/atom-react";
import { PaddockProvider } from "@paddockai/react";
import { type ReactNode, useEffect, useState } from "react";

import { startDefaultThemeAdoption } from "../hooks/useDefaultTheme";
import type { Me } from "../padcodeApi";
import { agentDirectoryAtom, agentScopeFor, fetchAgentToken } from "../state/agents";
import { paddockClientFor } from "../state/paddockClient";
import { PaddockRecentSessions } from "../state/paddockRecentSessions";
import { agentSessionListsAtom } from "../state/paddockSessions";
import { startFollowUpQueueSync } from "../state/followUpQueue";
import { startScheduledTaskSync } from "../state/scheduledTasks";
import { startReadStateSync } from "../state/readState";
import { startVoiceConfigSync } from "../speech/voiceConfig";
import { padcodeAccountSignal } from "../state/padcodeAuth";
import { clearUserSettings, startUserSettingsSync } from "../state/userSettings";
import { startGitHubStarPromptSync } from "./GitHubStarPrompt";

export function PadcodePaddockProvider({
  me,
  children,
}: {
  readonly me: Me;
  readonly children: ReactNode;
}) {
  const [client] = useState(() => paddockClientFor(me, fetchAgentToken, agentScopeFor));
  useAtomMount(agentDirectoryAtom);
  useAtomMount(agentSessionListsAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the signed-in user's settings in step with the API and /events while the shell is mounted
  useEffect(() => {
    const account = padcodeAccountSignal();
    const stopSettings = startUserSettingsSync(me.userId);
    const stopVoice = startVoiceConfigSync(me.userId);
    const stopThemeDefaults = startDefaultThemeAdoption(me.userId);
    const stopStarPrompt = startGitHubStarPromptSync();
    const stop = () => {
      stopStarPrompt();
      stopThemeDefaults();
      stopVoice();
      stopSettings();
    };
    const endAccount = () => {
      stop();
      clearUserSettings();
    };
    account?.addEventListener("abort", endAccount, { once: true });
    return () => {
      account?.removeEventListener("abort", endAccount);
      if (!account?.aborted) stop();
    };
  }, [me.userId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the user's read state (unread markers) in step with the API and /events while the shell is mounted
  useEffect(() => startReadStateSync(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the user's follow-up queues in step with the API and /events while the shell is mounted
  useEffect(() => startFollowUpQueueSync(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the user's scheduled tasks in step with the API and /events while the shell is mounted
  useEffect(() => startScheduledTaskSync(), []);
  return (
    <PaddockProvider client={client}>
      <PaddockRecentSessions />
      {children}
    </PaddockProvider>
  );
}
