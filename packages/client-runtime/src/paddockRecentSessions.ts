import { paddockSessionIdOf } from "./paddockChildThreadRef.ts";

export const RECENT_PADDOCK_SESSIONS = 5;

export function withRecentThread(
  recent: ReadonlyArray<string>,
  threadId: string,
  limit: number = RECENT_PADDOCK_SESSIONS,
): ReadonlyArray<string> {
  const sessionId = paddockSessionIdOf(threadId);
  return [sessionId, ...recent.filter((id) => id !== sessionId)].slice(0, limit);
}
