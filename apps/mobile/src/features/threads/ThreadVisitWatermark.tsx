import { useIsFocused } from "@react-navigation/native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useEffect } from "react";

import { useAppActive } from "../../lib/appState";
import { trackSessionVisit } from "../../state/readState";

/** Records the visit on the Padcode API while the thread is on screen, again as its activity advances. */
export function ThreadVisitWatermark(props: {
  readonly thread: Pick<EnvironmentThreadShell, "id" | "updatedAt">;
}) {
  const focused = useIsFocused();
  const appActive = useAppActive();
  const viewed = focused && appActive;
  const sessionId = props.thread.id;
  const updatedAt = props.thread.updatedAt;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the visit on the API while the user looks at the thread, again as its activity advances
  useEffect(() => {
    if (viewed) trackSessionVisit(sessionId, updatedAt);
  }, [viewed, sessionId, updatedAt]);
  return null;
}
