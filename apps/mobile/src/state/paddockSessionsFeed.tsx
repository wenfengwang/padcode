import { useAtomValue } from "@effect/atom-react";
import { useSessions } from "@paddockai/react";
import {
  PADDOCK_MAX_LIST_AGENTS,
  paddockSessionsByAgent,
} from "@t3tools/client-runtime/paddock-sessions";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useMemo, useRef } from "react";
import { AppState } from "react-native";

import { agentEnvironmentsAtom } from "./agents";
import { appAtomRegistry } from "./atom-registry";
import { agentSessionsAtom, paddockQuestionTimes } from "./paddockSessions";

function ProjectSessionsFeed({ agentIds }: { readonly agentIds: ReadonlyArray<EnvironmentId> }) {
  const { sessions, loading, hasMore, loadMore, loadingMore, error, reconnect } = useSessions({
    agents: agentIds,
    order: "activity",
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages the project's list to its end, so the thread lists sort and filter every live thread; a failed page waits for the store's next reload
  useEffect(() => {
    if (!loading && error === null && hasMore && !loadingMore) void loadMore();
  }, [loading, error, hasMore, loadingMore, loadMore]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- back from the background, the project session watch resumes from its cursor at once
  useEffect(() => {
    let previous = AppState.currentState;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && previous === "background") reconnect();
      previous = state;
    });
    return () => subscription.remove();
  }, [reconnect]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the SDK's session list, split by agent, to the atoms the T3 thread lists read; while a new list loads the last one stays
  useEffect(() => {
    if (loading) return;
    const lists = paddockSessionsByAgent(agentIds, sessions);
    for (const agentId of agentIds) {
      appAtomRegistry.set(
        agentSessionsAtom(agentId),
        error !== null && sessions.length === 0 ? null : (lists.get(agentId) ?? []),
      );
    }
    paddockQuestionTimes.read(appAtomRegistry, sessions);
  }, [agentIds, loading, error, sessions]);
  return null;
}

/**
 * Feeds the live sessions of every agent into the per-agent session atoms: one project session
 * list and watch per {@link PADDOCK_MAX_LIST_AGENTS} agents.
 */
export function PaddockSessionsFeed() {
  const agents = useAtomValue(agentEnvironmentsAtom);
  const agentIds = useMemo(
    () =>
      AsyncResult.isSuccess(agents) ? agents.value.map(({ environmentId }) => environmentId) : [],
    [agents],
  );
  const batches = useMemo(() => Arr.chunksOf(agentIds, PADDOCK_MAX_LIST_AGENTS), [agentIds]);
  const published = useRef<ReadonlyArray<EnvironmentId>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the session lists of agents that are gone; the feeds publish the others
  useEffect(() => {
    for (const agentId of published.current) {
      if (!agentIds.includes(agentId)) appAtomRegistry.set(agentSessionsAtom(agentId), null);
    }
    published.current = agentIds;
  }, [agentIds, published]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the session lists end with the signed-in shell
  useEffect(
    () => () => {
      for (const agentId of published.current)
        appAtomRegistry.set(agentSessionsAtom(agentId), null);
    },
    [published],
  );
  return batches.map((batch) => <ProjectSessionsFeed key={batch.join(",")} agentIds={batch} />);
}
