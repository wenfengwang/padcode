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
  paddockQueuedInputs,
  paddockTimelineAttachmentRefs,
  PaddockTimelineSink,
  paddockVisibleTurnItems,
  type PaddockAttachmentRef,
  type PaddockTimelineCache,
} from "@t3tools/client-runtime/paddock-timeline";
import {
  paddockTurnChanges,
  paddockTurnChangesKey,
  type PaddockTurnChanges,
} from "@t3tools/client-runtime/paddock-turn-changes";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import { type OrchestrationV2ProjectedTurnItem, RunId } from "@t3tools/contracts";
import { Directory, File, Paths } from "expo-file-system";
import { useLocale, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { appAtomRegistry } from "./atom-registry";
import { paddockAttachmentUriAtom } from "./paddockAttachmentUris";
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

const ATTACHMENT_DIRECTORY = "paddock-attachments";
const attachmentReads = new Set<string>();

function cacheFileName(ref: PaddockAttachmentRef): string {
  const extension = /\.([A-Za-z0-9]{1,8})$/.exec(ref.name)?.[1];
  return extension === undefined ? ref.id : `${ref.id}.${extension}`;
}

/** Reads an image attachment from Paddock once into the cache directory the feed shows it from. */
export async function readPaddockImageAttachment(
  sessionId: string,
  ref: PaddockAttachmentRef,
): Promise<void> {
  const atom = paddockAttachmentUriAtom(ref.id);
  if (appAtomRegistry.get(atom) !== null || attachmentReads.has(ref.id)) return;
  const directory = new Directory(Paths.cache, ATTACHMENT_DIRECTORY, sessionId);
  const file = new File(directory, cacheFileName(ref));
  if (file.exists) {
    appAtomRegistry.set(atom, file.uri);
    return;
  }
  attachmentReads.add(ref.id);
  const content = await readPaddockClient()
    .session(sessionId)
    .readAttachment(ref.messageId, ref.name)
    .catch(() => null);
  attachmentReads.delete(ref.id);
  if (content === null) return;
  directory.create({ intermediates: true, idempotent: true });
  const partial = new File(directory, `${cacheFileName(ref)}.part`);
  partial.write(content.data);
  partial.move(file);
  appAtomRegistry.set(atom, file.uri);
}

export interface PaddockThreadTimeline {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly queue: ReadonlyArray<InputItem>;
  /** Mount inside the session scope: the SDK hooks that feed the timeline. */
  readonly sources: ReactNode;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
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
            ...(session ? { cwd: agentFolderPath(session.cwd) } : {}),
            resolve,
          },
          cache,
        );
  const images = JSON.stringify(
    paddockTimelineAttachmentRefs(nodes).filter((ref) =>
      ref.mediaType.toLowerCase().startsWith("image/"),
    ),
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
    queue: paddockQueuedInputs(nodes),
    sources: <EntrySources sink={sink} entries={timeline.entries} />,
    loading: timeline.loading,
    hasMore: timeline.hasMore,
    loadingMore: timeline.loadingMore,
    error: timeline.error?.message ?? null,
    loadMore: timeline.loadMore,
  };
}

/**
 * The files each settled turn of the timeline changed, from its file tool calls; `threadId` names
 * the child thread the timeline reads, as for `usePaddockThreadTimeline`.
 */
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
