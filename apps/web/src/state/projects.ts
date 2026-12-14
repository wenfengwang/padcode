import {
  type AgentProjectOwner,
  agentAddedFolders,
  createAgentProjectAtoms,
  createAgentProjectCommands,
  sameAgentProjectOwners,
} from "@t3tools/client-runtime/paddock-projects";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell, expectsPrimaryEnvironment } from "./shell";
import { parseScopedProjectKey } from "@t3tools/client-runtime/environment";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { AsyncResult, Atom } from "effect/reactivity";
import { updateAgentProjects } from "../padcodeApi";
import { agentDisplayName, agentEnvironmentsAtom } from "./agents";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";
import { agentGitExec } from "./vcs";

const agentProjectOwnersAtom = Atom.make((get): ReadonlyArray<AgentProjectOwner> => {
  const agents = get(agentEnvironmentsAtom);
  return AsyncResult.isSuccess(agents)
    ? agents.value.map(({ environmentId, agent }) => ({
        environmentId,
        title: agentDisplayName(agent),
        createdAt: agent.createdAt,
        folders: agentAddedFolders(agent.metadata),
      }))
    : [];
}).pipe(Atom.withEquality(sameAgentProjectOwners), Atom.withLabel("web-agent-project-owners"));

const agentProjects = createAgentProjectAtoms({
  label: "web-agent-projects",
  agentsAtom: agentProjectOwnersAtom,
  sessionsAtom: agentSessionsAtom,
  exec: agentGitExec,
  sandbox: sandboxActivity,
});

export const environmentProjects = {
  projectsAtom: agentProjects.projectsAtom,
  projectAtom: agentProjects.projectAtom,
  projectConfigsReadyAtom: Atom.make((get) =>
    AsyncResult.isSuccess(get(agentEnvironmentsAtom)),
  ).pipe(Atom.withLabel("web-agent-projects-ready")),
};
export const agentAddedProjectKeysAtom = Atom.make((get): ReadonlySet<string> => {
  const agents = get(agentEnvironmentsAtom);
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
  refreshAgents: (registry) => registry.refresh(agentEnvironmentsAtom),
});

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
