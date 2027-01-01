import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import { T, useGT, useMessages } from "gt-react";

import { usePaddockThreadTimeline } from "~/state/paddockThread";
import { InlineButton } from "../ui/button";

export function LoadEarlierTurns() {
  const gt = useGT();
  const messages = useMessages();
  const timeline = usePaddockThreadTimeline();
  if (!timeline) return null;
  return (
    <>
      {timeline.error ? <p role="status">{threadErrorText(timeline.error, messages)}</p> : null}
      <InlineButton disabled={timeline.loadingMore} onClick={() => void timeline.loadMore()}>
        {timeline.loadingMore
          ? gt`Loading earlier turns…`
          : timeline.error
            ? gt`Retry`
            : gt`Load earlier turns`}
      </InlineButton>
    </>
  );
}

/** Says that changed repositories come from the loaded turns only, while earlier ones remain. */
export function LoadedTurnsNotice({ className }: { readonly className: string }) {
  const timeline = usePaddockThreadTimeline();
  const partial =
    timeline !== null &&
    (timeline.loadingMore || timeline.error !== null || (timeline.hasMore && !timeline.loading));
  if (!partial) return null;
  return (
    <div className={className}>
      <p>
        <T>Only the loaded part of this conversation was checked for changed repositories.</T>
      </p>
      <LoadEarlierTurns />
    </div>
  );
}
