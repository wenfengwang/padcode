import { useAtomValue } from "@effect/atom-react";
import {
  type AgentProjectOwner,
  agentAddedFolders,
  createAgentProjectAtoms,
  createAgentProjectCommands,
  decodeAgentWorkspaces,
  sameAgentProjectOwners,
} from "@t3tools/client-runtime/paddock-projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { updateAgentProjects } from "../padcodeApi";
import { agentDirectoryAtom, refreshAgents } from "./agents";
import {
  agentSessionsAtom,
  agentSessionsErrorAtom,
  agentSessionsPagedAtom,
} from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";
import { readPaddockClient } from "./paddockClient";
import { updateUserWorkspaces, userWorkspaceRecordsAtom } from "./userSettings";
import { agentGitExec } from "./vcs";

const userWorkspacesAtom = Atom.make((get) =>
  decodeAgentWorkspaces(get(userWorkspaceRecordsAtom)),
).pipe(Atom.withLabel("mobile-user-workspaces"));

const agentProjectOwnersAtom = Atom.make((get): ReadonlyArray<AgentProjectOwner> => {
  const agents = get(agentDirectoryAtom);
  return AsyncResult.isSuccess(agents)
    ? agents.value.map(({ environmentId, agent, displayName: label }) => ({
        environmentId,
        title: label,
        createdAt: agent.createdAt,
        folders: agentAddedFolders(agent.metadata),
      }))
    : [];
}).pipe(Atom.withEquality(sameAgentProjectOwners), Atom.withLabel("mobile-agent-project-owners"));

export const environmentProjects = createAgentProjectAtoms({
  label: "mobile-agent-projects",
  agentsAtom: agentProjectOwnersAtom,
  workspacesAtom: userWorkspacesAtom,
  sessionsAtom: agentSessionsAtom,
  exec: agentGitExec,
  sandbox: sandboxActivity,
});
export const agentProjectCommands = createAgentProjectCommands({
  update: (environmentId, change) => updateAgentProjects(environmentId, change),
  refreshAgents,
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

export function useAgentProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(environmentProjects.projectsAtom);
}

const agentProjectsReadyAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make(
    (get) =>
      environmentId === null ||
      get(agentSessionsPagedAtom(environmentId)) ||
      get(agentSessionsErrorAtom(environmentId)) !== null,
  ).pipe(Atom.withLabel(`mobile-agent-projects-ready:${environmentId}`)),
);

export function useAgentProjectsReady(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(agentProjectsReadyAtom(environmentId));
}
