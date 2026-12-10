import { useAtomValue } from "@effect/atom-react";
import type { Session } from "@paddockai/client";
import { useSessions } from "@paddockai/react";
import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { sessionVisitWatermark } from "@t3tools/client-runtime/padcode-read-state";
import {
  paddockArchivedShellSnapshot,
  paddockShellSnapshot,
} from "@t3tools/client-runtime/paddock-sessions";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import type { EnvironmentListState } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useMemo } from "react";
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- back in the foreground, the project session watch resumes from its cursor at once
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") reconnect();
    });
    return () => subscription.remove();
  }, [reconnect]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the SDK's live session list, split by agent, to the atoms the T3 thread lists read
  useEffect(() => {
    const byAgent = new Map<string, Array<Session>>(agentIds.map((agentId) => [agentId, []]));
    for (const session of sessions) byAgent.get(session.agentId)?.push(session);
    for (const agentId of agentIds) {
      const list = byAgent.get(agentId) ?? [];
      appAtomRegistry.set(
        agentSessionsAtom(agentId),
        loading || (error !== null && sessions.length === 0) ? null : list,
      );
    }
    return () => {
      for (const agentId of agentIds) appAtomRegistry.set(agentSessionsAtom(agentId), null);
    };
  }, [agentIds, loading, error, sessions]);
  return null;
}

/** Feeds the live sessions of every agent, one project session list and watch, into the per-agent session atoms. */
export function PaddockSessionsFeed() {
  const agents = useAtomValue(agentEnvironmentsAtom);
  const agentIds = useMemo(
    () =>
      AsyncResult.isSuccess(agents) ? agents.value.map(({ environmentId }) => environmentId) : [],
    [agents],
  );
  if (agentIds.length === 0) return null;
  return <ProjectSessionsFeed agentIds={agentIds} />;
}
