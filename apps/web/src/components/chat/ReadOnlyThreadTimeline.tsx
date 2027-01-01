import type { LegendListRef } from "@legendapp/list/react";
import {
  EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import { useRef, type ReactNode } from "react";

import { useIncrementalTimelineEntries } from "~/hooks/useIncrementalTimelineEntries";
import { SideThreadsOpenContext } from "~/hooks/useSideThreadTrigger";
import { useTheme } from "~/hooks/useTheme";
import { usePaddockThreadTimeline } from "~/state/paddockThread";
import { PaddockItemTextProvider } from "~/state/paddockTimeline";
import type { ChatFileAttachment } from "~/types";

import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { MessagesTimeline, type MessagesTimelineHistoryControls } from "./MessagesTimeline";
import { ScrollToEndButton } from "./TimelineOverlays";
import type { TimelineRow } from "./timelineRowContext";
import { useTimelineFollow } from "./useTimelineFollow";

// The timeline needs an environment id to key its rows. No environment answers to this one, so a
// row that would ask the thread's environment for something gets nothing.
export const READ_ONLY_ENVIRONMENT_ID = EnvironmentId.make("guest");
const NO_TURN_DIFFS: ReadonlyArray<never> = [];
const NO_OPTIMISTIC_MESSAGES: ReadonlyArray<never> = [];
const NO_RUNS: ReadonlyArray<never> = [];
const NO_ITEMS: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [];
const ignore = () => {};

/**
 * The scoped Paddock session's timeline, read-only: every action that would reach the thread's
 * environment (fork, revert, reply, diffs, files, other threads, shell, approvals) is left out, so
 * its control does not render. The guest page shows a shared thread this way.
 */
export function ReadOnlyThreadTimeline(props: {
  /** Keys the list. It holds no ":" so the timeline finds no environment thread behind it. */
  readonly threadKey: string;
  /** The Paddock thread whose attachments the rows read. */
  readonly attachmentThreadId?: ThreadId;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (file: ChatFileAttachment) => void;
  readonly renderHtmlRender: (row: Extract<TimelineRow, { kind: "html-render" }>) => ReactNode;
  readonly renderFooter?: (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) => ReactNode;
  /** What stands below the timeline, where the composer would. */
  readonly children: (controls: { readonly scrollToEnd: () => void }) => ReactNode;
}) {
  const { threadKey } = props;
  const listRef = useRef<LegendListRef | null>(null);
  const { resolvedTheme } = useTheme();
  const timeline = usePaddockThreadTimeline();
  const items = timeline?.visibleTurnItems ?? NO_ITEMS;
  const entries = useIncrementalTimelineEntries(threadKey, {
    visibleTurnItems: items,
    optimisticMessages: NO_OPTIMISTIC_MESSAGES,
  });
  const run = timeline?.run ?? null;
  const historyControls: MessagesTimelineHistoryControls | undefined =
    timeline !== null && (timeline.hasMore || timeline.loadingMore || timeline.error !== null)
      ? {
          hasMoreHistory: timeline.hasMore,
          loading: timeline.loadingMore,
          error: timeline.error,
          onLoadEarlier: () => void timeline.loadMore(),
        }
      : undefined;
  const follow = useTimelineFollow({
    legendListRef: listRef,
    composerTimelineInset: 0,
    routeThreadKey: threadKey,
    activeThreadKey: threadKey,
    // Not a server thread: new turns follow the end instead of anchoring near the top.
    isServerThread: false,
    serverProjection: null,
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: entries,
    timelineAnchorMessageId: null,
    setTimelineAnchor: ignore,
  });
  return (
    <>
      <div className="relative min-h-0 flex-1">
        <SideThreadsOpenContext value={false}>
          <PaddockItemTextProvider value={timeline?.sink ?? null}>
            <MessagesTimeline
              listRef={listRef}
              timelineEntries={entries}
              isWorking={run?.isWorking ?? false}
              syncing={timeline?.loading ?? true}
              activeTurnStartedAt={run?.activeTurnStartedAt ?? null}
              latestRun={run?.latestRun ?? null}
              {...(timeline === null ? {} : { runWorkMs: timeline.runWorkMs })}
              runningRunId={run?.runningRunId ?? null}
              turnDiffSummaries={NO_TURN_DIFFS}
              runs={NO_RUNS}
              routeThreadKey={threadKey}
              {...(props.attachmentThreadId === undefined
                ? {}
                : { attachmentThreadId: props.attachmentThreadId })}
              onOpenThread={ignore}
              supportsConversationRollback={false}
              onRevertToTurnCount={ignore}
              isRevertingCheckpoint={false}
              onImageExpand={props.onImageExpand}
              onFileOpen={props.onFileOpen}
              onFileDownload={props.onFileOpen}
              renderHtmlRender={props.renderHtmlRender}
              historyControls={historyControls}
              activeThreadEnvironmentId={READ_ONLY_ENVIRONMENT_ID}
              markdownCwd={undefined}
              resolvedTheme={resolvedTheme}
              timestampFormat="locale"
              workspaceRoot={undefined}
              anchorMessageId={null}
              onAnchorReady={ignore}
              onAnchorSizeChanged={ignore}
              contentInsetEndAdjustment={0}
              emptyPlaceholderInset={0}
              liveFollowEnabled={follow.timelineLiveFollowEnabled}
              onIsAtEndChange={follow.onIsAtEndChangeStable}
              onViewportAttach={follow.attachTimelineViewport}
              onFooterGrow={follow.onTimelineFooterGrowStable}
              footer={props.renderFooter?.(items) ?? null}
            />
          </PaddockItemTextProvider>
        </SideThreadsOpenContext>
        {follow.showScrollToBottom ? (
          <ScrollToEndButton
            summary={null}
            bottom={4}
            onScrollToEnd={() => follow.scrollToEnd(true)}
          />
        ) : null}
      </div>
      {props.children({ scrollToEnd: () => follow.scrollToEnd(true) })}
    </>
  );
}
