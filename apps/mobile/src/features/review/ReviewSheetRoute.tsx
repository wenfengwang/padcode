import { useAtomValue } from "@effect/atom-react";
import { SessionScope } from "@paddockai/react";
import { parsePaddockChildThreadId } from "@t3tools/client-runtime/paddock-child-threads";
import { useGT } from "gt-react-native";

import { LoadingScreen } from "../../components/LoadingScreen";
import { agentListAtom, isAgentAtom } from "../../state/agents";
import { ReviewSheet, type ReviewSheetRouteProps } from "./ReviewSheet";
import { usePaddockReviewTurns } from "./usePaddockReviewTurns";

export function ReviewSheetRoute(props: ReviewSheetRouteProps) {
  const gt = useGT();
  const { environmentId, threadId } = props.route.params;
  const agentsReady = useAtomValue(agentListAtom, (agents) => agents.isReady);
  const isAgent = useAtomValue(isAgentAtom(environmentId));
  if (!agentsReady) {
    return <LoadingScreen message={gt`Loading diff…`} messagePlacement="above-spinner" />;
  }
  if (!isAgent) return <ReviewSheet {...props} cwd={null} paddockTurns={null} />;
  const child = parsePaddockChildThreadId(threadId);
  return (
    <SessionScope key={threadId} sessionId={child?.sessionId ?? threadId}>
      <AgentReviewSheet {...props} childThreadId={child?.threadId} />
    </SessionScope>
  );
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
