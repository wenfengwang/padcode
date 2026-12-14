import type { Thread } from "@paddockai/client";
import { createContext, use, useSyncExternalStore } from "react";

import { usePaddockThreadTimeline } from "./paddockThread";

const NO_THREADS: ReadonlyMap<string, Thread> = new Map();
const noSubscribe = () => () => {};

/** Opens one of the open session's child threads in the child thread sheet. */
export const PaddockChildThreadOpenContext = createContext<((threadId: string) => void) | null>(
  null,
);

export function useOpenPaddockChildThread(): ((threadId: string) => void) | null {
  return use(PaddockChildThreadOpenContext);
}

/** The child threads the open session's main timeline spawned, in the order they started. */
export function usePaddockChildThreads(): ReadonlyArray<Thread> {
  const timeline = usePaddockThreadTimeline();
  const threads = useSyncExternalStore(
    timeline?.sink.subscribe ?? noSubscribe,
    () => timeline?.sink.threads() ?? NO_THREADS,
  );
  return [...threads.values()]
    .filter(
      (thread) =>
        thread.kind !== "main" &&
        (thread.parentThreadId === null || thread.parentThreadId === "main"),
    )
    .toSorted((left, right) =>
      left.position < right.position ? -1 : left.position > right.position ? 1 : 0,
    );
}
