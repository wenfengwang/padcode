import { useAtomValue } from "@effect/atom-react";
import type { Session } from "@paddockai/client";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import { useSessions } from "@paddockai/react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  createPaddockQuestionTimes,
  paddockArchivedShellSnapshot,
  paddockShellSnapshot,
} from "@t3tools/client-runtime/paddock-sessions";
import type { EnvironmentListState } from "@t3tools/client-runtime/state/connections";
import { sandboxConnectionPhase } from "@t3tools/client-runtime/state/paddock-sandbox";
import type {
  EnvironmentId,
  OrchestrationV2ArchivedShellSnapshot,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useRef } from "react";

import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentEnvironmentsAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { sandboxActivity } from "./sandboxActivity";

export const agentSessionsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ReadonlyArray<Session> | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-agent-sessions:${environmentId}`),
  ),
);

/** Whether the agent's session list has been read to its last page. */
export const agentSessionsPagedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-agent-sessions-paged:${environmentId}`),
  ),
);

export const agentSessionsErrorAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-agent-sessions-error:${environmentId}`),
  ),
);

const NO_AGENT_SESSIONS = Atom.make<ReadonlyArray<Session> | null>(null).pipe(
  Atom.withLabel("web-no-agent-sessions"),
);

/** The thread's folder as an absolute sandbox path; null for a thread not listed. */
export function useSessionCwd(threadRef: ScopedThreadRef | null): string | null {
  const sessions = useAtomValue(
    threadRef === null ? NO_AGENT_SESSIONS : agentSessionsAtom(threadRef.environmentId),
  );
  const session = sessions?.find((candidate) => candidate.id === threadRef?.threadId);
  return session === undefined ? null : agentFolderPath(session.cwd);
}

export const paddockQuestionTimes = createPaddockQuestionTimes(readPaddockClient);

const sessionQueuedFamily = Atom.family((key: string) => {
  const [environmentId, sessionId] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make(
    (get): number =>
      get(agentSessionsAtom(environmentId))?.find((session) => session.id === sessionId)?.summary
        .queued ?? 0,
  ).pipe(Atom.withLabel(`web-session-queued:${key}`));
});

/** How many inputs Paddock holds queued for a listed session, not yet taken by a turn. */
export function sessionQueuedAtom(environmentId: EnvironmentId, sessionId: string) {
  return sessionQueuedFamily(JSON.stringify([environmentId, sessionId]));
}

/** The model each opened session's harness last reported, by session id. */
export const sessionLiveModelsAtom = Atom.make<ReadonlyMap<string, string>>(
  new Map<string, string>(),
).pipe(Atom.keepAlive, Atom.withLabel("web-session-live-models"));

export function recordSessionLiveModel(sessionId: string, model: string): void {
  const known = appAtomRegistry.get(sessionLiveModelsAtom);
  if (known.get(sessionId) === model) return;
  appAtomRegistry.set(sessionLiveModelsAtom, new Map(known).set(sessionId, model));
}

export const agentShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const sessions = get(agentSessionsAtom(environmentId));
    return sessions === null
      ? null
      : paddockShellSnapshot(
          sessions,
          undefined,
          get(paddockQuestionTimes.times),
          m,
          get(sessionLiveModelsAtom),
        );
  }).pipe(Atom.withLabel(`web-agent-shell-snapshot:${environmentId}`)),
);

export const agentEnvironmentListAtom = Atom.make((get): EnvironmentListState => {
  const agents = get(agentEnvironmentsAtom);
  if (!AsyncResult.isSuccess(agents)) return { isReady: false, entries: new Map() };
  return {
    isReady: true,
    entries: new Map(agents.value.map((agent) => [agent.environmentId, { enabled: true }])),
  };
}).pipe(Atom.withLabel("web-agent-environment-list"));

export const agentEnvironmentIdsAtom = Atom.make(
  (get): ReadonlySet<EnvironmentId> => new Set(get(agentEnvironmentListAtom).entries.keys()),
).pipe(Atom.withLabel("web-agent-environment-ids"));

export const agentConnectionPhaseAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): EnvironmentConnectionPhase | undefined => {
    if (!get(agentEnvironmentListAtom).entries.has(environmentId)) return undefined;
    get.addFinalizer(sandboxActivity.subscribe(() => get.refreshSelf()));
    return sandboxConnectionPhase(sandboxActivity, environmentId);
  }).pipe(Atom.withLabel(`web-agent-connection-phase:${environmentId}`)),
);

export const agentArchivedShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, string> => {
    const sessions = get(agentSessionsAtom(environmentId));
    const error = get(agentSessionsErrorAtom(environmentId));
    if (error !== null && (sessions === null || sessions.length === 0)) {
      return AsyncResult.fail(error);
    }
    if (sessions === null) return AsyncResult.initial(true);
    return AsyncResult.success(paddockArchivedShellSnapshot(sessions, m), {
      waiting: !get(agentSessionsPagedAtom(environmentId)),
    });
  }).pipe(Atom.withLabel(`web-agent-archived-shell-snapshot:${environmentId}`)),
);

function AgentSessionsFeed({ agentId }: { readonly agentId: EnvironmentId }) {
  const { sessions, loading, hasMore, loadMore, loadingMore, error } = useSessions(agentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages the agent's list to its end, so the thread lists sort and filter every live thread; a failed page waits for the store's next reload
  useEffect(() => {
    if (!loading && error === null && hasMore && !loadingMore) void loadMore();
  }, [loading, error, hasMore, loadingMore, loadMore]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the SDK's session list of the agent to the atom the T3 thread lists read; while a new list loads the last one stays
  useEffect(() => {
    if (loading) return;
    appAtomRegistry.set(agentSessionsAtom(agentId), sessions);
    appAtomRegistry.set(agentSessionsPagedAtom(agentId), !hasMore);
    appAtomRegistry.set(agentSessionsErrorAtom(agentId), error?.message ?? null);
    paddockQuestionTimes.read(appAtomRegistry, sessions);
  }, [agentId, loading, hasMore, error, sessions]);
  return null;
}

function clearAgentSessions(agentId: EnvironmentId): void {
  appAtomRegistry.set(agentSessionsAtom(agentId), null);
  appAtomRegistry.set(agentSessionsPagedAtom(agentId), false);
  appAtomRegistry.set(agentSessionsErrorAtom(agentId), null);
}

/**
 * Feeds the live sessions of every agent into the per-agent session atoms: one session list and
 * watch per agent (Paddock's client has no cross-agent list); the thread lists merge the agents.
 */
export function PaddockSessionsFeed() {
  const agents = useAtomValue(agentEnvironmentsAtom);
  const agentIds = AsyncResult.isSuccess(agents)
    ? agents.value.map(({ environmentId }) => environmentId)
    : [];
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
