import type { InputItem, Thread } from "@paddockai/client";
import {
  type Entry,
  useItem,
  useMarker,
  useSession,
  useTasks,
  useThread,
  useTimeline,
  useTurn,
} from "@paddockai/react";
import {
  paddockQueuedInputs,
  paddockTimelineRun,
  PaddockTimelineSink,
  paddockUsageLimitRun,
  type PaddockTimelineRun,
  type PaddockTimelineSnapshot,
  type PaddockTimelineView,
} from "@t3tools/client-runtime/paddock-timeline";
import { paddockChildThreadsAsking } from "@t3tools/client-runtime/paddock-child-threads";
import { useLocale, useMessages } from "gt-react";
import { createContext, use, useLayoutEffect, useState, useSyncExternalStore } from "react";

const PaddockItemTextContext = createContext<PaddockTimelineSink | null>(null);

export const PaddockItemTextProvider = PaddockItemTextContext;

const noSubscribe = () => () => {};

export function usePaddockItemText(itemId: string | undefined): string | null {
  const sink = use(PaddockItemTextContext);
  return useSyncExternalStore(sink?.subscribe ?? noSubscribe, () =>
    sink === null || itemId === undefined ? null : sink.itemText(itemId),
  );
}

function ThreadSource({ sink, threadId }: { sink: PaddockTimelineSink; threadId: string }) {
  const { thread } = useThread(threadId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this thread to the timeline sink the flat renderers read
  useLayoutEffect(() => {
    sink.setThread(threadId, thread);
    return () => sink.setThread(threadId, undefined);
  }, [sink, threadId, thread]);
  return null;
}

function ItemSource({ sink, itemId }: { sink: PaddockTimelineSink; itemId: string }) {
  const item = useItem(itemId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this item, with its streamed text, to the timeline sink the flat renderers read
  useLayoutEffect(() => {
    sink.setItem(itemId, item);
    return () => sink.setItem(itemId, undefined);
  }, [sink, itemId, item]);
  const spawned =
    item?.kind === "thread"
      ? item.spawnedThreadId
      : item?.kind === "tool_call"
        ? item.spawnedThreadId
        : null;
  return spawned ? <ThreadSource sink={sink} threadId={spawned} /> : null;
}

function MarkerSource({ sink, markerId }: { sink: PaddockTimelineSink; markerId: string }) {
  const marker = useMarker(markerId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this marker to the timeline sink the flat renderers read
  useLayoutEffect(() => {
    sink.setMarker(markerId, marker);
    return () => sink.setMarker(markerId, undefined);
  }, [sink, markerId, marker]);
  return null;
}

function EntrySources({ sink, entries }: { sink: PaddockTimelineSink; entries: readonly Entry[] }) {
  return entries.map((entry) =>
    entry.kind === "item" ? (
      <ItemSource key={entry.id} sink={sink} itemId={entry.id} />
    ) : entry.kind === "turn" ? (
      <TurnSource key={entry.id} sink={sink} turnId={entry.id} />
    ) : entry.kind === "marker" ? (
      <MarkerSource key={entry.id} sink={sink} markerId={entry.id} />
    ) : null,
  );
}

function TurnSource({ sink, turnId }: { sink: PaddockTimelineSink; turnId: string }) {
  const { turn, entries } = useTurn(turnId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this turn's header and entry order to the timeline sink the flat renderers read
  useLayoutEffect(() => {
    sink.setTurn(turnId, turn, entries);
  }, [sink, turnId, turn, entries]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops this turn from the timeline sink when it leaves the timeline
  useLayoutEffect(() => () => sink.dropTurn(turnId), [sink, turnId]);
  return <EntrySources sink={sink} entries={entries} />;
}

/**
 * The scoped session's main timeline, or one of its child threads, with history paging, as T3 rows
 * read them: one snapshot of the timeline sink, with the sources that feed it. The sources mount
 * inside the component that calls this hook, so their layout effects run before its own, which
 * hands the sink the view of this render. A new session or thread starts a new sink.
 */
export function usePaddockVisibleTurnItems(
  threadId?: string,
  sessionId?: string,
): PaddockTimelineSnapshot & {
  readonly snapshot: PaddockTimelineSnapshot;
  readonly usageLimitRun: ReturnType<typeof paddockUsageLimitRun>;
  readonly sources: React.ReactNode;
  readonly sink: PaddockTimelineSink;
  readonly run: PaddockTimelineRun;
  readonly queue: ReadonlyArray<InputItem>;
} {
  const resolve = useMessages();
  const locale = useLocale();
  const { session } = useSession();
  const scope = `${sessionId ?? session?.id ?? ""}\n${threadId ?? "main"}`;
  const [owned, setOwned] = useState(() => ({ scope, sink: new PaddockTimelineSink() }));
  if (owned.scope !== scope) setOwned({ scope, sink: new PaddockTimelineSink() });
  const { sink } = owned;
  const main = useTimeline();
  const child = useThread(threadId ?? "main");
  const timeline = threadId === undefined ? main : child;
  const tasks = useTasks({ allThreads: true });
  const view: PaddockTimelineView = {
    session,
    threadId: threadId ?? "main",
    entries: timeline.entries,
    tasks,
    openTurnId: child.thread?.openTurnId ?? null,
    loading: timeline.loading,
    hasMore: timeline.hasMore,
    loadingMore: timeline.loadingMore,
    error: timeline.error?.message ?? null,
    loadMore: timeline.loadMore,
    resolve,
    locale,
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the sink this render's view once its sources have reported, so its snapshot never pairs this view with older rows
  useLayoutEffect(() => sink.setView(view));
  const snapshot = useSyncExternalStore(sink.subscribe, sink.snapshot);
  const latest = snapshot.nodes.findLast((node) => node.kind === "turn");
  return {
    ...snapshot,
    snapshot,
    usageLimitRun: paddockUsageLimitRun(snapshot.nodes, snapshot.visibleTurnItems),
    sources: <EntrySources sink={sink} entries={timeline.entries} />,
    sink,
    run: paddockTimelineRun(snapshot.openTurnId, latest?.kind === "turn" ? latest.turn : undefined),
    queue: paddockQueuedInputs(snapshot.nodes),
  };
}

/**
 * The scoped session's child threads that wait for an answer, read wherever they live (a nested
 * subagent's or a workflow agent's too), with the sources that read them.
 */
export function usePaddockAskingThreads(): {
  readonly threads: ReadonlyMap<string, Thread>;
  readonly sources: React.ReactNode;
} {
  const [sink] = useState(() => new PaddockTimelineSink());
  const { session } = useSession();
  const { threads } = useSyncExternalStore(sink.subscribe, sink.snapshot);
  return {
    threads,
    sources: paddockChildThreadsAsking(session?.summary.pendingQuestions ?? []).map((threadId) => (
      <ThreadSource key={threadId} sink={sink} threadId={threadId} />
    )),
  };
}
