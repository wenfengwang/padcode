import { parseScopedProjectKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { agentProjectsAtom } from "./agents";

const agentProjectAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const ref = parseScopedProjectKey(key);
    if (ref === null) return null;
    return (
      get(agentProjectsAtom).find(
        (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
      ) ?? null
    );
  }).pipe(Atom.withLabel(`mobile-agent-project:${key}`)),
);

/** One project per agent: a Paddock thread carries its agent id as its project id. */
export const environmentProjects = {
  projectsAtom: agentProjectsAtom,
  projectAtom: (ref: ScopedProjectRef) => agentProjectAtom(scopedProjectKey(ref)),
};
export const projectEnvironment = createProjectEnvironmentAtoms(connectionAtomRuntime, {
  projectAtom: environmentProjects.projectAtom,
});
