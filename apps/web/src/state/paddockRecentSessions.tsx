import { useAtomValue } from "@effect/atom-react";
import { useLive } from "@paddockai/react";
import {
  RECENT_PADDOCK_SESSIONS,
  withRecentThread,
} from "@t3tools/client-runtime/paddock-recent-sessions";
import { useParams } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";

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

/** Sessions held open ahead of a likely click, such as a sidebar row the pointer rests on. */
const warmSessionsAtom = Atom.make<ReadonlyMap<string, number>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-paddock-warm-sessions"),
);

/** Holds the session open, so opening it shows its timeline at once, until the release. */
export function warmPaddockSession(sessionId: string): () => void {
  const change = (delta: number) => {
    const next = new Map(appAtomRegistry.get(warmSessionsAtom));
    const count = (next.get(sessionId) ?? 0) + delta;
    if (count > 0) next.set(sessionId, count);
    else next.delete(sessionId);
    appAtomRegistry.set(warmSessionsAtom, next);
  };
  change(1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    change(-1);
  };
}

export function PaddockRecentSessions() {
  // A child thread's route keeps its session open.
  const threadId = useParams({ strict: false, select: (params) => params.threadId ?? null });
  const [recent, setRecent] = useState<readonly string[]>([]);
  if (threadId !== null) {
    const next = withRecentThread(recent, threadId, recentSessionLimit());
    if (next[0] !== recent[0]) setRecent(next);
  }
  const warm = useAtomValue(warmSessionsAtom);
  return [...new Set([...recent, ...warm.keys()])].map((sessionId) => (
    <OpenSession key={sessionId} sessionId={sessionId} />
  ));
}
