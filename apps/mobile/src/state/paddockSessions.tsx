import { useAtomValue } from "@effect/atom-react";
import type { Session } from "@paddockai/client";
import { useSessions } from "@paddockai/react";
import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { sessionVisitWatermark } from "@t3tools/client-runtime/padcode-read-state";
import {
  PADDOCK_MAX_LIST_AGENTS,
  paddockArchivedShellSnapshot,
  paddockSessionsByAgent,
  paddockShellSnapshot,
} from "@t3tools/client-runtime/paddock-sessions";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import type { EnvironmentListState } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useMemo, useRef } from "react";
import { AppState } from "react-native";

import { appAtomRegistry } from "./atom-registry";
import { agentEnvironmentsAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { readStateAtom } from "./readState";

export const agentSessionsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ReadonlyArray<Session> | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-agent-sessions:${environmentId}`),
  ),
);

const sessionCwdFamily = Atom.family((key: string) => {
  const [environmentId, sessionId] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make((get): string | null => {
    const session = get(agentSessionsAtom(environmentId))?.find((entry) => entry.id === sessionId);
    return session === undefined ? null : (session.cwd ?? AGENT_WORKSPACE_PATH);
  }).pipe(Atom.withLabel(`mobile-session-cwd:${key}`));
});

export function sessionCwdAtom(environmentId: EnvironmentId, sessionId: string) {
  return sessionCwdFamily(JSON.stringify([environmentId, sessionId]));
}

/** An agent's live sessions as its T3 shell snapshot, with the user's visits as `lastVisitedAt`. */
export const agentShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const sessions = get(agentSessionsAtom(environmentId));
    if (sessions === null) return null;
    const readState = get(readStateAtom);
    return paddockShellSnapshot(
      sessions,
      (sessionId) => sessionVisitWatermark(readState.get(sessionId) ?? null) ?? null,
    );
  }).pipe(Atom.withLabel(`mobile-agent-shell-snapshot:${environmentId}`)),
);

export const agentEnvironmentListAtom = Atom.make((get): EnvironmentListState => {
  const agents = get(agentEnvironmentsAtom);
  if (!AsyncResult.isSuccess(agents)) return { isReady: false, entries: new Map() };
  return {
    isReady: true,
    entries: new Map(agents.value.map((agent) => [agent.environmentId, { enabled: true }])),
  };
}).pipe(Atom.withLabel("mobile-agent-environment-list"));

export const agentEnvironmentIdsAtom = Atom.make(
  (get): ReadonlySet<EnvironmentId> => new Set(get(agentEnvironmentListAtom).entries.keys()),
).pipe(Atom.withLabel("mobile-agent-environment-ids"));

export const agentConnectionPhaseAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): EnvironmentConnectionPhase | undefined =>
    get(agentEnvironmentListAtom).entries.has(environmentId) ? "connected" : undefined,
  ).pipe(Atom.withLabel(`mobile-agent-connection-phase:${environmentId}`)),
);

/** True once the agents and every agent's first session page have loaded. */
export const agentSessionsLoadedAtom = Atom.make((get) => {
  const list = get(agentEnvironmentListAtom);
  if (!list.isReady) return false;
  let loaded = true;
  for (const environmentId of list.entries.keys()) {
    if (get(agentSessionsAtom(environmentId)) === null) loaded = false;
  }
  return loaded;
}).pipe(Atom.withLabel("mobile-agent-sessions-loaded"));

/** An agent's archived sessions (metadata `archived` = "true") as an archived shell snapshot. */
export const agentArchivedShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    Effect.tryPromise({
      try: async () => {
        const sessions: Session[] = [];
        const list = readPaddockClient().sessions.list({
          agents: [environmentId],
          order: "activity",
          metadata: { archived: "true" },
        });
        for await (const session of list) sessions.push(session);
        return paddockArchivedShellSnapshot(sessions);
      },
      catch: toPaddockSessionError,
    }),
  ).pipe(Atom.withLabel(`mobile-agent-archived-shell-snapshot:${environmentId}`)),
);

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
