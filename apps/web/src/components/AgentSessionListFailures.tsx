import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";

import {
  failedAgentSessionListsAtom,
  retryFailedAgentSessionLists,
} from "../state/paddockSessions";
import { Button } from "./ui/button";

export function AgentSessionListFailures() {
  const gt = useGT();
  const m = useMessages();
  const failures = useAtomValue(failedAgentSessionListsAtom);
  if (failures.length === 0) return null;
  return (
    <div
      role="alert"
      data-testid="agent-session-list-failures"
      className="mx-2 mb-2 flex flex-col gap-1.5 rounded-md border border-destructive/30 px-2 py-1.5 text-xs text-sidebar-muted-foreground"
    >
      {failures.map((failure) => (
        <p key={failure.environmentId} className="break-words">
          {gt`Some sessions on ${{ agent: failure.agentName }} did not load: ${{ error: m(failure.error) }}`}
        </p>
      ))}
      <Button
        size="xs"
        variant="outline"
        className="self-start"
        onClick={() => retryFailedAgentSessionLists()}
      >
        <T>Retry</T>
      </Button>
    </div>
  );
}
