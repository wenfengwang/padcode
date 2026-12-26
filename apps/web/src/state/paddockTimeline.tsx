import { useSession } from "@paddockai/react";
import {
  type PaddockQueuedInput,
  paddockQueuedInputs,
  paddockThreadTaskList,
  paddockTimelineRun,
  type PaddockTimelineSink,
  paddockUsageLimitRun,
  type PaddockTimelineRun,
  type PaddockTimelineSnapshot,
} from "@t3tools/client-runtime/paddock-timeline";
import { usePaddockTimelineSink } from "@t3tools/client-runtime/paddock-timeline-sources";
import { useLocale, useMessages } from "gt-react";
import { createContext, use, useSyncExternalStore } from "react";

const PaddockItemTextContext = createContext<PaddockTimelineSink | null>(null);

export const PaddockItemTextProvider = PaddockItemTextContext;

const noSubscribe = () => () => {};

export function usePaddockItemText(itemId: string | undefined): string | null {
  const sink = use(PaddockItemTextContext);
  return useSyncExternalStore(sink?.subscribe ?? noSubscribe, () =>
    sink === null || itemId === undefined ? null : sink.itemText(itemId),
  );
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
  readonly taskList: ReturnType<typeof paddockThreadTaskList>;
  readonly usageLimitRun: ReturnType<typeof paddockUsageLimitRun>;
  readonly sources: React.ReactNode;
  readonly sink: PaddockTimelineSink;
  readonly run: PaddockTimelineRun;
  readonly queue: ReadonlyArray<PaddockQueuedInput>;
} {
  const resolve = useMessages();
  const locale = useLocale();
  const { session } = useSession();
  const { snapshot, sink, sources, thread } = usePaddockTimelineSink({
    ...(threadId === undefined ? {} : { threadId }),
    sessionId: sessionId ?? session?.id ?? "",
    resolve,
    locale,
  });
  const latest = snapshot.nodes.findLast((node) => node.kind === "turn");
  return {
    ...snapshot,
    snapshot,
    taskList: paddockThreadTaskList(thread.thread),
    usageLimitRun: paddockUsageLimitRun(snapshot.nodes, snapshot.visibleTurnItems),
    sources,
    sink,
    run: paddockTimelineRun(snapshot.openTurnId, latest?.kind === "turn" ? latest.turn : undefined),
    queue: paddockQueuedInputs(snapshot),
  };
}
