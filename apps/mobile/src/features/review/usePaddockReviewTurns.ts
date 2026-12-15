import { useSession } from "@paddockai/react";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import type { PaddockTurnChanges } from "@t3tools/client-runtime/paddock-turn-changes";
import { useMessages } from "gt-react-native";
import type { ReactNode } from "react";

import { usePaddockThreadTimeline, usePaddockTurnChanges } from "../../state/paddockThread";
import {
  paddockConnectionPhase,
  paddockSessionDeleted,
  projectThreadContentPresentation,
} from "../threads/threadContentPresentation";

export interface PaddockReviewTurns {
  readonly changes: PaddockTurnChanges;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly retry: (() => void) | null;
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
  const deleted = paddockSessionDeleted({
    connection,
    session,
    error,
    threadNotFound: timeline.notFound,
  });
  const presentation = projectThreadContentPresentation({
    hasDetail: !deleted && !timeline.loading,
    detailError: timeline.error,
    detailDeleted: deleted,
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
      retry:
        connection === "error"
          ? reconnect
          : timeline.loading && timeline.error !== null
            ? () => void timeline.loadMore()
            : null,
    },
  };
}
