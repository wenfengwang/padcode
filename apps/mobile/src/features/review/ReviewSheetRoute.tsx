import { useAtomValue } from "@effect/atom-react";
import { SessionScope } from "@paddockai/react";
import { parsePaddockChildThreadId } from "@t3tools/client-runtime/paddock-child-threads";
import { useGT } from "gt-react-native";

import { LoadingScreen } from "../../components/LoadingScreen";
import { isAgentEnvironmentAtom } from "../../state/agents";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { ReviewSheet, type ReviewSheetRouteProps } from "./ReviewSheet";
import { usePaddockReviewTurns } from "./usePaddockReviewTurns";

export function ReviewSheetRoute(props: ReviewSheetRouteProps) {
  const gt = useGT();
  const { environmentId, threadId } = props.route.params;
  const isAgent = useAtomValue(isAgentEnvironmentAtom(environmentId));
  if (isAgent === null) {
    return <LoadingScreen message={gt`Loading diff…`} messagePlacement="above-spinner" />;
  }
  if (!isAgent) return <ThreadReviewSheet {...props} />;
  const child = parsePaddockChildThreadId(threadId);
  return (
    <SessionScope key={threadId} sessionId={child?.sessionId ?? threadId}>
      <AgentReviewSheet {...props} childThreadId={child?.threadId} />
    </SessionScope>
  );
}

function ThreadReviewSheet(props: ReviewSheetRouteProps) {
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  return <ReviewSheet {...props} cwd={selectedThreadCwd} paddockTurns={null} />;
}

function AgentReviewSheet(
  props: ReviewSheetRouteProps & { readonly childThreadId: string | undefined },
) {
  const { childThreadId, ...route } = props;
  const { cwd, turns, sources } = usePaddockReviewTurns(childThreadId);
  return (
    <>
      {sources}
      <ReviewSheet {...route} cwd={cwd} paddockTurns={turns} />
    </>
  );
}
