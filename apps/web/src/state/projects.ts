import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { ProjectId } from "@t3tools/contracts";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell, expectsPrimaryEnvironment } from "./shell";
import { parseScopedProjectKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { AsyncResult, Atom } from "effect/reactivity";
import { agentEnvironmentsAtom, type AgentEnvironment } from "./agents";

const NO_PROJECTS: ReadonlyArray<EnvironmentProject> = [];

function agentProject({ environmentId, agent }: AgentEnvironment): EnvironmentProject {
  const name = agent.metadata.name;
  return {
    environmentId,
    id: ProjectId.make(agent.id),
    title: typeof name === "string" && name.trim() !== "" ? name.trim() : agent.id,
    workspaceRoot: AGENT_WORKSPACE_PATH,
    defaultModelSelection: null,
    scripts: [],
    createdAt: agent.createdAt,
    updatedAt: agent.createdAt,
  };
}

const agentProjectsAtom = Atom.make((get) => {
  const agents = get(agentEnvironmentsAtom);
  return AsyncResult.isSuccess(agents) ? agents.value.map(agentProject) : NO_PROJECTS;
}).pipe(Atom.withLabel("web-agent-projects"));

const agentProjectAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = parseScopedProjectKey(key);
    return (
      get(agentProjectsAtom).find(
        (project) =>
          ref !== null &&
          project.environmentId === ref.environmentId &&
          project.id === ref.projectId,
      ) ?? null
    );
  }).pipe(Atom.withLabel(`web-agent-project:${key}`)),
);

export const environmentProjects = {
  projectsAtom: agentProjectsAtom,
  projectAtom: (ref: ScopedProjectRef) => agentProjectAtom(scopedProjectKey(ref)),
  projectConfigsReadyAtom: Atom.make((get) =>
    AsyncResult.isSuccess(get(agentEnvironmentsAtom)),
  ).pipe(Atom.withLabel("web-agent-projects-ready")),
};
export const projectEnvironment = createProjectEnvironmentAtoms(connectionAtomRuntime, {
  projectAtom: environmentProjects.projectAtom,
});

export const defaultProjectFallbackReadyAtom = Atom.family((projectKey: string | null) =>
  Atom.make((get) => {
    const remembered = projectKey === null ? null : parseScopedProjectKey(projectKey);
    if (!remembered) return true;
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return false;
    if (
      expectsPrimaryEnvironment() &&
      !Array.from(catalog.entries.values()).some(
        (entry) => entry.target._tag === "PrimaryConnectionTarget",
      )
    )
      return false;
    const entry = catalog.entries.get(remembered.environmentId);
    if (!entry?.enabled || entry.unsupportedReason !== undefined) return true;
    if (get(environmentShell.statusAtom(remembered.environmentId)) === "live") return true;
    const connection = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(remembered.environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    return (
      connection.phase === "offline" ||
      connection.phase === "blocked" ||
      (connection.phase === "backoff" && connection.attempt > 2)
    );
  }).pipe(Atom.withLabel(`web-default-project-fallback-ready:${projectKey}`)),
);
