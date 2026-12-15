import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AsyncResult } from "effect/reactivity";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { agentDirectoryAtom } from "../state/agents";

export type AddProjectTarget = Pick<EnvironmentOption, "environmentId" | "label" | "machine">;

/**
 * The user's other agents, which can clone the project. `projectEnvironments` is the project's
 * current machine list, from `useLogicalProjectEnvironments`. Projects without a git remote get none.
 */
export function useAddProjectTargets(
  project: EnvironmentProject | null,
  projectEnvironments: readonly Pick<EnvironmentOption, "environmentId">[] | undefined,
): readonly AddProjectTarget[] {
  const directory = useAtomValue(agentDirectoryAtom);
  if (!project?.repositoryIdentity?.locator.remoteUrl || !AsyncResult.isSuccess(directory)) {
    return [];
  }
  const hasProject = new Set([
    project.environmentId,
    ...(projectEnvironments ?? []).map((env) => env.environmentId),
  ]);
  return directory.value
    .filter((entry) => !hasProject.has(entry.environmentId))
    .map((entry): AddProjectTarget => ({
      environmentId: entry.environmentId,
      label: entry.displayName,
      machine: "server",
    }))
    .toSorted((a, b) => a.label.localeCompare(b.label));
}
