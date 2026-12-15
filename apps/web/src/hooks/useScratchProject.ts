import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  agentDefaultProject,
  lastActiveAgent,
} from "@t3tools/client-runtime/paddock-workspace-commands";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { agentDirectoryAtom } from "~/state/agents";
import { readProjects, readThreadShells } from "~/state/entities";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";

function reportScratchFailure(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

export function createScratchProjectActions(input: {
  readonly agents: () => ReadonlyArray<EnvironmentId>;
  readonly threads: () => ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly updatedAt: string;
  }>;
  readonly projects: () => ReadonlyArray<EnvironmentProject>;
  readonly handleNewThread: NewThreadHandler;
}) {
  const scratchWorkspaceRootFor = (_environmentId: EnvironmentId | null): string | null => null;

  const scratchEnvironmentId = (preferred: EnvironmentId | null): EnvironmentId | null =>
    preferred !== null && input.agents().includes(preferred)
      ? preferred
      : lastActiveAgent(input.threads(), input.agents());

  const openScratchProject = async (
    environmentId: EnvironmentId,
    failureTitle = m(msg("Could not start without a workspace")),
  ): Promise<EnvironmentProject | null> => {
    const project = agentDefaultProject(input.projects(), environmentId);
    if (project === null) {
      reportScratchFailure(
        failureTitle,
        new Error(m(msg("This agent's workspace has not loaded yet. Try again in a moment."))),
      );
    }
    return project;
  };

  const startScratchThread = async (environmentId: EnvironmentId) => {
    const project = await openScratchProject(environmentId);
    if (project) {
      await input
        .handleNewThread(scopeProjectRef(project.environmentId, project.id))
        .catch((error: unknown) =>
          reportScratchFailure(m(msg("Could not start without a workspace")), error),
        );
    }
  };

  return { scratchWorkspaceRootFor, scratchEnvironmentId, openScratchProject, startScratchThread };
}

export function useScratchProject() {
  const directory = useAtomValue(agentDirectoryAtom);
  const agents = AsyncResult.isSuccess(directory)
    ? directory.value.map((entry) => entry.environmentId)
    : [];
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    agents: () => agents,
    threads: readThreadShells,
    projects: readProjects,
    handleNewThread,
  });
}
