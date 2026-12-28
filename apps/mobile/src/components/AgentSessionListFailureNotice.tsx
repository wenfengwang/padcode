import type { AgentSessionListFailure } from "@t3tools/client-runtime/agents/session-lists";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { retryFailedAgentSessionLists } from "../state/paddockSessions";
import { Button } from "./ui/Button";
import { Notice } from "./ui/Notice";

/** A screen waiting on an agent's session list says why it still waits, with Retry. */
export function AgentSessionListFailureNotice(props: {
  readonly failure: AgentSessionListFailure;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <View className="flex-1 justify-center gap-4 bg-screen px-6">
      <Notice
        tone="danger"
        message={gt`Some sessions of ${{ agent: props.failure.agentName }} did not load: ${{ error: m(props.failure.error) }}`}
      />
      <Button tone="primary" label={gt`Retry`} onPress={retryFailedAgentSessionLists} />
    </View>
  );
}
