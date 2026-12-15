import type { InputItem } from "@paddockai/client";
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
  PaddockTimelineSink,
  type PaddockTimelineSnapshot,
  type PaddockTimelineView,
} from "@t3tools/client-runtime/paddock-timeline";
import {
  paddockTurnChanges,
  paddockTurnChangesKey,
  type PaddockTurnChanges,
} from "@t3tools/client-runtime/paddock-turn-changes";
import type { PaddockThreadShellInputs } from "@t3tools/client-runtime/agents/thread-facts";
import { RunId } from "@t3tools/contracts";
import { useLocale, useMessages } from "gt-react-native";
import { type ReactNode, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { paddockThreadNotFound } from "../features/threads/threadContentPresentation";
import { appAtomRegistry } from "./atom-registry";
import { paddockThreadFacts } from "./threads";

function ThreadSource({ sink, threadId }: { sink: PaddockTimelineSink; threadId: string }) {
  const { thread } = useThread(threadId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this thread to the timeline sink the feed reads
  useLayoutEffect(() => {
    sink.setThread(threadId, thread);
    return () => sink.setThread(threadId, undefined);
  }, [sink, threadId, thread]);
  return null;
}

function ItemSource({ sink, itemId }: { sink: PaddockTimelineSink; itemId: string }) {
  const item = useItem(itemId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this item, with its streamed text, to the timeline sink the feed reads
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this marker to the timeline sink the feed reads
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this turn's header and entry order to the timeline sink the feed reads
  useLayoutEffect(() => {
    sink.setTurn(turnId, turn, entries);
  }, [sink, turnId, turn, entries]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops this turn from the timeline sink when it leaves the timeline
  useLayoutEffect(() => () => sink.dropTurn(turnId), [sink, turnId]);
  return <EntrySources sink={sink} entries={entries} />;
}

export interface PaddockThreadTimeline extends PaddockTimelineSnapshot {
  readonly sink: PaddockTimelineSink;
  readonly queue: ReadonlyArray<InputItem>;
  /**
   * The SDK hooks that feed the timeline. Mount them inside the component that calls
   * `usePaddockThreadTimeline`, so their layout effects run before the one handing the sink its view.
   */
  readonly sources: ReactNode;
  readonly notFound: boolean;
}

/**
 * The scoped session's main timeline, or one of its child threads by the harness's id, as T3 turn
 * items and its history paging: one snapshot of the timeline sink. A new thread starts a new sink;
 * the route's session scope is keyed by its session, so a new session mounts this hook anew.
 */
export function usePaddockThreadTimeline(threadId?: string): PaddockThreadTimeline {
  const resolve = useMessages();
  const locale = useLocale();
  const { session } = useSession();
  const scope = threadId ?? "main";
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
  return {
    ...snapshot,
    sink,
    queue: paddockQueuedInputs(snapshot.nodes),
    sources: <EntrySources sink={sink} entries={timeline.entries} />,
    notFound: threadId !== undefined && paddockThreadNotFound(child.thread, child.error),
  };
}

export function usePaddockTurnChanges(timeline: PaddockThreadTimeline): PaddockTurnChanges {
  const next = paddockTurnChanges(
    timeline.visibleTurnItems,
    timeline.openTurnId === null ? null : RunId.make(timeline.openTurnId),
  );
  const key = paddockTurnChangesKey(next);
  const [stable, setStable] = useState({ key, value: next });
  if (stable.key === key) return stable.value;
  setStable({ key, value: next });
  return next;
}

export function usePublishPaddockThreadFacts(
  timeline: PaddockThreadTimeline,
  inputs: PaddockThreadShellInputs,
): void {
  const { sink } = timeline;
  const [bound, setBound] = useState(() => ({
    sink,
    facts: paddockThreadFacts.owner(appAtomRegistry),
  }));
  if (bound.sink !== sink) setBound({ sink, facts: paddockThreadFacts.owner(appAtomRegistry) });
  const { facts } = bound;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the sink's current snapshot, after this render's view reached it, to the projection its sheets and rows read
  useLayoutEffect(() => facts.publish(sink.snapshot(), inputs));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the thread has no projection once its view or its sink is gone, and a page it loads ends there
  useLayoutEffect(() => facts.release, [facts]);
}
