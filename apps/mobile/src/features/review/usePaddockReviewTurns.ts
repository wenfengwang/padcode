import { PaddockError } from "@paddockai/client";
import { useSession } from "@paddockai/react";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import type { PaddockTurnChanges } from "@t3tools/client-runtime/paddock-turn-changes";
import { useMessages } from "gt-react-native";
import type { ReactNode } from "react";

import { usePaddockThreadTimeline, usePaddockTurnChanges } from "../../state/paddockThread";
import {
  paddockConnectionPhase,
  projectThreadContentPresentation,
} from "../threads/threadContentPresentation";

export interface PaddockReviewTurns {
  readonly changes: PaddockTurnChanges;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly reconnect: (() => void) | null;
}

export function usePaddockReviewTurns(childThreadId: string | undefined): {
  readonly cwd: string | null;
  readonly turns: PaddockReviewTurns;
  readonly sources: ReactNode;
} {
  const resolve = useMessages();
  const { session, connection, error, reconnect } = useSession();
  const timeline = usePaddockThreadTimeline(childThreadId);
  const changes = usePaddockTurnChanges(timeline, childThreadId);
  const presentation = projectThreadContentPresentation({
    hasDetail:
      session !== null && connection !== "deleted" && !timeline.loading && timeline.error === null,
    detailError: timeline.error,
    detailDeleted:
      connection === "deleted" ||
      (session === null && error instanceof PaddockError && error.status === 404),
    connectionState: paddockConnectionPhase(connection),
    resolve,
  });
  return {
    cwd: session === null ? null : agentFolderPath(session.cwd),
    sources: timeline.sources,
    turns: {
      changes,
      isLoading: presentation.kind === "loading",
      error: presentation.kind === "unavailable" ? presentation.detail : null,
      reconnect: connection === "error" ? reconnect : null,
    },
  };
}
