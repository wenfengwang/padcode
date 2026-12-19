import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import { newSessionCheckout, paddockSendRefused } from "@t3tools/client-runtime/paddock-sessions";
import {
  type AtomCommandResult,
  mapAtomCommandResult,
  runAtomCommand,
  settlePromise,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { readPaddockClient } from "./paddockClient";
import type { QueuedThreadMessage } from "./thread-outbox";
import { vcsEnvironment } from "./vcs";
import { prepareWorktreeSetup } from "./worktreeSetup";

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
        pullRequest: {
          url: result.pullRequest.url,
          linkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
        },
      }),
      createdWorktree: null,
    }));
  }
  const setup = prepareWorktreeSetup(environmentId, folder);
  const created = await runAtomCommand(appAtomRegistry, vcsEnvironment.createSessionWorktree, {
    environmentId,
    input: {
      cwd: folder,
      baseBranch: creation.branch,
      startFromRemote: creation.startFromOrigin === true,
    },
  });
  if (AsyncResult.isSuccess(created))
    await setup(created.value.worktree.path, created.value.localBase);
  return mapAtomCommandResult(created, ({ worktree }) => ({
    session: newSessionCheckout({ folder, worktreePath: worktree.path, branch: worktree.refName }),
    createdWorktree: { folder, path: worktree.path, branch: worktree.refName },
  }));
}

const LANDED_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * After a create with `externalId` failed with `error`: the id of the session it made after all,
 * among the agent's newest. With none, a create Paddock refused gives up the worktree the checkout
 * made; any other failure may still land, so the worktree stays.
 */
export async function settleFailedNewTask(
  environmentId: EnvironmentId,
  checkout: NewTaskCheckout,
  externalId: string,
  error: unknown,
): Promise<string | null> {
  const newest = await settlePromise(
    async () =>
      await readPaddockClient()
        .agent(environmentId)
        .sessions.list({ limit: 200 }, { timeoutMs: LANDED_LOOKUP_TIMEOUT_MS }),
  );
  if (!AsyncResult.isSuccess(newest)) return null;
  const landed = newest.value.data.find((session) => session.externalId === externalId);
  if (landed !== undefined) return landed.id;
  const worktree = checkout.createdWorktree;
  if (worktree !== null && paddockSendRefused(error)) {
    void runAtomCommand(appAtomRegistry, vcsEnvironment.discardSessionWorktree, {
      environmentId,
      input: { cwd: worktree.folder, path: worktree.path, branch: worktree.branch },
    });
  }
  return null;
}
