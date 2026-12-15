import {
  type AgentProjectOwner,
  agentAddedFolders,
  createAgentProjectAtoms,
  createAgentProjectCommands,
  decodeAgentWorkspaces,
  sameAgentProjectOwners,
} from "@t3tools/client-runtime/paddock-projects";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";

import { connectionAtomRuntime } from "../connection/runtime";
import { parseScopedProjectKey } from "@t3tools/client-runtime/environment";
import { AsyncResult, Atom } from "effect/reactivity";
import { updateAgentProjects } from "../padcodeApi";
import { agentDirectoryAtom, agentListAtom, refreshAgentDirectory } from "./agents";
import {
  agentSessionsAtom,
  agentSessionsErrorAtom,
  agentSessionsPagedAtom,
} from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";
import { readPaddockClient } from "./paddockClient";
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
  sessionsPagedAtom: agentSessionsPagedAtom,
  deleteSession: (sessionId) => readPaddockClient().session(sessionId).delete(),
});

export const projectEnvironment = {
  ...createProjectEnvironmentAtoms(connectionAtomRuntime, {
    projectAtom: environmentProjects.projectAtom,
  }),
  update: agentProjectCommands.updateWorkspace,
  delete: agentProjectCommands.removeWorkspace,
};

export const defaultProjectFallbackReadyAtom = Atom.family((projectKey: string | null) =>
  Atom.make((get) => {
    const remembered = projectKey === null ? null : parseScopedProjectKey(projectKey);
    if (!remembered) return true;
    const agents = get(agentListAtom);
    if (!agents.isReady) return false;
    if (!agents.entries.has(remembered.environmentId)) return true;
    return (
      get(agentSessionsAtom(remembered.environmentId)) !== null ||
      get(agentSessionsErrorAtom(remembered.environmentId)) !== null
    );
  }).pipe(Atom.withLabel(`web-default-project-fallback-ready:${projectKey}`)),
);
