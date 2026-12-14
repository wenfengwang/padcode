import { useLive } from "@paddockai/react";
import { useParams } from "@tanstack/react-router";
import { useState } from "react";

const RECENT_SESSIONS = 5;
const HEAP_PRESSURE = 0.7;

interface HeapMemory {
  readonly usedJSHeapSize: number;
  readonly jsHeapSizeLimit: number;
}

function recentSessionLimit(): number {
  const memory = (performance as Performance & { readonly memory?: HeapMemory }).memory;
  return memory !== undefined && memory.usedJSHeapSize > memory.jsHeapSizeLimit * HEAP_PRESSURE
    ? 1
    : RECENT_SESSIONS;
}

function OpenSession({ sessionId }: { readonly sessionId: string }) {
  useLive(sessionId);
  return null;
}

export function PaddockRecentSessions() {
  const threadId = useParams({ strict: false, select: (params) => params.threadId ?? null });
  const [recent, setRecent] = useState<readonly string[]>([]);
  if (threadId !== null && recent[0] !== threadId) {
    setRecent([threadId, ...recent.filter((id) => id !== threadId)].slice(0, recentSessionLimit()));
  }
  return recent.map((sessionId) => <OpenSession key={sessionId} sessionId={sessionId} />);
}
