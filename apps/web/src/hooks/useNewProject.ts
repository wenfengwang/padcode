import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  getNewProjectRepository,
  type NewProjectPublishTarget,
} from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { waitForProject } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { agentWorkspaceCommands } from "~/state/workspaceCommands";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : m(msg("An error occurred."));
}

export function useNewProject() {
  const createRepository = useAtomCommand(agentWorkspaceCommands.createRepository, {
    reportFailure: false,
  });
  const publishRepository = useAtomCommand(vcsEnvironment.publishRepository, {
    reportFailure: false,
  });

  const publishNewRepository = async (input: {
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly target: NewProjectPublishTarget;
  }) => {
    const { label } = input.target.definition;
    const result = await publishRepository({
      environmentId: input.environmentId,
      input: {
        cwd: input.workspaceRoot,
        provider: input.target.definition.kind,
        repository: getNewProjectRepository(input.target, input.workspaceRoot),
        visibility: "private",
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg`Could not create the ${{ label }} repository`),
            description: m(
              msg`${{ error: errorMessage(squashAtomCommandFailure(result)) }} Use Publish Repository in the Git menu to try again.`,
            ),
          }),
        );
      }
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg`Published to ${{ label }}`),
        description: result.value.repository.nameWithOwner,
      }),
    );
  };

  return async (
    input: {
      readonly environmentId: EnvironmentId;
      readonly name: string;
      readonly publishTo: NewProjectPublishTarget | null;
    },
    openProject: (projectRef: ScopedProjectRef, project: EnvironmentProject) => Promise<void>,
  ): Promise<boolean> => {
    const result = await createRepository({
      environmentId: input.environmentId,
      name: input.name,
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not create the workspace")),
            description: errorMessage(squashAtomCommandFailure(result)),
          }),
        );
      }
      return false;
    }

    const { projectId, folder: workspaceRoot, commitError } = result.value;
    toastManager.add(
      stackedThreadToast(
        commitError === null
          ? {
              type: "success",
              title: m(msg`Created ${{ name: input.name }}`),
              description: workspaceRoot,
            }
          : {
              type: "warning",
              title: m(msg`Created ${{ name: input.name }} without a first commit`),
              description: m(
                msg`${{ error: commitError }} The workspace is in ${{ path: workspaceRoot }}.`,
              ),
            },
      ),
    );
    if (input.publishTo) {
      void publishNewRepository({
        environmentId: input.environmentId,
        workspaceRoot,
        target: input.publishTo,
      });
    }

    const projectRef = scopeProjectRef(input.environmentId, projectId);
    // Wait for the stored project path; drafts use it as their key.
    const project = await waitForProject(projectRef).catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to open workspace")),
          description: m(
            msg`${{ error: errorMessage(error) }} It will appear in the sidebar once this client catches up.`,
          ),
        }),
      );
      return null;
    });
    if (project === null) return true;
    await openProject(projectRef, project).catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to open workspace")),
          description: errorMessage(error),
        }),
      );
    });
    return true;
  };
}
