import type { Thread } from "@paddockai/client";
import { usePaddock, useThreadList } from "@paddockai/react";
import {
  parsePaddockChildThreadId,
  type PaddockThreadStop,
} from "@t3tools/client-runtime/paddock-child-threads";
import { stopPaddockSession } from "@t3tools/client-runtime/paddock-sessions";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useState } from "react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { usePaddockThreadTimeline } from "./paddockThread";

const NO_THREADS: ReadonlyMap<string, Thread> = new Map();
const NO_STOPS: ReadonlySet<string> = new Set();

/** The open session's timeline and thread-list pages, including nested workflow members. */
export function usePaddockChildThreads(): ReadonlyArray<Thread> {
  const threads = usePaddockThreadTimeline()?.threads ?? NO_THREADS;
  const listed = useThreadList().items;
  const merged = new Map(threads);
  for (const thread of listed) if (!merged.has(thread.id)) merged.set(thread.id, thread);
  return [...merged.values()];
}

export function usePaddockChildTasks(ref: ScopedThreadRef) {
  const timeline = usePaddockThreadTimeline();
  const child = parsePaddockChildThreadId(ref.threadId);
  if (
    child === null ||
    timeline?.session?.agentId !== ref.environmentId ||
    timeline.session.id !== child.sessionId ||
    timeline.threadId !== child.threadId
  )
    return null;
  return timeline.tasks.filter((task) => task.threadId === child.threadId);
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
