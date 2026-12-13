import { useAtomValue } from "@effect/atom-react";
import {
  type AgentProjectOwner,
  createAgentProjectAtoms,
  sameAgentProjectOwners,
} from "@t3tools/client-runtime/paddock-projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { agentEnvironmentsAtom } from "./agents";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";
import { agentGitExec } from "./vcs";

const agentProjectOwnersAtom = Atom.make((get): ReadonlyArray<AgentProjectOwner> => {
  const agents = get(agentEnvironmentsAtom);
  return AsyncResult.isSuccess(agents)
    ? agents.value.map(({ environmentId, agent, label }) => ({
        environmentId,
        title: label,
        createdAt: agent.createdAt,
      }))
    : [];
}).pipe(Atom.withEquality(sameAgentProjectOwners), Atom.withLabel("mobile-agent-project-owners"));

export const environmentProjects = createAgentProjectAtoms({
  label: "mobile-agent-projects",
  agentsAtom: agentProjectOwnersAtom,
  sessionsAtom: agentSessionsAtom,
  exec: agentGitExec,
  sandbox: sandboxActivity,
});
export const projectEnvironment = createProjectEnvironmentAtoms(connectionAtomRuntime, {
  projectAtom: environmentProjects.projectAtom,
});

export function useAgentProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(environmentProjects.projectsAtom);
}
