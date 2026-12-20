import { useAtomValue } from "@effect/atom-react";
import { useLive } from "@paddockai/react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import {
  RECENT_PADDOCK_SESSIONS,
  withRecentThread,
} from "@t3tools/client-runtime/paddock-recent-sessions";
import { useParams } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentSessionTargetAtom } from "./paddockSessions";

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

function CheckedSession({ target }: { readonly target: ScopedThreadRef }) {
  const status = useAtomValue(agentSessionTargetAtom(target.environmentId, target.threadId));
  return status === "available" ? <OpenSession sessionId={target.threadId} /> : null;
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
export function warmPaddockSession(ref: ScopedThreadRef): () => void {
  const sessionId = scopedThreadKey(ref);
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
  const { environmentId, threadId } = useParams({ strict: false });
  const [recent, setRecent] = useState<readonly string[]>([]);
  if (threadId && environmentId) {
    const key = scopedThreadKey({
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(threadId),
    });
    const next = withRecentThread(recent, key, recentSessionLimit());
    if (next[0] !== recent[0]) setRecent(next);
  }
  const warm = useAtomValue(warmSessionsAtom);
  return [...new Set([...recent, ...warm.keys()])].map((key) => {
    const target = parseScopedThreadKey(key);
    return target === null ? null : <CheckedSession key={key} target={target} />;
  });
}
