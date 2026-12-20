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
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { updateAgentProjects } from "../padcodeApi";
import { agentAccessAtom, agentDirectoryAtom, refreshAgents } from "./agents";
import { agentSessionsAtom, agentSessionsReadAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";
import { readPaddockClient } from "./paddockClient";
import { updateUserWorkspaces, userWorkspaceRecordsAtom } from "./userSettings";
import { newTaskComposerDraftsAtom } from "./use-composer-drafts";
import { agentGitExec } from "./vcs";

const userWorkspacesAtom = Atom.make((get) =>
  decodeAgentWorkspaces(get(userWorkspaceRecordsAtom)),
).pipe(Atom.withLabel("mobile-user-workspaces"));

const agentProjectOwnersAtom = Atom.make((get): ReadonlyArray<AgentProjectOwner> => {
  const agents = get(agentDirectoryAtom);
  if (!AsyncResult.isSuccess(agents)) return [];
  const drafts = Object.values(get(newTaskComposerDraftsAtom));
  return agents.value.map(({ environmentId, agent, displayName }) => {
    const folders = new Set(agentAddedFolders(agent.metadata));
    const access = get(agentAccessAtom(environmentId));
    if (access.canOperateThreads && access.canReadFiles) {
      for (const { project } of drafts) {
        if (project?.environmentId === environmentId && project.projectId.startsWith("/")) {
          folders.add(project.projectId);
        }
      }
    }
    return { environmentId, title: displayName, createdAt: agent.createdAt, folders: [...folders] };
  });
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

export function useAgentProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(environmentProjects.projectsAtom);
}
