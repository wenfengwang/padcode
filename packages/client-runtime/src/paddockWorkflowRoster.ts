import type { Thread } from "@paddockai/client";
import { useThreadList } from "@paddockai/react";
import { msg, type M } from "gt-i18n";
import { useEffect } from "react";

export interface PaddockWorkflowRoster {
  /** Only a complete roster holds every member, so only then do its counts have a total. */
  readonly state: "complete" | "loading" | "failed";
  readonly retry: () => void;
}

/**
 * Pages the session's child threads to the end while a workflow shows: a resumed workflow's
 * members can sit before it. A failed page waits for `retry`. `shown` is a view's own copy of the
 * threads, which has to hold them all as well.
 */
export function usePaddockWorkflowRoster(
  shown?: ReadonlyMap<string, Thread>,
): PaddockWorkflowRoster {
  const { items, loading, loadingMore, hasMore, error, loadMore } = useThreadList();
  // Named by the oldest thread loaded: the store may tell only of a page's end, not of its start.
  const after =
    hasMore && !loading && !loadingMore && error === null ? (items.at(-1)?.id ?? "") : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the SDK's store for the next page only while this is mounted
  useEffect(() => {
    if (after !== null) void loadMore();
  }, [after, loadMore]);
  const held = shown === undefined || items.every((thread) => shown.has(thread.id));
  return {
    state: error !== null ? "failed" : loading || hasMore || !held ? "loading" : "complete",
    retry: () => void loadMore(),
  };
}

/** What an incomplete roster says in place of the workflow's progress. */
export function paddockWorkflowRosterNote(
  state: "loading" | "failed",
  count: number,
  resolve: M,
): string {
  return resolve(
    state === "loading"
      ? msg`Loading agents, ${{ count }} so far`
      : msg`Could not load all agents, ${{ count }} so far`,
  );
}
