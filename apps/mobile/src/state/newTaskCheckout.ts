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

/** Where a new task's session runs: its project folder, a chosen worktree, or a new worktree. */
export async function prepareNewTaskCheckout(
  environmentId: EnvironmentId,
  input: {
    readonly folder: string | null;
    readonly creation: NonNullable<QueuedThreadMessage["creation"]> | null;
  },
): Promise<AtomCommandResult<NewTaskCheckout, unknown>> {
  const folder = agentFolderPath(input.folder);
  const creation = input.creation;
  if (creation === null || creation.workspaceMode !== "worktree") {
    return AsyncResult.success(
      newSessionCheckout({
        folder,
        worktreePath: creation?.worktreePath ?? null,
        branch: creation?.branch ?? null,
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
    return mapAtomCommandResult(prepared, (result) =>
      newSessionCheckout({
        folder,
        worktreePath: result.worktreePath,
        branch: result.branch,
        pullRequestUrl: result.pullRequest.url,
      }),
    );
  }
  const created = await runAtomCommand(appAtomRegistry, vcsEnvironment.createSessionWorktree, {
    environmentId,
    input: {
      cwd: folder,
      baseBranch: creation.branch,
      startFromRemote: creation.startFromOrigin === true,
    },
  });
  return mapAtomCommandResult(created, ({ worktree }) =>
    newSessionCheckout({ folder, worktreePath: worktree.path, branch: worktree.refName }),
  );
}
