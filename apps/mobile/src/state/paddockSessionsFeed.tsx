import { useAtomValue } from "@effect/atom-react";
import { useSessions } from "@paddockai/react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useMemo, useRef } from "react";
import { AppState } from "react-native";

import { agentEnvironmentsAtom } from "./agents";
import { appAtomRegistry } from "./atom-registry";
import { agentSessionsAtom, agentSessionsErrorAtom, paddockQuestionTimes } from "./paddockSessions";

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;

/** The wait before the next read of a failing session list: doubles per failure up to a minute. */
export function sessionsRetryDelayMs(failures: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** failures);
}

function AgentSessionsFeed({ agentId }: { readonly agentId: EnvironmentId }) {
  const { sessions, loading, hasMore, loadMore, loadingMore, error, reconnect } = useSessions(
    agentId,
    { order: "activity" },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages the agent's list to its end, so the thread lists sort and filter every live thread; a failed page is read again by the retry below
  useEffect(() => {
    if (!loading && error === null && hasMore && !loadingMore) void loadMore();
  }, [loading, error, hasMore, loadingMore, loadMore]);
  const failures = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads a failed session list or page again after a backoff, so one failure does not leave the agent's threads out until the app is reopened
  useEffect(() => {
    if (error === null) {
      if (!loading && !loadingMore) failures.current = 0;
      return;
    }
    const timer = setTimeout(() => {
      failures.current += 1;
      reconnect();
      if (hasMore) void loadMore();
    }, sessionsRetryDelayMs(failures.current));
    return () => clearTimeout(timer);
  }, [error, loading, loadingMore, hasMore, reconnect, loadMore]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- back from the background, the agent's session watch resumes from its cursor at once
  useEffect(() => {
    let previous = AppState.currentState;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && previous === "background") reconnect();
      previous = state;
    });
    return () => subscription.remove();
  }, [reconnect]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the SDK's session list of the agent and its failure to the atoms the T3 thread lists and the workspace status read; while a new list loads the last one stays
  useEffect(() => {
    if (loading) return;
    appAtomRegistry.set(
      agentSessionsAtom(agentId),
      error !== null && sessions.length === 0 ? null : sessions,
    );
    appAtomRegistry.set(agentSessionsErrorAtom(agentId), error?.message ?? null);
    paddockQuestionTimes.read(appAtomRegistry, sessions);
  }, [agentId, loading, error, sessions]);
  return null;
}

function clearAgentSessions(agentId: EnvironmentId): void {
  appAtomRegistry.set(agentSessionsAtom(agentId), null);
  appAtomRegistry.set(agentSessionsErrorAtom(agentId), null);
}

/**
 * Feeds the live sessions of every agent into the per-agent session atoms: one session list and
 * watch per agent (Paddock's client has no cross-agent list); the thread lists merge the agents.
 */
export function PaddockSessionsFeed() {
  const agents = useAtomValue(agentEnvironmentsAtom);
  const agentIds = useMemo(
    () =>
      AsyncResult.isSuccess(agents) ? agents.value.map(({ environmentId }) => environmentId) : [],
    [agents],
  );
  const published = useRef<ReadonlyArray<EnvironmentId>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the session lists of agents that are gone; the feeds publish the others
  useEffect(() => {
    for (const agentId of published.current) {
      if (!agentIds.includes(agentId)) clearAgentSessions(agentId);
    }
    published.current = agentIds;
  }, [agentIds, published]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the session lists end with the signed-in shell
  useEffect(
    () => () => {
      for (const agentId of published.current) clearAgentSessions(agentId);
    },
    [published],
  );
  return agentIds.map((agentId) => <AgentSessionsFeed key={agentId} agentId={agentId} />);
}
