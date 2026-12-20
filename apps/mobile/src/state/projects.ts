import { useAtomValue } from "@effect/atom-react";
import {
  type AgentProjectOwner,
  agentAddedFolders,
  createAgentAddedProjectKeysAtom,
  createAgentProjectAtoms,
  createAgentProjectCommands,
  decodeAgentWorkspaces,
  sameAgentProjectOwners,
} from "@t3tools/client-runtime/paddock-projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { updateAgentProjects } from "../padcodeApi";
import { agentDirectoryAtom, refreshAgents } from "./agents";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";
import { m } from "../i18n/messages";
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

export const agentAddedProjectKeysAtom = createAgentAddedProjectKeysAtom(agentDirectoryAtom);

export const agentProjectCommands = createAgentProjectCommands({
  update: (environmentId, change) => updateAgentProjects(environmentId, change),
  refreshAgents,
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

export function useAgentProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(environmentProjects.projectsAtom);
}
