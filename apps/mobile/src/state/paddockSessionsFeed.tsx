import { useAtomValue } from "@effect/atom-react";
import { useSessions } from "@paddockai/react";
import {
  paddockSessionsReadInFull,
  sessionsRetryDelayMs,
} from "@t3tools/client-runtime/paddock-sessions";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useMemo, useRef } from "react";
import { AppState } from "react-native";

import { agentDirectoryAtom } from "./agents";
import { appAtomRegistry } from "./atom-registry";
import {
  agentSessionsAtom,
  agentSessionsErrorAtom,
  agentSessionsPagedAtom,
  paddockQuestionTimes,
} from "./paddockSessions";

const HEALTHY_MS = 30_000;

function AgentSessionsFeed({ agentId }: { readonly agentId: EnvironmentId }) {
  const { sessions, loading, hasMore, loadMore, loadingMore, error, reconnect } =
    useSessions(agentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages the agent's list to its end, so the thread lists sort and filter every live thread; a failed page is read again by the retry below; the next read waits a task, as the SDK hands back the read still settling instead of starting one
  useEffect(() => {
    if (loading || error !== null || !hasMore || loadingMore) return;
    const next = setTimeout(() => void loadMore(), 0);
    return () => clearTimeout(next);
  }, [loading, error, hasMore, loadingMore, loadMore]);
  const failures = useRef(0);
  const readingPage = useRef(false);
  const pageReads = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers whether the last failure was a page read, which the follow keeps open, or the follow itself, which stopped
  useEffect(() => {
    if (loadingMore) {
      readingPage.current = true;
      pageReads.current += 1;
    } else if (error === null) readingPage.current = false;
  }, [loadingMore, error]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads a failed session page or list again after a backoff, so one failure does not leave the agent's threads out until the app is reopened; the backoff resets once the list has stayed healthy
  useEffect(() => {
    if (error === null) {
      if (loading || loadingMore) return;
      const healthy = setTimeout(() => {
        failures.current = 0;
      }, HEALTHY_MS);
      return () => clearTimeout(healthy);
    }
    const timer = setTimeout(() => {
      failures.current += 1;
      const page = readingPage.current;
      readingPage.current = false;
      if (!page) return reconnect();
      const reads = pageReads.current;
      void loadMore().finally(() => {
        if (pageReads.current === reads) reconnect();
      });
    }, sessionsRetryDelayMs(failures.current));
    return () => clearTimeout(timer);
  }, [error, loading, loadingMore, reconnect, loadMore]);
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
    appAtomRegistry.set(
      agentSessionsPagedAtom(agentId),
      paddockSessionsReadInFull({ hasMore, error }),
    );
    if (error !== null) appAtomRegistry.set(agentSessionsErrorAtom(agentId), error.message);
    else if (!loadingMore) appAtomRegistry.set(agentSessionsErrorAtom(agentId), null);
    paddockQuestionTimes.read(appAtomRegistry, sessions);
  }, [agentId, loading, loadingMore, hasMore, error, sessions]);
  return null;
}

function clearAgentSessions(agentId: EnvironmentId): void {
  appAtomRegistry.set(agentSessionsAtom(agentId), null);
  appAtomRegistry.set(agentSessionsErrorAtom(agentId), null);
  appAtomRegistry.set(agentSessionsPagedAtom(agentId), false);
}

/**
 * Feeds the live sessions of every agent into the per-agent session atoms: one session list and
 * watch per agent (Paddock's client has no cross-agent list); the thread lists merge the agents.
 */
export function PaddockSessionsFeed() {
  const agents = useAtomValue(agentDirectoryAtom);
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
