import { type ComponentProps, useLayoutEffect } from "react";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import type { TimelineEntriesInput, TimelineEntry } from "../../session-logic";
import { type PaddockThreadTimeline, usePaddockThreadTimeline } from "../../state/paddockThread";
import { PaddockItemTextProvider } from "../../state/paddockTimeline";
import {
  peekRememberedRunWorkMs,
  peekRememberedThreadTimeline,
  rememberReadyThreadTimeline,
  resolveThreadSwitchTimeline,
  timelineHasEphemeralPreviewUrls,
} from "../ChatView.logic";
import { MessagesTimeline } from "./MessagesTimeline";

type ThreadTimelineProps = Omit<ComponentProps<typeof MessagesTimeline>, "timelineEntries"> & {
  entriesInput: Omit<TimelineEntriesInput, "visibleTurnItems">;
  /** A local draft's optimistic rows; null for a server thread. */
  draftEntries: ReadonlyArray<TimelineEntry> | null;
  activeThreadKey: string | null;
  syncing: boolean;
  detailLoading: boolean;
};

function DisplayedTimeline({
  entries,
  runWorkMs,
  activeThreadKey,
  syncing,
  detailLoading,
  ...timelineProps
}: Omit<ThreadTimelineProps, "entriesInput" | "draftEntries"> & {
  entries: ReadonlyArray<TimelineEntry>;
}) {
  const displayedEntries = resolveThreadSwitchTimeline({
    loading: entries.length === 0 && syncing,
    activeThreadKey,
    nextEntries: entries,
    rememberedForActive: peekRememberedThreadTimeline<typeof entries>(activeThreadKey),
  });
  const displayedRunWorkMs =
    displayedEntries === entries ? runWorkMs : peekRememberedRunWorkMs(activeThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stores the committed ready timeline in the module-level cache used during thread switches
  useLayoutEffect(() => {
    if (detailLoading || entries.length === 0 || timelineHasEphemeralPreviewUrls(entries)) {
      return;
    }
    rememberReadyThreadTimeline({ threadKey: activeThreadKey, entries, runWorkMs });
  }, [activeThreadKey, detailLoading, entries, runWorkMs]);
  return (
    <MessagesTimeline
      {...timelineProps}
      {...(displayedRunWorkMs === undefined ? {} : { runWorkMs: displayedRunWorkMs })}
      syncing={syncing}
      timelineEntries={displayedEntries}
    />
  );
}

function PaddockTimelineView({
  timeline,
  entriesInput,
  draftEntries: _draftEntries,
  syncing,
  detailLoading,
  ...timelineProps
}: ThreadTimelineProps & { timeline: PaddockThreadTimeline }) {
  const entries = useIncrementalTimelineEntries(timelineProps.activeThreadKey, {
    ...entriesInput,
    visibleTurnItems: timeline.visibleTurnItems,
  });
  return (
    <PaddockItemTextProvider value={timeline.sink}>
      <DisplayedTimeline
        {...timelineProps}
        entries={entries}
        runWorkMs={timeline.runWorkMs}
        syncing={syncing || timeline.loading}
        detailLoading={detailLoading || timeline.loading}
        {...(timeline.hasMore || timeline.loadingMore || timeline.error !== null
          ? {
              historyControls: {
                hasMoreHistory: timeline.hasMore,
                loading: timeline.loadingMore,
                error: timeline.error,
                onLoadEarlier: () => void timeline.loadMore(),
              },
            }
          : {})}
      />
    </PaddockItemTextProvider>
  );
}

export function ThreadTimeline(props: ThreadTimelineProps) {
  const timeline = usePaddockThreadTimeline();
  if (timeline !== null && props.draftEntries === null) {
    return <PaddockTimelineView {...props} timeline={timeline} />;
  }
  const { entriesInput: _entriesInput, draftEntries, ...timelineProps } = props;
  return <DisplayedTimeline {...timelineProps} entries={draftEntries ?? []} />;
}
