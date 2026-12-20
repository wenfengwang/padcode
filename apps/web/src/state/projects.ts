import { groupBy } from "effect/Array";
import {
  type AgentProjectOwner,
  agentAddedFolders,
  createAgentProjectAtoms,
  createAgentProjectCommands,
  decodeAgentWorkspaces,
  sameAgentProjectOwners,
} from "@t3tools/client-runtime/paddock-projects";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";

import { useComposerDraftStore } from "../composerDraftStore";
import { connectionAtomRuntime } from "../connection/runtime";
import { parseScopedProjectKey } from "@t3tools/client-runtime/environment";
import type { AgentSessionListFailure } from "@t3tools/client-runtime/agents/session-lists";
import { AsyncResult, Atom } from "effect/reactivity";
import { updateAgentProjects } from "../padcodeApi";
import { agentAccessAtom, agentDirectoryAtom, refreshAgentDirectory } from "./agents";
import {
  agentSessionsAtom,
  agentSessionsReadAtom,
  failedAgentSessionListsAtom,
} from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";
import { readPaddockClient } from "./paddockClient";
import { updateUserWorkspaces, userWorkspaceRecordsAtom } from "./userSettings";
import { agentGitExec } from "./vcs";

export const userWorkspacesAtom = Atom.make((get) =>
  decodeAgentWorkspaces(get(userWorkspaceRecordsAtom)),
).pipe(Atom.withLabel("web-user-workspaces"));

// A draft's folder participates in the same Git and settings projection as a session,
// without adding it to the server's saved folders. Keep it through promotion.
const draftFoldersAtom = Atom.make((get) => {
  const read = () =>
    groupBy(
      Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey).filter((draft) =>
        draft.projectId.startsWith("/"),
      ),
      (draft) => draft.environmentId,
    );
  get.addFinalizer(
    useComposerDraftStore.subscribe((next, previous) => {
      if (next.draftThreadsByThreadKey !== previous.draftThreadsByThreadKey) get.setSelf(read());
    }),
  );
  return read();
});

const agentProjectOwnersAtom = Atom.make((get): ReadonlyArray<AgentProjectOwner> => {
  const agents = get(agentDirectoryAtom);
  const drafts = get(draftFoldersAtom);
  return AsyncResult.isSuccess(agents)
    ? agents.value.map(({ environmentId, agent, displayName }) => {
        const folders = new Set(agentAddedFolders(agent.metadata));
        const localDrafts = drafts[environmentId];
        if (localDrafts) {
          const access = get(agentAccessAtom(environmentId));
          if (access.canOperateThreads && access.canReadFiles) {
            for (const draft of localDrafts) folders.add(draft.projectId);
          }
        }
        return {
          environmentId,
          title: displayName,
          createdAt: agent.createdAt,
          folders: [...folders],
        };
      })
    : [];
}).pipe(Atom.withEquality(sameAgentProjectOwners), Atom.withLabel("web-agent-project-owners"));

const agentProjects = createAgentProjectAtoms({
  label: "web-agent-projects",
  agentsAtom: agentProjectOwnersAtom,
  workspacesAtom: userWorkspacesAtom,
  sessionsAtom: agentSessionsAtom,
  exec: agentGitExec,
  sandbox: sandboxActivity,
});

export const environmentProjects = {
  projectsAtom: agentProjects.projectsAtom,
  projectAtom: agentProjects.projectAtom,
  projectConfigsReadyAtom: Atom.make((get) => AsyncResult.isSuccess(get(agentDirectoryAtom))).pipe(
    Atom.withLabel("web-agent-projects-ready"),
  ),
};
export const agentAddedProjectKeysAtom = Atom.make((get): ReadonlySet<string> => {
  const agents = get(agentDirectoryAtom);
  return new Set(
    AsyncResult.isSuccess(agents)
      ? agents.value.flatMap(({ environmentId, agent }) =>
          agentAddedFolders(agent.metadata).map((folder) => `${environmentId}:${folder}`),
        )
      : [],
  );
}).pipe(
  Atom.withEquality(
    (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
      left.size === right.size && [...left].every((key) => right.has(key)),
  ),
  Atom.withLabel("web-agent-added-project-keys"),
);

export const agentProjectCommands = createAgentProjectCommands({
  update: (environmentId, change) => updateAgentProjects(environmentId, change),
  refreshAgents: refreshAgentDirectory,
  workspacesAtom: userWorkspacesAtom,
  saveWorkspaces: updateUserWorkspaces,
  sessionsAtom: agentSessionsAtom,
  sessionsReadAtom: agentSessionsReadAtom,
  deleteSession: (sessionId) => readPaddockClient().session(sessionId).delete(),
});

export const projectEnvironment = {
  ...createProjectEnvironmentAtoms(connectionAtomRuntime, {
    projectAtom: environmentProjects.projectAtom,
  }),
  update: agentProjectCommands.updateWorkspace,
  delete: agentProjectCommands.removeWorkspace,
};

/** Why the remembered project cannot be told missing yet: its agent's session list failed. */
export const defaultProjectWaitFailureAtom = Atom.family((projectKey: string | null) =>
  Atom.make((get): AgentSessionListFailure | null => {
    const remembered = projectKey === null ? null : parseScopedProjectKey(projectKey);
    if (!remembered || get(agentSessionsReadAtom(remembered.environmentId)) !== "unread") {
      return null;
    }
    return (
      get(failedAgentSessionListsAtom).find(
        (failure) => failure.environmentId === remembered.environmentId,
      ) ?? null
    );
  }).pipe(Atom.withLabel(`web-default-project-wait-failure:${projectKey}`)),
);

export const defaultProjectFallbackReadyAtom = Atom.family((projectKey: string | null) =>
  Atom.make((get) => {
    const remembered = projectKey === null ? null : parseScopedProjectKey(projectKey);
    return !remembered || get(agentSessionsReadAtom(remembered.environmentId)) !== "unread";
  }).pipe(Atom.withLabel(`web-default-project-fallback-ready:${projectKey}`)),
);
