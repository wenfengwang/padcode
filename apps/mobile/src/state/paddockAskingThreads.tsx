import type { Thread } from "@paddockai/client";
import { useSession, useThread } from "@paddockai/react";
import { paddockChildThreadsAsking } from "@t3tools/client-runtime/paddock-child-threads";
import { PaddockTimelineSink } from "@t3tools/client-runtime/paddock-timeline";
import { type ReactNode, useLayoutEffect, useState, useSyncExternalStore } from "react";

function AskingThreadSource({ sink, threadId }: { sink: PaddockTimelineSink; threadId: string }) {
  const { thread } = useThread(threadId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the asking thread to the sink the "needs input" pill reads
  useLayoutEffect(() => {
    sink.setThread(threadId, thread);
    return () => sink.setThread(threadId, undefined);
  }, [sink, threadId, thread]);
  return null;
}

/**
 * The scoped session's child threads that wait for an answer, read wherever they live (a nested
 * subagent's or a workflow agent's too), with the sources that read them.
 */
export function usePaddockAskingThreads(): {
  readonly threads: ReadonlyMap<string, Thread>;
  readonly sources: ReactNode;
} {
  const [sink] = useState(() => new PaddockTimelineSink());
  const { session } = useSession();
  const { threads } = useSyncExternalStore(sink.subscribe, sink.snapshot);
  return {
    threads,
    sources: paddockChildThreadsAsking(session?.summary.pendingQuestions ?? []).map((threadId) => (
      <AskingThreadSource key={threadId} sink={sink} threadId={threadId} />
    )),
  };
}
