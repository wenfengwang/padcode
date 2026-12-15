import { PaddockError } from "@paddockai/client";
import { useSession } from "@paddockai/react";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import { paddockTurnChanges } from "@t3tools/client-runtime/paddock-turn-changes";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";

import { usePaddockThreadTimeline, usePaddockTurnChanges } from "../../state/paddockThread";
import type { PaddockReviewTurns } from "./useReviewSections";

export const LOADING_REVIEW_TURNS: PaddockReviewTurns = {
  changes: paddockTurnChanges([], null),
  workspaceRoot: null,
  isLoading: true,
  error: null,
};

export function usePaddockReviewTurns(childThreadId: string | undefined): {
  readonly turns: PaddockReviewTurns;
  readonly sources: ReactNode;
} {
  const gt = useGT();
  const { session, connection, error } = useSession();
  const timeline = usePaddockThreadTimeline(childThreadId);
  const changes = usePaddockTurnChanges(timeline, childThreadId);
  const failure =
    connection === "deleted" ||
    (session === null && error instanceof PaddockError && error.status === 404)
      ? gt`This thread was deleted.`
      : session === null && connection === "error"
        ? gt`Connection lost`
        : timeline.error;
  return {
    sources: timeline.sources,
    turns: {
      changes,
      workspaceRoot: session === null ? null : agentFolderPath(session.cwd),
      isLoading: failure === null && (session === null || timeline.loading),
      error: failure,
    },
  };
}
