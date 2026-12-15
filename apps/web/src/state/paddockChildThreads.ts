import type { Thread } from "@paddockai/client";
import { usePaddock } from "@paddockai/react";
import {
  paddockMainChildThreads,
  type PaddockThreadStop,
} from "@t3tools/client-runtime/paddock-child-threads";
import { stopPaddockSession } from "@t3tools/client-runtime/paddock-sessions";
import { msg } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { usePaddockThreadTimeline } from "./paddockThread";

const NO_THREADS: ReadonlyMap<string, Thread> = new Map();
const NO_STOPS: ReadonlySet<string> = new Set();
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

/**
 * Stops child threads through their session. A stop stays in flight until its run ends, so a
 * second press sends no second stop; a stop that was not taken says so.
 */
export function usePaddockThreadStops() {
  const client = usePaddock();
  const [inFlight, setInFlight] = useState(NO_STOPS);
  return {
    stopping: (stop: PaddockThreadStop) => inFlight.has(stop.run),
    stop: (stop: PaddockThreadStop) => {
      if (inFlight.has(stop.run)) return;
      setInFlight((current) => new Set(current).add(stop.run));
      stopPaddockSession(client, stop.ref.sessionId, { threadId: stop.ref.threadId }).catch(() => {
        setInFlight((current) => {
          const next = new Set(current);
          next.delete(stop.run);
          return next;
        });
        toastManager.add({
          type: "error",
          title: stop.workflow
            ? m(msg("Could not stop workflow"))
            : m(msg("Could not stop subagent")),
        });
      });
    },
  };
}
