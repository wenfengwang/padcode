import type { Thread } from "@paddockai/client";
import { paddockMainChildThreads } from "@t3tools/client-runtime/paddock-child-threads";
import { useSyncExternalStore } from "react";

import { usePaddockThreadTimeline } from "./paddockThread";

const NO_THREADS: ReadonlyMap<string, Thread> = new Map();
const noSubscribe = () => () => {};

/** The child threads the open session's main timeline spawned, in the order they started. */
export function usePaddockChildThreads(): ReadonlyArray<Thread> {
  const timeline = usePaddockThreadTimeline();
  const threads = useSyncExternalStore(
    timeline?.sink.subscribe ?? noSubscribe,
    () => timeline?.sink.threads() ?? NO_THREADS,
  );
  return paddockMainChildThreads(threads.values());
}
