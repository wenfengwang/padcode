import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { parseScopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  agentScratchProject,
  resolveDraftAgent,
} from "@t3tools/client-runtime/paddock-workspace-commands";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { serverScopeKey } from "~/sidebarProjectGrouping";
import { agentDirectoryAtom } from "~/state/agents";
import { readProjects } from "~/state/entities";
import { useUiStateStore } from "~/uiStateStore";
import {
  type NewThreadHandler,
  readLastUsedProjectKey,
  useNewThreadHandler,
} from "./useHandleNewThread";

function reportScratchFailure(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

export function readLastUsedAgent(): EnvironmentId | null {
  const key = readLastUsedProjectKey();
  return key === null ? null : (parseScopedProjectKey(key)?.environmentId ?? null);
}

export function createScratchProjectActions(input: {
  readonly agents: () => ReadonlyArray<EnvironmentId>;
  readonly lastUsedAgent: () => EnvironmentId | null;
  readonly projects: () => ReadonlyArray<EnvironmentProject>;
  readonly handleNewThread: NewThreadHandler;
}) {
  const scratchEnvironmentId = (onScreen: EnvironmentId | null): EnvironmentId | null => {
    const agents = input.agents();
    if (onScreen !== null) return agents.includes(onScreen) ? onScreen : null;
    return resolveDraftAgent({ agents, lastUsed: input.lastUsedAgent() });
  };

  const openScratchProject = async (
    environmentId: EnvironmentId,
    failureTitle = m(msg("Could not start in the default folder")),
  ): Promise<EnvironmentProject | null> => {
    const project = agentScratchProject(input.projects(), environmentId);
    if (project === null) {
      reportScratchFailure(
        failureTitle,
        new Error(m(msg("The server's default folder has not loaded yet. Try again in a moment."))),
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
          reportScratchFailure(m(msg("Could not start in the default folder")), error),
        );
    }
  };

  return { scratchEnvironmentId, openScratchProject, startScratchThread };
}

export function useScratchProject() {
  const directory = useAtomValue(agentDirectoryAtom);
  const agents = AsyncResult.isSuccess(directory)
    ? directory.value.map((entry) => entry.environmentId)
    : [];
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    agents: () => agents,
    lastUsedAgent: readLastUsedAgent,
    projects: readProjects,
    handleNewThread,
  });
}

export function useStartServerSession() {
  const { startScratchThread } = useScratchProject();
  return (environmentId: EnvironmentId) => {
    useUiStateStore.getState().setSidebarProjectScopeKeys([serverScopeKey(environmentId)]);
    void startScratchThread(environmentId);
  };
}
