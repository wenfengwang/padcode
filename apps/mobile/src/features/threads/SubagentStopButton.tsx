import { usePaddock } from "@paddockai/react";
import {
  paddockSubagentStopTarget,
  stopPaddockChildThread,
} from "@t3tools/client-runtime/paddock-child-threads";
import type { EnvironmentId, OrchestrationV2Subagent } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { useAgentAccess } from "../../state/agentFiles";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";

export function SubagentStopButton(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly className?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const client = usePaddock();
  const target = paddockSubagentStopTarget(props.subagent);
  const canStop = useAgentAccess(props.environmentId).canOperateThreads;
  const [stopping, setStopping] = useState(false);

  if (target === null || !canStop) return null;

  const workflow = props.subagent.workflow !== undefined;
  const label =
    props.subagent.workflow?.name ?? resolveSubagentRowPresentation(props.subagent, messages).title;
  const stop = async () => {
    setStopping(true);
    const stopped = await stopPaddockChildThread(client, target).then(
      () => true,
      () => false,
    );
    setStopping(false);
    if (!stopped) {
      Dialog.alert(workflow ? gt`Could not stop workflow` : gt`Could not stop agent`);
    }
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
            onConfirm: () => void stop(),
          })
        }
      />
    </View>
  );
}
