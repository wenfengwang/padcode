import type { Session } from "@paddockai/client";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { sessionVisitWatermark } from "@t3tools/client-runtime/padcode-read-state";
import {
  createPaddockQuestionTimes,
  paddockArchivedShellSnapshot,
  paddockShellSnapshot,
} from "@t3tools/client-runtime/paddock-sessions";
import type { EnvironmentListState } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId, OrchestrationV2ArchivedShellSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { agentEnvironmentsAtom } from "./agents";
import { pullRequestStatusesAtom } from "./github";
import { readPaddockClient } from "./paddockClient";
import { readStateAtom } from "./readState";

export const agentSessionsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ReadonlyArray<Session> | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-agent-sessions:${environmentId}`),
  ),
);

/** Whether the agent's session list has been read to its last page. */
export const agentSessionsPagedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-agent-sessions-paged:${environmentId}`),
  ),
);

export const agentSessionsErrorAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<string | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-agent-sessions-error:${environmentId}`),
  ),
);

function listedSession(get: Atom.AtomContext, key: string): Session | null {
  const [environmentId, sessionId] = JSON.parse(key) as [EnvironmentId, string];
  return get(agentSessionsAtom(environmentId))?.find((entry) => entry.id === sessionId) ?? null;
}

const sessionHarnessFamily = Atom.family((key: string) =>
  Atom.make((get): Session["harness"] | null => listedSession(get, key)?.harness ?? null).pipe(
    Atom.withLabel(`mobile-session-harness:${key}`),
  ),
);

export function sessionHarnessAtom(environmentId: EnvironmentId, sessionId: string) {
  return sessionHarnessFamily(JSON.stringify([environmentId, sessionId]));
}

const sessionModelFamily = Atom.family((key: string) =>
  Atom.make((get): string | null => listedSession(get, key)?.config.model ?? null).pipe(
    Atom.withLabel(`mobile-session-model:${key}`),
  ),
);

export function sessionModelAtom(environmentId: EnvironmentId, sessionId: string) {
  return sessionModelFamily(JSON.stringify([environmentId, sessionId]));
}

export const agentHarnessesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string =>
    [...new Set((get(agentSessionsAtom(environmentId)) ?? []).map(({ harness }) => harness))]
      .sort()
      .join(","),
  ).pipe(Atom.withLabel(`mobile-agent-harnesses:${environmentId}`)),
);

const sessionCwdFamily = Atom.family((key: string) =>
  Atom.make((get): string | null => {
    const session = listedSession(get, key);
    return session === null ? null : agentFolderPath(session.cwd);
  }).pipe(Atom.withLabel(`mobile-session-cwd:${key}`)),
);

export function sessionCwdAtom(environmentId: EnvironmentId, sessionId: string) {
  return sessionCwdFamily(JSON.stringify([environmentId, sessionId]));
}

export const paddockQuestionTimes = createPaddockQuestionTimes(readPaddockClient);

/** An agent's live sessions as its T3 shell snapshot, with the user's visits as `lastVisitedAt`. */
export const agentShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const sessions = get(agentSessionsAtom(environmentId));
    if (sessions === null) return null;
    const readState = get(readStateAtom);
    return paddockShellSnapshot(
      sessions,
      (sessionId) => sessionVisitWatermark(readState.get(sessionId) ?? null) ?? null,
      get(paddockQuestionTimes.times),
      undefined,
      undefined,
      get(pullRequestStatusesAtom),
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

/** True once the agents are listed and every agent's first session page has loaded or failed. */
export const agentSessionsLoadedAtom = Atom.make((get) => {
  const list = get(agentEnvironmentListAtom);
  if (!list.isReady) return false;
  let loaded = true;
  for (const environmentId of list.entries.keys()) {
    if (
      get(agentSessionsAtom(environmentId)) === null &&
      get(agentSessionsErrorAtom(environmentId)) === null
    )
      loaded = false;
  }
  return loaded;
}).pipe(Atom.withLabel("mobile-agent-sessions-loaded"));

export const agentSessionsListedAtom = Atom.make((get) => {
  const list = get(agentEnvironmentListAtom);
  if (!list.isReady) return false;
  if (list.entries.size === 0) return true;
  for (const environmentId of list.entries.keys()) {
    if (get(agentSessionsAtom(environmentId)) !== null) return true;
  }
  return false;
}).pipe(Atom.withLabel("mobile-agent-sessions-listed"));

export const agentSessionsFirstErrorAtom = Atom.make((get): string | null => {
  for (const environmentId of get(agentEnvironmentListAtom).entries.keys()) {
    const error = get(agentSessionsErrorAtom(environmentId));
    if (error !== null) return error;
  }
  return null;
}).pipe(Atom.withLabel("mobile-agent-sessions-first-error"));

/** An agent's archived sessions (metadata `archived` set), read from its live session list. */
export const agentArchivedShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, string> => {
    const sessions = get(agentSessionsAtom(environmentId));
    if (sessions !== null) {
      return AsyncResult.success(paddockArchivedShellSnapshot(sessions), {
        waiting: !get(agentSessionsPagedAtom(environmentId)),
      });
    }
    const error = get(agentSessionsErrorAtom(environmentId));
    return error === null ? AsyncResult.initial(true) : AsyncResult.fail(error);
  }).pipe(Atom.withLabel(`mobile-agent-archived-shell-snapshot:${environmentId}`)),
);
