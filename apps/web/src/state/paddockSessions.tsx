import { useAtomValue } from "@effect/atom-react";
import type { Session } from "@paddockai/client";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import { createAgentSessionLists } from "@t3tools/client-runtime/agents/session-lists";
import {
  createPaddockQuestionTimes,
  paddockArchivedShellSnapshot,
  paddockOrphanedWorktree,
  paddockShellSnapshot,
} from "@t3tools/client-runtime/paddock-sessions";
import type {
  EnvironmentId,
  OrchestrationV2ArchivedShellSnapshot,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentEntryAtom, agentListAtom } from "./agents";
import { pullRequestStatusesAtom } from "./github";
import { readPaddockClient } from "./paddockClient";

export const paddockQuestionTimes = createPaddockQuestionTimes(readPaddockClient);

export const {
  agentSessionListsAtom,
  agentSessionListAtom,
  agentSessionsAtom,
  agentSessionsReadAtom,
  allAgentSessionsReadAtom,
  readAgentIdsAtom,
  agentSessionListsAnsweredAtom,
  failedAgentSessionListsAtom,
  reconnectAgentSessionLists,
} = createAgentSessionLists({
  client: readPaddockClient,
  directory: { agentListAtom, agentEntryAtom },
  onSessions: paddockQuestionTimes.read,
  label: "web-agent-sessions",
});

const NO_AGENT_SESSIONS = Atom.make<ReadonlyArray<Session> | null>(null).pipe(
  Atom.withLabel("web-no-agent-sessions"),
);

/** A deleted thread's worktree: the one only it ran in, or one whose other users could not be read. */
export type DeletedThreadWorktree =
  | { readonly orphaned: string | null }
  | { readonly unchecked: string; readonly error: unknown };

/**
 * The worktree only `threadId` runs in among all of the agent's sessions, reading the pages its
 * list has not read yet when the thread runs in a worktree none of the loaded ones shares.
 */
export async function deletedThreadWorktree(
  environmentId: EnvironmentId,
  threadId: string,
): Promise<DeletedThreadWorktree> {
  const loaded = appAtomRegistry.get(agentSessionsAtom(environmentId)) ?? [];
  const candidate = paddockOrphanedWorktree(loaded, threadId);
  if (candidate === null || appAtomRegistry.get(agentSessionsReadAtom(environmentId))) {
    return { orphaned: candidate };
  }
  try {
    const sessions: Array<Session> = [];
    const pages = readPaddockClient().agent(environmentId).sessions.list({ limit: 200 });
    for await (const session of pages) sessions.push(session);
    return { orphaned: paddockOrphanedWorktree(sessions, threadId) };
  } catch (error) {
    return { unchecked: candidate, error };
  }
}

/** The thread's folder as an absolute sandbox path; null for a thread not listed. */
export function useSessionCwd(threadRef: ScopedThreadRef | null): string | null {
  const sessions = useAtomValue(
    threadRef === null ? NO_AGENT_SESSIONS : agentSessionsAtom(threadRef.environmentId),
  );
  const session = sessions?.find((candidate) => candidate.id === threadRef?.threadId);
  return session === undefined ? null : agentFolderPath(session.cwd);
}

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
const sessionLiveModelsAtom = Atom.make<ReadonlyMap<string, string>>(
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
          get(pullRequestStatusesAtom),
        );
  }).pipe(Atom.withLabel(`web-agent-shell-snapshot:${environmentId}`)),
);

/** The first agent whose session list failed with no sessions read, as its error message. */
export const agentSessionsFailedAtom = Atom.make((get): string | null => {
  for (const failure of get(failedAgentSessionListsAtom)) {
    const sessions = get(agentSessionsAtom(failure.environmentId));
    if (sessions === null || sessions.length === 0) return failure.error;
  }
  return null;
}).pipe(Atom.withLabel("web-agent-sessions-failed"));

export const agentArchivedShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, string> => {
    const { sessions, read } = get(agentSessionListAtom(environmentId));
    if (read.state === "failed" && (sessions === null || sessions.length === 0)) {
      return AsyncResult.fail(read.error);
    }
    if (sessions === null) return AsyncResult.initial(true);
    return AsyncResult.success(paddockArchivedShellSnapshot(sessions, m), {
      waiting: read.state !== "read",
    });
  }).pipe(Atom.withLabel(`web-agent-archived-shell-snapshot:${environmentId}`)),
);
