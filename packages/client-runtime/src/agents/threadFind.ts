import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { searchableMessageSegments, searchablePlanSegments } from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";

export type AgentThreadFindInput = Pick<
  OrchestrationV2SearchThreadInput,
  "query" | "start" | "offset" | "skills" | "theme"
> & {
  /** The folder the timeline resolves file links against, as its rows render them. */
  readonly cwd?: string | undefined;
};

interface FindDocument {
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly count: number;
}

const segmentsByItem = new WeakMap<
  OrchestrationV2TurnItem,
  { readonly key: string; readonly segments: readonly string[] }
>();

function searchableSegments(
  item: OrchestrationV2TurnItem,
  input: AgentThreadFindInput,
): readonly string[] | null {
  if (
    item.type !== "user_message" &&
    item.type !== "assistant_message" &&
    item.type !== "proposed_plan"
  ) {
    return null;
  }
  const key = JSON.stringify([input.cwd ?? null, input.skills ?? [], input.theme ?? null]);
  const cached = segmentsByItem.get(item);
  if (cached?.key === key) return cached.segments;
  const segments =
    item.type === "proposed_plan"
      ? searchablePlanSegments(item.markdown, input.cwd, input.theme)
      : (searchableMessageSegments(
          {
            role: item.type === "user_message" ? "user" : "assistant",
            text: item.text,
            streaming: item.type === "assistant_message" && item.streaming,
            context: item.type === "user_message" ? item.context : undefined,
          },
          input.cwd,
          input.skills ?? [],
          input.theme,
        ) ?? []);
  segmentsByItem.set(item, { key, segments });
  return segments;
}

/**
 * Find in an agent thread over the rows its view has read, with the T3 server's semantics:
 * messages and plans as the timeline renders their text, entries in timeline order, the active
 * match the first at or after `start` (the first one when none is), moved by `offset` and wrapping.
 * `complete` is false while older history is still to be read.
 */
export function findInAgentThread(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  input: AgentThreadFindInput & { readonly complete: boolean },
): OrchestrationV2SearchThreadResult {
  const query = input.query.trim();
  const documents: FindDocument[] = [];
  for (const { item } of items) {
    const segments = searchableSegments(item, input);
    if (segments === null) continue;
    documents.push({
      entryId:
        item.type === "user_message" || item.type === "assistant_message"
          ? item.messageId
          : item.id,
      runId: item.runId,
      count: segments.reduce((sum, text) => sum + countThreadSearchOccurrences(text, query), 0),
    });
  }
  const totalMatches = documents.reduce((sum, document) => sum + document.count, 0);
  let requestedIndex = 0;
  if (input.start !== undefined) {
    const startIndex = documents.findIndex((document) => document.entryId === input.start?.entryId);
    if (startIndex >= 0) {
      requestedIndex =
        documents.slice(0, startIndex).reduce((sum, document) => sum + document.count, 0) +
        Math.min(input.start.occurrence, documents[startIndex]!.count);
      if (requestedIndex >= totalMatches) requestedIndex = 0;
    }
  }
  const activeIndex =
    totalMatches === 0
      ? 0
      : (((requestedIndex + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches;
  let startIndex = 0;
  const navigation = documents.flatMap(({ entryId, runId, count }) => {
    const entry = { entryId, runId, count, startIndex };
    startIndex += count;
    return count > 0 ? [entry] : [];
  });
  const active = navigation.find(
    (entry) => activeIndex >= entry.startIndex && activeIndex < entry.startIndex + entry.count,
  );
  return {
    complete: input.complete,
    snapshotSequence: 0,
    totalMatches,
    activeIndex,
    navigation,
    match:
      active === undefined
        ? null
        : {
            entryId: active.entryId,
            runId: active.runId,
            occurrence: activeIndex - active.startIndex,
          },
  };
}
