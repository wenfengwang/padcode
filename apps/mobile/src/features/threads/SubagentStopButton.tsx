import { useAtomValue } from "@effect/atom-react";
import { usePaddock } from "@paddockai/react";
import type { BackgroundStopAction } from "@t3tools/client-runtime/paddock-background";
import {
  paddockSessionIdOf,
  paddockThreadStop,
} from "@t3tools/client-runtime/paddock-child-threads";
import { stopPaddockSession } from "@t3tools/client-runtime/paddock-sessions";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, OrchestrationV2Subagent } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { useAgentAccess } from "../../state/agentFiles";
import { paddockThreadFacts } from "../../state/threads";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";

export function SubagentStopButton(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly backgroundStop?: BackgroundStopAction | null;
  readonly className?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const client = usePaddock();
  const canOperate = useAgentAccess(props.environmentId).canOperateThreads;
  const { threadId } = props.subagent;
  const thread = useAtomValue(
    paddockThreadFacts.factsAtom(threadKey({ environmentId: props.environmentId, threadId })),
    (facts) => facts?.threads.get(props.subagent.id),
  );
  const [inFlight, setInFlight] = useState<string | null>(null);
  const stop =
    canOperate && thread !== undefined
      ? paddockThreadStop(paddockSessionIdOf(threadId), thread)
      : null;

  if (stop === null) return null;

  const { workflow } = stop;
  const stopping = props.backgroundStop?.stopping ?? inFlight === stop.run;
  const label =
    props.subagent.workflow?.name ?? resolveSubagentRowPresentation(props.subagent, messages).title;
  const send = () => {
    const failed = () => {
      setInFlight(null);
      Dialog.alert(workflow ? gt`Could not stop workflow` : gt`Could not stop agent`);
    };
    if (props.backgroundStop) {
      void props.backgroundStop.submit().then((failure) => {
        if (failure !== null) failed();
      });
      return;
    }
    setInFlight(stop.run);
    stopPaddockSession(client, stop.ref.sessionId, { threadId: stop.ref.threadId }).catch(failed);
  };

  return (
    <View className={props.className}>
      <IconButton
        icon="stop.fill"
        variant="danger"
        accessibilityLabel={
          workflow
            ? stopping
              ? gt`Stopping workflow ${{ label }}`
              : gt`Stop workflow ${{ label }}`
            : stopping
              ? gt`Stopping agent ${{ label }}`
              : gt`Stop agent ${{ label }}`
        }
        disabled={stopping}
        onPress={() =>
          Dialog.confirm({
            title: workflow ? gt`Stop workflow?` : gt`Stop agent?`,
            message: workflow
              ? gt`Every running agent in ${{ label }} stops.`
              : gt`Stop ${{ label }}?`,
            confirmText: gt({ context: "verb, confirm button" })`Stop`,
            destructive: true,
            onConfirm: send,
          })
        }
      />
    </View>
  );
}
