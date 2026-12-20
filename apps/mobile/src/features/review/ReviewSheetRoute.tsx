import { useAtomValue } from "@effect/atom-react";
import { SessionScope, useSession } from "@paddockai/react";
import { parsePaddockChildThreadId } from "@t3tools/client-runtime/paddock-child-threads";
import { useGT } from "gt-react-native";

import { LoadingScreen } from "../../components/LoadingScreen";
import { agentSessionTargetAtom } from "../../state/paddockSessions";
import { ReviewSheet, type ReviewSheetRouteProps } from "./ReviewSheet";
import { usePaddockReviewTurns } from "./usePaddockReviewTurns";

export function ReviewSheetRoute(props: ReviewSheetRouteProps) {
  const gt = useGT();
  const { environmentId, threadId } = props.route.params;
  const target = useAtomValue(agentSessionTargetAtom(environmentId, threadId));
  if (target === "pending") {
    return <LoadingScreen message={gt`Loading diff…`} messagePlacement="above-spinner" />;
  }
  if (target !== "available") return <ReviewSheet {...props} cwd={null} paddockTurns={null} />;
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
  const { session } = useSession();
  const { environmentId, threadId } = props.route.params;
  const { childThreadId, ...route } = props;
  const { cwd, turns, sources } = usePaddockReviewTurns(childThreadId);
  if (
    session !== null &&
    (session.agentId !== environmentId ||
      session.id !== (parsePaddockChildThreadId(threadId)?.sessionId ?? threadId))
  )
    return <ReviewSheet {...route} cwd={null} paddockTurns={null} />;
  return (
    <>
      {sources}
      <ReviewSheet {...route} cwd={cwd} paddockTurns={turns} />
    </>
  );
}
