import type { InputItem } from "@paddockai/client";
import {
  type Entry,
  useItem,
  useMarker,
  usePaddock,
  useSession,
  useTasks,
  useThread,
  useTimeline,
  useTurn,
} from "@paddockai/react";
import type { TurnHead } from "@paddockai/client";
import {
  paddockQueuedInputs,
  paddockSubagentFacts,
  paddockTimelineAttachmentRefs,
  PaddockTimelineSink,
  paddockUsageLimitRun,
  paddockVisibleTurnItems,
  stampTime,
  type PaddockAttachmentRef,
  type PaddockSubagentFacts,
  type PaddockTimelineCache,
} from "@t3tools/client-runtime/paddock-timeline";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import {
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2RunStatus,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useLocale, useMessages } from "gt-react";
import {
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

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

const NO_URLS: ReadonlyMap<string, string> = new Map();

/** The timeline's thread at work: its open turn, and its latest turn as the timeline's run. */
interface PaddockTimelineRun {
  readonly isWorking: boolean;
  readonly runningRunId: RunId | null;
  readonly activeTurnStartedAt: string | null;
  readonly latestRun: {
    readonly runId: RunId;
    readonly status: OrchestrationV2RunStatus;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  } | null;
}

const TURN_RUN_STATUS: Record<TurnHead["state"], OrchestrationV2RunStatus> = {
  running: "running",
  completed: "completed",
  stopped: "interrupted",
  failed: "failed",
  interrupted: "interrupted",
  killed: "interrupted",
  unknown: "interrupted",
};

function paddockTimelineRun(
  openTurnId: string | null,
  latest: TurnHead | undefined,
): PaddockTimelineRun {
  const startedAt = latest ? DateTime.formatIso(stampTime(latest.startedAt)) : null;
  const open = openTurnId !== null && latest?.id === openTurnId;
  return {
    isWorking: openTurnId !== null,
    runningRunId: openTurnId === null ? null : RunId.make(openTurnId),
    activeTurnStartedAt: open ? startedAt : null,
    latestRun:
      latest === undefined
        ? null
        : {
            runId: RunId.make(latest.id),
            status: open ? "running" : TURN_RUN_STATUS[latest.state],
            startedAt,
            completedAt: latest.endedAt ? DateTime.formatIso(stampTime(latest.endedAt)) : null,
          },
  };
}
const NO_SUBAGENTS: ReadonlyMap<string, PaddockSubagentFacts> = new Map();

function useAttachmentUrls(refs: ReadonlyArray<PaddockAttachmentRef>): ReadonlyMap<string, string> {
  const client = usePaddock();
  const { session } = useSession();
  const sessionId = session?.id ?? null;
  const [loaded, setLoaded] = useState<{
    readonly sessionId: string | null;
    readonly urls: ReadonlyMap<string, string>;
  }>({ sessionId: null, urls: NO_URLS });
  const created = useRef(new Set<string>());
  const urls = loaded.sessionId === sessionId ? loaded.urls : NO_URLS;
  const images = JSON.stringify(
    refs.filter((ref) => {
      const type = ref.mediaType.toLowerCase();
      return type.startsWith("image/") && !type.startsWith("image/svg+xml");
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads each new image attachment from Paddock once into an object URL for the message previews
  useEffect(() => {
    const missing = (JSON.parse(images) as PaddockAttachmentRef[]).filter(
      (ref) => !urls.has(ref.id),
    );
    if (sessionId === null || missing.length === 0) return;
    const handle = client.session(sessionId);
    let cancelled = false;
    void Promise.allSettled(
      missing.map(async (ref) => {
        const content = await handle.readAttachment(ref.messageId, ref.name);
        const blob = new Blob([new Uint8Array(content.data)], { type: ref.mediaType });
        return [ref.id, URL.createObjectURL(blob)] as const;
      }),
    ).then((results) => {
      const read = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      if (cancelled) {
        read.forEach(([, url]) => URL.revokeObjectURL(url));
        return;
      }
      read.forEach(([, url]) => created.current.add(url));
      if (read.length > 0) setLoaded({ sessionId, urls: new Map([...urls, ...read]) });
    });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, images, urls]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes the session's object URLs when the timeline leaves it
  useEffect(() => {
    const owned = created.current;
    return () => {
      owned.forEach((url) => URL.revokeObjectURL(url));
      owned.clear();
    };
  }, []);
  return urls;
}

/**
 * The scoped session's main timeline, or one of its child threads, with history paging and image
 * attachment URLs, as T3 rows read them.
 */
export function usePaddockVisibleTurnItems(threadId?: string): {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly subagents: ReadonlyMap<string, PaddockSubagentFacts>;
  readonly usageLimitRun: ReturnType<typeof paddockUsageLimitRun>;
  readonly attachmentUrlById: ReadonlyMap<string, string>;
  readonly sources: React.ReactNode;
  readonly sink: PaddockTimelineSink;
  readonly run: PaddockTimelineRun;
  readonly queue: ReadonlyArray<InputItem>;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly loadMore: () => Promise<void>;
} {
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
  const latestTurnId = timeline.entries.findLast((entry) => entry.kind === "turn")?.id;
  const latestTurn = useTurn(latestTurnId ?? "").turn;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the timeline's entry order to the sink the flat renderers read
  useLayoutEffect(() => sink.setOrder(timeline.entries), [sink, timeline.entries]);
  const nodes = useSyncExternalStore(sink.subscribe, sink.nodes);
  const threads = useSyncExternalStore(sink.subscribe, sink.threads);
  const sessionId = session?.id ?? null;
  const input =
    sessionId === null
      ? null
      : {
          sessionId,
          nodes,
          threads,
          tasks: new Map(tasks.map((task) => [task.id, task])),
          ...(session ? { cwd: agentFolderPath(session.cwd) } : {}),
          resolve,
        };
  const visibleTurnItems = input === null ? [] : paddockVisibleTurnItems(input, cache);
  const attachmentUrlById = useAttachmentUrls(paddockTimelineAttachmentRefs(nodes));
  return {
    visibleTurnItems,
    subagents: input === null ? NO_SUBAGENTS : paddockSubagentFacts(input),
    usageLimitRun: paddockUsageLimitRun(nodes, visibleTurnItems),
    attachmentUrlById,
    sources: <EntrySources sink={sink} entries={timeline.entries} />,
    sink,
    run: paddockTimelineRun(child.thread?.openTurnId ?? null, latestTurn),
    queue: paddockQueuedInputs(nodes),
    loading: timeline.loading,
    hasMore: timeline.hasMore,
    loadingMore: timeline.loadingMore,
    error: timeline.error?.message ?? null,
    loadMore: timeline.loadMore,
  };
}
