import type { InputItem } from "@paddockai/client";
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
  paddockAttachmentRefs,
  PaddockTimelineSink,
  paddockVisibleTurnItems,
  type PaddockAttachmentRef,
  type PaddockTimelineCache,
} from "@t3tools/client-runtime/paddock-timeline";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { Directory, File, Paths } from "expo-file-system";
import { type ReactNode, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { appAtomRegistry } from "./atom-registry";
import { readPaddockClient } from "./paddockClient";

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

/** A Paddock message attachment's local copy (a cache file URI) by the feed's attachment id. */
export const paddockAttachmentUriAtom = Atom.family((attachmentId: string) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-paddock-attachment:${attachmentId}`),
  ),
);

const ATTACHMENT_DIRECTORY = "paddock-attachments";
const attachmentReads = new Set<string>();

/** Reads an image attachment from Paddock once into the cache directory the feed shows it from. */
export async function readPaddockImageAttachment(
  sessionId: string,
  ref: PaddockAttachmentRef,
): Promise<void> {
  const atom = paddockAttachmentUriAtom(ref.id);
  if (appAtomRegistry.get(atom) !== null || attachmentReads.has(ref.id)) return;
  const directory = new Directory(Paths.cache, ATTACHMENT_DIRECTORY, sessionId);
  const file = new File(directory, `${ref.id}-${ref.name}`);
  if (file.exists) {
    appAtomRegistry.set(atom, file.uri);
    return;
  }
  attachmentReads.add(ref.id);
  try {
    const content = await readPaddockClient()
      .session(sessionId)
      .readAttachment(ref.messageId, ref.name);
    directory.create({ intermediates: true, idempotent: true });
    file.write(content.data);
    appAtomRegistry.set(atom, file.uri);
  } catch {
    // The feed keeps its placeholder; the next visit reads it again.
  } finally {
    attachmentReads.delete(ref.id);
  }
}

export interface PaddockThreadTimeline {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  /** Mount inside the session scope: the SDK hooks that feed the timeline. */
  readonly sources: ReactNode;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly loadMore: () => Promise<void>;
}

/** The scoped session's main timeline as T3 turn items, its history paging, and its images. */
export function usePaddockThreadTimeline(): PaddockThreadTimeline {
  const [sink] = useState(() => new PaddockTimelineSink());
  const [cache] = useState<PaddockTimelineCache>(() => new WeakMap());
  const { session } = useSession();
  const timeline = useTimeline();
  const tasks = useTasks({ allThreads: true });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the timeline's entry order to the sink the feed reads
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
  const images = JSON.stringify(
    nodes
      .flatMap((node) =>
        (node.kind === "turn" ? node.entries : [node]).flatMap((entry) =>
          entry.item.kind === "input" ? paddockAttachmentRefs(entry.item as InputItem) : [],
        ),
      )
      .filter((ref) => ref.mediaType.toLowerCase().startsWith("image/")),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads each new image attachment from Paddock once into the cache the feed shows it from
  useEffect(() => {
    if (sessionId === null) return;
    for (const ref of JSON.parse(images) as PaddockAttachmentRef[]) {
      void readPaddockImageAttachment(sessionId, ref);
    }
  }, [sessionId, images]);
  return {
    visibleTurnItems,
    sources: <EntrySources sink={sink} entries={timeline.entries} />,
    loading: timeline.loading,
    hasMore: timeline.hasMore,
    loadingMore: timeline.loadingMore,
    error: timeline.error?.message ?? null,
    loadMore: timeline.loadMore,
  };
}
