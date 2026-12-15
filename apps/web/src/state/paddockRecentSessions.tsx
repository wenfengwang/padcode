import { useLive } from "@paddockai/react";
import {
  RECENT_PADDOCK_SESSIONS,
  withRecentThread,
} from "@t3tools/client-runtime/paddock-recent-sessions";
import { useParams } from "@tanstack/react-router";
import { useState } from "react";

const HEAP_PRESSURE = 0.7;

interface HeapMemory {
  readonly usedJSHeapSize: number;
  readonly jsHeapSizeLimit: number;
}

function recentSessionLimit(): number {
  const memory = (performance as Performance & { readonly memory?: HeapMemory }).memory;
  return memory !== undefined && memory.usedJSHeapSize > memory.jsHeapSizeLimit * HEAP_PRESSURE
    ? 1
    : RECENT_PADDOCK_SESSIONS;
}

function OpenSession({ sessionId }: { readonly sessionId: string }) {
  useLive(sessionId);
  return null;
}

export function PaddockRecentSessions() {
  // A child thread's route keeps its session open.
  const threadId = useParams({ strict: false, select: (params) => params.threadId ?? null });
  const [recent, setRecent] = useState<readonly string[]>([]);
  if (threadId !== null) {
    const next = withRecentThread(recent, threadId, recentSessionLimit());
    if (next[0] !== recent[0]) setRecent(next);
  }
  return recent.map((sessionId) => <OpenSession key={sessionId} sessionId={sessionId} />);
}
