import {
  type AgentProjectOwner,
  agentAddedFolders,
  createAgentAddedProjectKeysAtom,
  createAgentProjectAtoms,
  createAgentProjectCommands,
  decodeAgentWorkspaces,
  sameAgentProjectOwners,
} from "@t3tools/client-runtime/paddock-projects";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";

import { connectionAtomRuntime } from "../connection/runtime";
import { parseScopedProjectKey } from "@t3tools/client-runtime/environment";
import type { AgentSessionListFailure } from "@t3tools/client-runtime/agents/session-lists";
import { AsyncResult, Atom } from "effect/reactivity";
import { updateAgentProjects } from "../padcodeApi";
import { agentDirectoryAtom, refreshAgentDirectory } from "./agents";
import {
  agentSessionsAtom,
  agentSessionsReadAtom,
  failedAgentSessionListsAtom,
} from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";
import { m } from "../i18n/messages";
import { updateUserWorkspaces, userWorkspaceRecordsAtom } from "./userSettings";
import { agentGitExec } from "./vcs";

export const userWorkspacesAtom = Atom.make((get) =>
  decodeAgentWorkspaces(get(userWorkspaceRecordsAtom)),
).pipe(Atom.withLabel("web-user-workspaces"));

const agentProjectOwnersAtom = Atom.make((get): ReadonlyArray<AgentProjectOwner> => {
  const agents = get(agentDirectoryAtom);
  return AsyncResult.isSuccess(agents)
    ? agents.value.map(({ environmentId, agent, displayName }) => ({
        environmentId,
        title: displayName,
        createdAt: agent.createdAt,
        folders: agentAddedFolders(agent.metadata),
      }))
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

export const agentAddedProjectKeysAtom = createAgentAddedProjectKeysAtom(agentDirectoryAtom);

export const agentProjectCommands = createAgentProjectCommands({
  update: (environmentId, change) => updateAgentProjects(environmentId, change),
  refreshAgents: refreshAgentDirectory,
  workspacesAtom: userWorkspacesAtom,
  saveWorkspaces: updateUserWorkspaces,
  addedProjectKeysAtom: agentAddedProjectKeysAtom,
  resolve: m,
});

export const projectEnvironment = {
  ...createProjectEnvironmentAtoms(connectionAtomRuntime, {
    projectAtom: environmentProjects.projectAtom,
  }),
  update: agentProjectCommands.updateWorkspace,
  delete: agentProjectCommands.removeFolder,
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
