import { temporaryWorktreeBranchName } from "@t3tools/client-runtime/paddock-git";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import { newSessionCheckout } from "@t3tools/client-runtime/paddock-sessions";
import {
  type AtomCommandResult,
  mapAtomCommandResult,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import type { QueuedThreadMessage } from "./thread-outbox";
import { vcsEnvironment } from "./vcs";

type NewTaskCheckout = ReturnType<typeof newSessionCheckout>;

export async function prepareNewTaskCheckout(
  environmentId: EnvironmentId,
  creation: NonNullable<QueuedThreadMessage["creation"]>,
): Promise<AtomCommandResult<NewTaskCheckout, unknown>> {
  const folder = agentFolderPath(creation.projectCwd);
  if (creation.workspaceMode !== "worktree") {
    return AsyncResult.success(
      newSessionCheckout({
        folder,
        worktreePath: creation.worktreePath ?? null,
        branch: creation.branch ?? null,
      }),
    );
  }
  if (creation.pullRequestReference !== undefined) {
    const prepared = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.preparePullRequestThread,
      {
        environmentId,
        input: { cwd: folder, reference: creation.pullRequestReference, mode: "worktree" },
      },
    );
    return mapAtomCommandResult(prepared, (result) => {
      const checkout = newSessionCheckout({
        folder,
        worktreePath: result.worktreePath,
        branch: result.branch,
      });
      return {
        ...checkout,
        metadata: { ...checkout.metadata, prUrl: result.pullRequest.url },
      };
    });
  }
  const baseBranch = creation.branch ?? null;
  const created = await runAtomCommand(appAtomRegistry, vcsEnvironment.createWorktree, {
    environmentId,
    input: {
      cwd: folder,
      refName: baseBranch ?? "",
      newRefName: temporaryWorktreeBranchName(),
      baseRefName: baseBranch ?? undefined,
      startFromRemote: creation.startFromOrigin === true,
    },
  });
  return mapAtomCommandResult(created, ({ worktree }) =>
    newSessionCheckout({ folder, worktreePath: worktree.path, branch: worktree.refName }),
  );
}
