import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readWorktreeBaseBranch } from "../worktreeRepositoryChoiceStore";
import { vcsEnvironment } from "./vcs";
import { prepareWorktreeSetup } from "./worktreeSetup";

export function prepareDraftWorktree(draftId: DraftId): Promise<boolean> | null {
  const store = useComposerDraftStore.getState();
  const draft = store.getDraftSession(draftId);
  if (draft === null || draft.envMode !== "worktree" || draft.worktreePath !== null) return null;
  if (!draft.projectId.startsWith("/")) return null;
  const baseBranch =
    draft.branch ??
    (readWorktreeBaseBranch({ environmentId: draft.environmentId, id: draft.projectId }) || null);
  const setup = prepareWorktreeSetup(draft.environmentId, draft.projectId);
  return runAtomCommand(appAtomRegistry, vcsEnvironment.createSessionWorktree, {
    environmentId: draft.environmentId,
    input: { cwd: draft.projectId, baseBranch, startFromRemote: draft.startFromOrigin },
  }).then(async (result) => {
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not create the worktree")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
      return false;
    }
    useComposerDraftStore.getState().setDraftThreadContext(draftId, {
      branch: result.value.worktree.refName,
      worktreePath: result.value.worktree.path,
      envMode: "worktree",
    });
    await setup(result.value.worktree.path, result.value.localBase);
    return true;
  });
}
