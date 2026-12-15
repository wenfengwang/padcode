import type { Thread } from "@paddockai/client";
import { ThreadId } from "@t3tools/contracts";

/**
 * One of a Paddock session's child threads (a subagent, a workflow or one of its agents), which
 * lives inside the session as the harness's thread id.
 */
export interface PaddockChildThreadRef {
  readonly sessionId: string;
  /** The harness's thread id within the session. */
  readonly threadId: string;
}

/** Paddock session ids never hold it, so the first one ends the session id. */
const SEPARATOR = "~";

/**
 * The thread id T3's routes, panel tabs and thread refs carry for one of a session's child
 * threads: the session id and the harness's thread id.
 */
export function paddockChildThreadId(ref: PaddockChildThreadRef): ThreadId {
  return ThreadId.make(`${ref.sessionId}${SEPARATOR}${ref.threadId}`);
}

/** The child thread `threadId` names, or null for a session's own (main) thread. */
export function parsePaddockChildThreadId(threadId: string): PaddockChildThreadRef | null {
  const at = threadId.indexOf(SEPARATOR);
  if (at <= 0 || at === threadId.length - 1) return null;
  return { sessionId: threadId.slice(0, at), threadId: threadId.slice(at + 1) };
}

/** The session a thread id's view reads: its own, or the one its child thread lives in. */
export function paddockSessionIdOf(threadId: string): ThreadId {
  return ThreadId.make(parsePaddockChildThreadId(threadId)?.sessionId ?? threadId);
}

/** The thread `thread` reports to: the session's main thread, or another of its child threads. */
export function paddockParentThreadId(
  sessionId: string,
  thread: Pick<Thread, "parentThreadId">,
): ThreadId {
  return thread.parentThreadId === null || thread.parentThreadId === "main"
    ? ThreadId.make(sessionId)
    : paddockChildThreadId({ sessionId, threadId: thread.parentThreadId });
}
