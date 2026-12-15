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

interface NewTaskCheckout {
  readonly session: ReturnType<typeof newSessionCheckout>;
  readonly createdWorktree: {
    readonly folder: string;
    readonly path: string;
    readonly branch: string;
  } | null;
}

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
    return AsyncResult.success({
      session: newSessionCheckout({
        folder,
        worktreePath: creation?.worktreePath ?? null,
        branch: creation?.branch ?? null,
      }),
      createdWorktree: null,
    });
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
    return mapAtomCommandResult(prepared, (result) => ({
      session: newSessionCheckout({
        folder,
        worktreePath: result.worktreePath,
        branch: result.branch,
        pullRequestUrl: result.pullRequest.url,
      }),
      createdWorktree: null,
    }));
  }
  const created = await runAtomCommand(appAtomRegistry, vcsEnvironment.createSessionWorktree, {
    environmentId,
    input: {
      cwd: folder,
      baseBranch: creation.branch,
      startFromRemote: creation.startFromOrigin === true,
    },
  });
  return mapAtomCommandResult(created, ({ worktree }) => ({
    session: newSessionCheckout({ folder, worktreePath: worktree.path, branch: worktree.refName }),
    createdWorktree: { folder, path: worktree.path, branch: worktree.refName },
  }));
}

export async function discardNewTaskCheckout(
  environmentId: EnvironmentId,
  checkout: NewTaskCheckout,
): Promise<void> {
  if (checkout.createdWorktree === null) return;
  await runAtomCommand(appAtomRegistry, vcsEnvironment.discardSessionWorktree, {
    environmentId,
    input: {
      cwd: checkout.createdWorktree.folder,
      path: checkout.createdWorktree.path,
      branch: checkout.createdWorktree.branch,
    },
  });
}
