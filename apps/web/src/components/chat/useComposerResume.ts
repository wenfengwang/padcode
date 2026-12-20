import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useState } from "react";
import { resumeFollowUpQueue } from "../../padcodeApi";
import { updateFollowUpQueue } from "../../state/followUpQueue";
import type { makeThreadErrorSetter } from "../ChatView.logic";
import { draftSendState } from "./chatViewSend";
import type { useTimelineFollow } from "./useTimelineFollow";

interface ComposerResumeInput {
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly canResume: boolean;
  readonly isSendBusy: boolean;
  readonly threadDetailLoading: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly scrollToEnd: ReturnType<typeof useTimelineFollow>["scrollToEnd"];
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}

/** Releases the follow-ups a stop held. Shares the per-route send lock with the composer's sends. */
export function useComposerResume(input: ComposerResumeInput) {
  const {
    routeThreadKey,
    currentRouteThreadKeyRef,
    activeThread,
    canResume,
    isSendBusy,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    scrollToEnd,
    setThreadError,
  } = input;
  const [resumingThreadKeys, setResumingThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const isResuming = resumingThreadKeys.has(routeThreadKey);
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);

  const onResume = async () => {
    if (
      !activeThread ||
      !canResume ||
      isSendBusy ||
      isResuming ||
      threadDetailLoading ||
      activeEnvironmentUnavailable ||
      sendInFlightRef.current
    ) {
      return;
    }
    const threadId = activeThread.id;
    sendInFlightRef.current = true;
    setResumingThreadKeys((current) => new Set(current).add(routeThreadKey));
    setThreadError(threadId, null);
    await updateFollowUpQueue(resumeFollowUpQueue(threadId))
      .then(
        () => {
          if (currentRouteThreadKeyRef.current === routeThreadKey) scrollToEnd();
        },
        (error: unknown) => {
          setThreadError(
            threadId,
            thrownErrorMessage(error, m) ?? m(msg("Could not resume session.")),
          );
        },
      )
      .finally(() => {
        sendInFlightRef.current = false;
        setResumingThreadKeys((current) => {
          const next = new Set(current);
          next.delete(routeThreadKey);
          return next;
        });
      });
  };

  return { onResume, isResuming };
}
