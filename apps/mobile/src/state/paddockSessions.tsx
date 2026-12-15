import type { Session } from "@paddockai/client";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import {
  type AgentSessionListFailure,
  createAgentSessionLists,
} from "@t3tools/client-runtime/agents/session-lists";
import { sessionVisitWatermark } from "@t3tools/client-runtime/padcode-read-state";
import {
  createPaddockQuestionTimes,
  paddockArchivedShellSnapshot,
  paddockShellSnapshot,
} from "@t3tools/client-runtime/paddock-sessions";
import type { EnvironmentId, OrchestrationV2ArchivedShellSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { agentEntryAtom, agentListAtom } from "./agents";
import { pullRequestStatusesAtom } from "./github";
import { readPaddockClient } from "./paddockClient";
import { readStateAtom } from "./readState";

export const paddockQuestionTimes = createPaddockQuestionTimes(readPaddockClient);

export const {
  agentSessionListsAtom,
  agentSessionListAtom,
  agentSessionsAtom,
  agentSessionsReadAtom,
  agentSessionListsAnsweredAtom,
  failedAgentSessionListsAtom,
  reconnectAgentSessionLists,
} = createAgentSessionLists({
  client: readPaddockClient,
  directory: { agentListAtom, agentEntryAtom },
  onSessions: paddockQuestionTimes.read,
  label: "mobile-agent-sessions",
});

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

export const agentSessionsListedAtom = Atom.make((get) => {
  const list = get(agentListAtom);
  if (!list.isReady) return false;
  if (list.entries.size === 0) return true;
  for (const environmentId of list.entries.keys()) {
    if (get(agentSessionsAtom(environmentId)) !== null) return true;
  }
  return false;
}).pipe(Atom.withLabel("mobile-agent-sessions-listed"));

export function agentSessionListFailureText(failure: AgentSessionListFailure): string {
  return `${failure.agentName}: ${failure.error}`;
}

/** An agent's archived sessions (metadata `archived` set), read from its live session list. */
export const agentArchivedShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, string> => {
    const { sessions, read } = get(agentSessionListAtom(environmentId));
    if (sessions !== null) {
      return AsyncResult.success(paddockArchivedShellSnapshot(sessions), {
        waiting: read.state !== "read",
      });
    }
    return read.state === "failed" ? AsyncResult.fail(read.error) : AsyncResult.initial(true);
  }).pipe(Atom.withLabel(`mobile-agent-archived-shell-snapshot:${environmentId}`)),
);
