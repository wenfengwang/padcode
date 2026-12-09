import type { InputItem, Item, Marker, Thread } from "@paddockai/client";
import {
  type Entry,
  type TurnHeader,
  useItem,
  useMarker,
  usePaddock,
  useSession,
  useTasks,
  useThread,
  useTimeline,
  useTurn,
} from "@paddockai/react";
import {
  paddockAttachmentRefs,
  paddockVisibleTurnItems,
  type PaddockAttachmentRef,
  type PaddockTimelineCache,
  type PaddockTimelineEntry,
  type PaddockTimelineNode,
} from "@t3tools/client-runtime/paddock-timeline";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import {
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

export class TimelineSink {
  #listeners = new Set<() => void>();
  #order: readonly Entry[] = [];
  #turns = new Map<string, { turn: TurnHeader | undefined; entries: readonly Entry[] }>();
  #items = new Map<string, Item>();
  #markers = new Map<string, Marker>();
  #threads = new Map<string, Thread>();
  #nodes: ReadonlyArray<PaddockTimelineNode> | null = null;
  #threadMap: ReadonlyMap<string, Thread> | null = null;
  #scheduled = false;

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly nodes = (): ReadonlyArray<PaddockTimelineNode> => {
    this.#nodes ??= this.#build();
    return this.#nodes;
  };

  itemText(id: string): string | null {
    const item = this.#items.get(id);
    return item?.kind === "text" || item?.kind === "reasoning" ? item.text : null;
  }

  readonly threads = (): ReadonlyMap<string, Thread> => {
    this.#threadMap ??= new Map(this.#threads);
    return this.#threadMap;
  };

  setOrder(order: readonly Entry[]) {
    this.#order = order;
    this.#changed();
  }

  setTurn(id: string, turn: TurnHeader | undefined, entries: readonly Entry[]) {
    this.#turns.set(id, { turn, entries });
    this.#changed();
  }

  setItem(id: string, item: Item | undefined) {
    if (item === undefined) this.#items.delete(id);
    else this.#items.set(id, item);
    this.#changed();
  }

  setMarker(id: string, marker: Marker | undefined) {
    if (marker === undefined) this.#markers.delete(id);
    else this.#markers.set(id, marker);
    this.#changed();
  }

  setThread(id: string, thread: Thread | undefined) {
    if (thread === undefined) this.#threads.delete(id);
    else this.#threads.set(id, thread);
    this.#threadMap = null;
    this.#changed();
  }

  dropTurn(id: string) {
    this.#turns.delete(id);
    this.#changed();
  }

  #entry(entry: Entry): PaddockTimelineEntry | null {
    if (entry.kind === "item") {
      const item = this.#items.get(entry.id);
      return item === undefined ? null : { kind: "item", item };
    }
    if (entry.kind === "marker") {
      const marker = this.#markers.get(entry.id);
      return marker === undefined ? null : { kind: "marker", marker };
    }
    return null;
  }

  #build(): ReadonlyArray<PaddockTimelineNode> {
    const nodes: PaddockTimelineNode[] = [];
    for (const entry of this.#order) {
      if (entry.kind !== "turn") {
        const node = this.#entry(entry);
        if (node !== null) nodes.push(node);
        continue;
      }
      const turn = this.#turns.get(entry.id);
      if (turn?.turn === undefined) continue;
      nodes.push({
        kind: "turn",
        turn: turn.turn,
        entries: turn.entries.flatMap((child) => {
          const node = this.#entry(child);
          return node === null ? [] : [node];
        }),
      });
    }
    return nodes;
  }

  #changed() {
    this.#nodes = null;
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      for (const listener of this.#listeners) listener();
    });
  }
}

const PaddockItemTextContext = createContext<TimelineSink | null>(null);

export const PaddockItemTextProvider = PaddockItemTextContext;

const noSubscribe = () => () => {};

export function usePaddockItemText(itemId: string | undefined): string | null {
  const sink = use(PaddockItemTextContext);
  return useSyncExternalStore(sink?.subscribe ?? noSubscribe, () =>
    sink === null || itemId === undefined ? null : sink.itemText(itemId),
  );
}

function ThreadSource({ sink, threadId }: { sink: TimelineSink; threadId: string }) {
  const { thread } = useThread(threadId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this thread to the timeline sink the flat renderers read
  useLayoutEffect(() => {
    sink.setThread(threadId, thread);
    return () => sink.setThread(threadId, undefined);
  }, [sink, threadId, thread]);
  return null;
}

function ItemSource({ sink, itemId }: { sink: TimelineSink; itemId: string }) {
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

function MarkerSource({ sink, markerId }: { sink: TimelineSink; markerId: string }) {
  const marker = useMarker(markerId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this marker to the timeline sink the flat renderers read
  useLayoutEffect(() => {
    sink.setMarker(markerId, marker);
    return () => sink.setMarker(markerId, undefined);
  }, [sink, markerId, marker]);
  return null;
}

function EntrySources({ sink, entries }: { sink: TimelineSink; entries: readonly Entry[] }) {
  return entries.map((entry) =>
    entry.kind === "item" ? (
      <ItemSource key={entry.id} sink={sink} itemId={entry.id} />
    ) : entry.kind === "marker" ? (
      <MarkerSource key={entry.id} sink={sink} markerId={entry.id} />
    ) : entry.kind === "turn" ? (
      <TurnSource key={entry.id} sink={sink} turnId={entry.id} />
    ) : null,
  );
}

function TurnSource({ sink, turnId }: { sink: TimelineSink; turnId: string }) {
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
    refs.filter((ref) => ref.mediaType.toLowerCase().startsWith("image/")),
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

/** The scoped session's main timeline, history paging, and image attachment URLs, as T3 rows read them. */
export function usePaddockVisibleTurnItems(): {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly attachmentUrlById: ReadonlyMap<string, string>;
  readonly sources: React.ReactNode;
  readonly sink: TimelineSink;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly loadMore: () => Promise<void>;
} {
  const [sink] = useState(() => new TimelineSink());
  const [cache] = useState<PaddockTimelineCache>(() => new WeakMap());
  const { session } = useSession();
  const timeline = useTimeline();
  const tasks = useTasks({ allThreads: true });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the timeline's entry order to the sink the flat renderers read
  useLayoutEffect(() => sink.setOrder(timeline.entries), [sink, timeline.entries]);
  const nodes = useSyncExternalStore(sink.subscribe, sink.nodes);
  const threads = useSyncExternalStore(sink.subscribe, sink.threads);
  const sessionId = session?.id ?? null;
  const visibleTurnItems =
    sessionId === null
      ? []
      : paddockVisibleTurnItems(
          {
            sessionId,
            nodes,
            threads,
            tasks: new Map(tasks.map((task) => [task.id, task])),
          },
          cache,
        );
  const attachmentRefs = nodes.flatMap((node) =>
    (node.kind === "turn" ? node.entries : [node]).flatMap((entry) =>
      entry.kind === "item" && entry.item.kind === "input"
        ? paddockAttachmentRefs(entry.item as InputItem)
        : [],
    ),
  );
  const attachmentUrlById = useAttachmentUrls(attachmentRefs);
  return {
    visibleTurnItems,
    attachmentUrlById,
    sources: <EntrySources sink={sink} entries={timeline.entries} />,
    sink,
    loading: timeline.loading,
    hasMore: timeline.hasMore,
    loadingMore: timeline.loadingMore,
    error: timeline.error?.message ?? null,
    loadMore: timeline.loadMore,
  };
}
