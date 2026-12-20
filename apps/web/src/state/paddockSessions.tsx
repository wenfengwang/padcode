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
import { agentEntryAtom, agentListAtom, agentScopeAtom, agentUnavailableAtom } from "./agents";
import { pullRequestStatusesAtom } from "./github";
import { readPaddockClient } from "./paddockClient";
import { readStateAtom } from "./readState";
import { sandboxActivity } from "./sandboxActivity";

export const paddockQuestionTimes = createPaddockQuestionTimes(readPaddockClient);

export const {
  agentSessionListsAtom,
  agentSessionListAtom,
  agentSessionTargetAtom,
  agentSessionsAtom,
  agentSessionsReadAtom,
  agentSessionsResultAtom,
  allAgentSessionsReadAtom,
  readAgentIdsAtom,
  agentSessionListsAnsweredAtom,
  failedAgentSessionListsAtom,
  retryFailedAgentSessionLists,
} = createAgentSessionLists({
  client: readPaddockClient,
  directory: { agentListAtom, agentEntryAtom, agentScopeAtom, agentUnavailableAtom },
  onSessions: paddockQuestionTimes.read,
  sandbox: sandboxActivity,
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
  if (candidate === null || appAtomRegistry.get(agentSessionsReadAtom(environmentId)) === "read") {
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
const sessionLiveModelsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.writable<ReadonlyMap<string, string>, ReadonlyMap<string, string>>(
    (get) => {
      get(agentScopeAtom(environmentId));
      return new Map();
    },
    (ctx, next) => ctx.setSelf(next),
  ).pipe(Atom.keepAlive, Atom.withLabel(`web-session-live-models:${environmentId}`)),
);

export function recordSessionLiveModel(
  environmentId: EnvironmentId,
  sessionId: string,
  model: string,
): void {
  if (!appAtomRegistry.get(agentScopeAtom(environmentId))?.sessions.has(sessionId)) return;
  const atom = sessionLiveModelsAtom(environmentId);
  const known = appAtomRegistry.get(atom);
  if (known.get(sessionId) === model) return;
  appAtomRegistry.set(atom, new Map(known).set(sessionId, model));
}

export const agentShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const sessions = get(agentSessionsAtom(environmentId));
    return sessions === null
      ? null
      : paddockShellSnapshot(
          sessions,
          get(readStateAtom),
          get(paddockQuestionTimes.times),
          m,
          get(sessionLiveModelsAtom(environmentId)),
          get(pullRequestStatusesAtom),
        );
  }).pipe(Atom.withLabel(`web-agent-shell-snapshot:${environmentId}`)),
);

export const agentArchivedShellSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, string> =>
    AsyncResult.map(get(agentSessionsResultAtom(environmentId)), (sessions) =>
      paddockArchivedShellSnapshot(sessions, m, get(readStateAtom)),
    ),
  ).pipe(Atom.withLabel(`web-agent-archived-shell-snapshot:${environmentId}`)),
);
