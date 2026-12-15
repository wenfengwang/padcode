import type { InputItem, Task, Thread } from "@paddockai/client";
import {
  type Entry,
  useItem,
  useSession,
  useTasks,
  useThread,
  useTimeline,
  useTurn,
} from "@paddockai/react";
import {
  paddockQueuedInputs,
  paddockSubagentFacts,
  PaddockTimelineSink,
  paddockVisibleTurnItems,
  type PaddockSubagentFacts,
  type PaddockTimelineCache,
} from "@t3tools/client-runtime/paddock-timeline";
import {
  paddockTurnChanges,
  paddockTurnChangesKey,
  type PaddockTurnChanges,
} from "@t3tools/client-runtime/paddock-turn-changes";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  RunId,
  type ThreadId,
} from "@t3tools/contracts";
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

function EntrySources({ sink, entries }: { sink: PaddockTimelineSink; entries: readonly Entry[] }) {
  return entries.map((entry) =>
    entry.kind === "item" ? (
      <ItemSource key={entry.id} sink={sink} itemId={entry.id} />
    ) : entry.kind === "turn" ? (
      <TurnSource key={entry.id} sink={sink} turnId={entry.id} />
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

const NO_SUBAGENTS: ReadonlyMap<string, PaddockSubagentFacts> = new Map();

export interface PaddockThreadTimeline {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly threads: ReadonlyMap<string, Thread>;
  readonly subagents: ReadonlyMap<string, PaddockSubagentFacts>;
  /** The tasks of all the session's threads. */
  readonly tasks: ReadonlyArray<Task>;
  readonly queue: ReadonlyArray<InputItem>;
  /** Mount inside the session scope: the SDK hooks that feed the timeline. */
  readonly sources: ReactNode;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly notFound: boolean;
  readonly loadMore: () => Promise<void>;
}

/**
 * The scoped session's main timeline, or one of its child threads by the harness's id, as T3 turn
 * items, its history paging, and its images.
 */
export function usePaddockThreadTimeline(threadId?: string): PaddockThreadTimeline {
  const [sink] = useState(() => new PaddockTimelineSink());
  const resolve = useMessages();
  const locale = useLocale();
  const [cached, setCached] = useState<{
    readonly locale: string;
    readonly cache: PaddockTimelineCache;
  }>(() => ({ locale, cache: new WeakMap() }));
  if (cached.locale !== locale) setCached({ locale, cache: new WeakMap() });
  const { cache } = cached;
  const { session } = useSession();
  const main = useTimeline();
  const child = useThread(threadId ?? "main");
  const timeline = threadId === undefined ? main : child;
  const tasks = useTasks({ allThreads: true });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the timeline's entry order to the sink the feed reads
  useLayoutEffect(() => sink.setOrder(timeline.entries), [sink, timeline.entries]);
  const nodes = useSyncExternalStore(sink.subscribe, sink.nodes);
  const threads = useSyncExternalStore(sink.subscribe, sink.threads);
  const input =
    session === null
      ? null
      : {
          sessionId: session.id,
          nodes,
          threads,
          tasks: new Map(tasks.map((task) => [task.id, task])),
          cwd: agentFolderPath(session.cwd),
          harness: session.harness,
          resolve,
        };
  return {
    visibleTurnItems: input === null ? [] : paddockVisibleTurnItems(input, cache),
    threads,
    subagents: input === null ? NO_SUBAGENTS : paddockSubagentFacts(input),
    tasks,
    queue: paddockQueuedInputs(nodes),
    sources: <EntrySources sink={sink} entries={timeline.entries} />,
    loading: timeline.loading,
    hasMore: timeline.hasMore,
    loadingMore: timeline.loadingMore,
    error: timeline.error?.message ?? null,
    notFound: threadId !== undefined && paddockThreadNotFound(child.thread, child.error),
    loadMore: timeline.loadMore,
  };
}

export function usePaddockTurnChanges(
  timeline: PaddockThreadTimeline,
  threadId?: string,
): PaddockTurnChanges {
  const { entries } = useTimeline();
  const latest = useTurn(entries.findLast((entry) => entry.kind === "turn")?.id ?? "").turn;
  const { thread } = useThread(threadId ?? "main");
  const runningTurnId =
    threadId === undefined
      ? latest?.state === "running"
        ? latest.id
        : null
      : (thread?.openTurnId ?? null);
  const next = paddockTurnChanges(
    timeline.visibleTurnItems,
    runningTurnId === null ? null : RunId.make(runningTurnId),
  );
  const key = paddockTurnChangesKey(next);
  const [stable, setStable] = useState({ key, value: next });
  if (stable.key === key) return stable.value;
  setStable({ key, value: next });
  return next;
}

/**
 * Publishes the open thread's rows, runs, subagents and tasks to the thread projection T3 views
 * read for it, and to the sheets above it.
 */
export function usePublishPaddockThreadFacts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  timeline: PaddockThreadTimeline,
): void {
  const key = threadKey({ environmentId, threadId });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the open thread's timeline feeds the projection its sheets and rows read
  useLayoutEffect(() => {
    paddockThreadFacts.publish(appAtomRegistry, key, {
      visibleTurnItems: timeline.visibleTurnItems,
      childThreads: timeline.threads,
      subagents: timeline.subagents,
      tasks: timeline.tasks,
      loading: timeline.loading,
      hasMore: timeline.hasMore,
      loadingMore: timeline.loadingMore,
      error: timeline.error,
    });
  }, [key, timeline]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the projection falls back to the listed shell once the thread closes
  useLayoutEffect(() => () => paddockThreadFacts.publish(appAtomRegistry, key, null), [key]);
}
