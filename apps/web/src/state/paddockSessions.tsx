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
        const list = readPaddockClient()
          .agent(environmentId)
          .sessions.list({ order: "activity", metadata: { archived: "true" } });
        for await (const session of list) sessions.push(session);
        return paddockArchivedShellSnapshot(sessions);
      },
      catch: toPaddockSessionError,
    }),
  ).pipe(Atom.withLabel(`web-agent-archived-shell-snapshot:${environmentId}`)),
);

function AgentSessionsFeed({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const { sessions, loading, hasMore, loadMore, loadingMore, error } = useSessions(environmentId, {
    order: "activity",
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages the agent's list to its end, so the sidebar sorts and filters every live thread; a failed page waits for the store's next reload
  useEffect(() => {
    if (!loading && error === null && hasMore && !loadingMore) void loadMore();
  }, [loading, error, hasMore, loadingMore, loadMore]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the SDK's live session list to the atoms the T3 thread lists read
  useEffect(() => {
    const atom = agentSessionsAtom(environmentId);
    appAtomRegistry.set(atom, loading ? null : sessions);
    return () => appAtomRegistry.set(atom, null);
  }, [environmentId, loading, sessions]);
  return null;
}

/** Feeds every agent's live session list into the thread shell atoms; one list per agent until paddock#516. */
export function PaddockSessionsFeed() {
  const agents = useAtomValue(agentEnvironmentsAtom);
  if (!AsyncResult.isSuccess(agents)) return null;
  return agents.value.map(({ environmentId }) => (
    <AgentSessionsFeed key={environmentId} environmentId={environmentId} />
  ));
}
