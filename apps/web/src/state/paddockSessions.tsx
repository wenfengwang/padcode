import { useAtomValue } from "@effect/atom-react";
import type { Session } from "@paddockai/client";
import { useSessions } from "@paddockai/react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  paddockArchivedShellSnapshot,
  paddockShellSnapshot,
} from "@t3tools/client-runtime/paddock-sessions";
import type { EnvironmentListState } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentEnvironmentsAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";

export const agentSessionsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ReadonlyArray<Session> | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-agent-sessions:${environmentId}`),
  ),
);

export const agentShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const sessions = get(agentSessionsAtom(environmentId));
    return sessions === null ? null : paddockShellSnapshot(sessions);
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
  Atom.make((get): EnvironmentConnectionPhase | undefined =>
    get(agentEnvironmentListAtom).entries.has(environmentId) ? "connected" : undefined,
  ).pipe(Atom.withLabel(`web-agent-connection-phase:${environmentId}`)),
);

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
  ).pipe(Atom.withLabel(`web-agent-archived-shell-snapshot:${environmentId}`)),
);

function ProjectSessionsFeed({ agentIds }: { readonly agentIds: ReadonlyArray<EnvironmentId> }) {
  const { sessions, loading, hasMore, loadMore, loadingMore, error } = useSessions({
    agents: agentIds,
    order: "activity",
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages the project's list to its end, so the thread lists sort and filter every live thread; a failed page waits for the store's next reload
  useEffect(() => {
    if (!loading && error === null && hasMore && !loadingMore) void loadMore();
  }, [loading, error, hasMore, loadingMore, loadMore]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the SDK's live session list, split by agent, to the atoms the T3 thread lists read
  useEffect(() => {
    const byAgent = new Map<string, Array<Session>>(agentIds.map((agentId) => [agentId, []]));
    for (const session of sessions) byAgent.get(session.agentId)?.push(session);
    for (const agentId of agentIds) {
      const list = byAgent.get(agentId) ?? [];
      appAtomRegistry.set(agentSessionsAtom(agentId), loading ? null : list);
    }
    return () => {
      for (const agentId of agentIds) appAtomRegistry.set(agentSessionsAtom(agentId), null);
    };
  }, [agentIds, loading, sessions]);
  return null;
}

/** Feeds the live sessions of every agent, one project session list and watch, into the per-agent session atoms. */
export function PaddockSessionsFeed() {
  const agents = useAtomValue(agentEnvironmentsAtom);
  const agentIds = AsyncResult.isSuccess(agents)
    ? agents.value.map(({ environmentId }) => environmentId)
    : [];
  if (agentIds.length === 0) return null;
  return <ProjectSessionsFeed agentIds={agentIds} />;
}
