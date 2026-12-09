import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";

import type { SessionSearchResult } from "../padcodeApi";

export const THREAD_SEARCH_LIMIT = 50;

/**
 * One match per session of `environmentIds` from its best message hit, in the API's order. Sessions
 * that match only by title are left to the callers' own title ranking.
 */
export function threadSearchMatches(
  result: SessionSearchResult,
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentThreadSearchMatch> {
  const environments = new Set<string>(environmentIds);
  return result.sessions.flatMap((session) => {
    if (!environments.has(session.agentId)) return [];
    const hit = session.hits.find((candidate) => candidate.kind !== "title");
    if (hit === undefined || hit.kind === "title" || hit.messageId === null) return [];
    return [
      {
        environmentId: EnvironmentId.make(session.agentId),
        threadId: ThreadId.make(session.sessionId),
        source: hit.kind,
        snippet: hit.snippet,
        messageCreatedAt: hit.at,
        quality: hit.quality,
        hits: session.hitCount,
        messageId: MessageId.make(hit.messageId),
      },
    ];
  });
}
