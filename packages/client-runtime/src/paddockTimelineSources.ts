import type { Thread } from "@paddockai/client";
import {
  type Entry,
  useItem,
  useMarker,
  usePaddock,
  useSession,
  useTask,
  useTasks,
  useThread,
  useThreadList,
  useThreads,
  useTimeline,
  useTurn,
} from "@paddockai/react";
import { MAX_NAMED_BACKGROUND_REPORTS } from "@t3tools/provider-core/server/notification";
import type { M } from "gt-i18n";
import {
  createElement,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import type { PaddockThreadFactsOwner, PaddockThreadShellInputs } from "./agents/threadFacts.ts";
import {
  PaddockTimelineSink,
  type PaddockTimelineSnapshot,
  type PaddockTimelineView,
} from "./paddockTimeline.ts";

interface SinkProps {
  readonly sink: PaddockTimelineSink;
}

interface TimelineProps extends SinkProps {
  readonly threads: ReadonlyMap<string, Thread>;
}

/** A visible workflow also gets the members on the session's child-list pages via useThreads. */
function WorkflowMembersSource() {
  useThreadList();
  return null;
}

/**
 * Reads a task the session's store may not hold: a task is on the main thread's page where it
 * started, so a child thread's task or a trigger's earlier task can be on a page not loaded.
 */
function TaskSource({ taskId }: { readonly taskId: string }) {
  useTask(taskId);
  return null;
}

function ItemSource({ sink, itemId, threads }: TimelineProps & { readonly itemId: string }) {
  const item = useItem(itemId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this item, with its streamed text, to the timeline sink the views read
  useLayoutEffect(() => {
    sink.setItem(itemId, item);
    return () => sink.setItem(itemId, undefined);
  }, [sink, itemId, item]);
  if (item?.kind === "task") return createElement(TaskSource, { taskId: item.taskId });
  if (item?.kind !== "thread" && item?.kind !== "tool_call") return null;
  const threadId = item.spawnedThreadId;
  if (!threadId) return null;
  const thread = threads.get(threadId);
  if (!thread) return createElement(ThreadLookupSource, { sink, threadId, kind: "launch" });
  return thread.kind === "workflow" ? createElement(WorkflowMembersSource) : null;
}

function MarkerSource({ sink, markerId }: SinkProps & { readonly markerId: string }) {
  const marker = useMarker(markerId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this marker to the timeline sink the views read
  useLayoutEffect(() => {
    sink.setMarker(markerId, marker);
    return () => sink.setMarker(markerId, undefined);
  }, [sink, markerId, marker]);
  return null;
}

function ThreadLookupSource({
  sink,
  threadId,
  kind,
}: SinkProps & { readonly threadId: string; readonly kind: "launch" | "trigger" }) {
  const client = usePaddock();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a nested launch or completion can name a thread outside the session's loaded headers
  useLayoutEffect(
    () =>
      sink.acquireThreadLookup(threadId, kind, (sessionId, signal) =>
        client.session(sessionId).getThread(threadId, { signal }),
      ),
    [client, sink, threadId, kind],
  );
  return null;
}

function TurnSource({ sink, turnId, threads }: TimelineProps & { readonly turnId: string }) {
  const { turn, entries } = useTurn(turnId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this turn's header and entry order to the timeline sink the views read
  useLayoutEffect(() => {
    sink.setTurn(turnId, turn, entries);
  }, [sink, turnId, turn, entries]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops this turn from the timeline sink when it leaves the timeline
  useLayoutEffect(() => () => sink.dropTurn(turnId), [sink, turnId]);
  const triggers = turn?.triggers ?? [];
  const named = turn?.origin === "harness" && triggers.length <= MAX_NAMED_BACKGROUND_REPORTS;
  return [
    createElement(PaddockTimelineSources, { key: "entries", sink, entries, threads }),
    ...triggers.map((trigger) =>
      trigger.kind === "task"
        ? createElement(TaskSource, { key: `task:${trigger.id}`, taskId: trigger.id })
        : named && !threads.has(trigger.id)
          ? createElement(ThreadLookupSource, {
              key: `thread:${trigger.id}`,
              sink,
              threadId: trigger.id,
              kind: "trigger",
            })
          : null,
    ),
  ];
}

function PaddockTimelineSources({
  sink,
  entries,
  threads,
}: TimelineProps & { readonly entries: readonly Entry[] }): ReactNode {
  return entries.map((entry) =>
    entry.kind === "item"
      ? createElement(ItemSource, { key: entry.id, sink, itemId: entry.id, threads })
      : entry.kind === "turn"
        ? createElement(TurnSource, { key: entry.id, sink, turnId: entry.id, threads })
        : entry.kind === "marker"
          ? createElement(MarkerSource, { key: entry.id, sink, markerId: entry.id })
          : null,
  );
}

/**
 * The scoped session's main timeline, or one of its child threads by the harness's id: one
 * snapshot of its timeline sink, the sources that feed it and the thread itself. Mount `sources`
 * inside the component that calls this hook, so their layout effects run before the one handing
 * the sink this render's view. A new `sessionId` or thread starts a new sink.
 */
export function usePaddockTimelineSink(input: {
  readonly threadId?: string;
  readonly sessionId?: string;
  readonly resolve: M;
  readonly locale: string;
}): {
  readonly snapshot: PaddockTimelineSnapshot;
  readonly sink: PaddockTimelineSink;
  readonly sources: ReactNode;
  readonly thread: ReturnType<typeof useThread>;
} {
  const { threadId, resolve, locale } = input;
  const { session } = useSession();
  const scope = `${input.sessionId ?? ""}\n${threadId ?? "main"}`;
  const [owned, setOwned] = useState(() => ({ scope, sink: new PaddockTimelineSink() }));
  if (owned.scope !== scope) setOwned({ scope, sink: new PaddockTimelineSink() });
  const { sink } = owned;
  const main = useTimeline();
  const child = useThread(threadId ?? "main");
  const timeline = threadId === undefined ? main : child;
  const known = useThreads();
  const threads = useMemo(() => new Map(known.map((thread) => [thread.id, thread])), [known]);
  const tasks = useTasks({ allThreads: true });
  const view: PaddockTimelineView = {
    session,
    threadId: threadId ?? "main",
    entries: timeline.entries,
    threads,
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
    snapshot,
    sink,
    sources: createElement(PaddockTimelineSources, { sink, entries: timeline.entries, threads }),
    thread: child,
  };
}

/**
 * Publishes a view's timeline snapshots to the thread projection through an owner bound to its
 * sink; null inputs (the thread is not on view yet) publish nothing.
 */
export function usePublishPaddockThreadFacts(
  sink: PaddockTimelineSink,
  inputs: PaddockThreadShellInputs | null,
  owner: () => PaddockThreadFactsOwner,
): void {
  const [bound, setBound] = useState(() => ({ sink, facts: owner() }));
  if (bound.sink !== sink) setBound({ sink, facts: owner() });
  const { facts } = bound;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the sink's current snapshot, after this render's view reached it, to the thread projection T3 views read
  useLayoutEffect(() => {
    if (inputs === null) facts.release();
    else facts.publish(sink.snapshot(), inputs);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the thread has no projection once its view or its sink is gone, and a page it loads ends there
  useLayoutEffect(() => facts.release, [facts]);
}
