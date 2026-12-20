import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useRouter } from "@tanstack/react-router";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { msg } from "gt-react";

import { useComposerDraftStore } from "../composerDraftStore";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";

export function useRemoveClonedProject() {
  const router = useRouter();
  const removeFolder = useAtomCommand(projectEnvironment.delete, { reportFailure: false });

  return async (projectRef: ScopedProjectRef) => {
    const draftStore = useComposerDraftStore.getState();
    const result = await removeFolder({
      environmentId: projectRef.environmentId,
      input: { projectId: projectRef.projectId },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to remove saved folder")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
      return false;
    }
    const routeParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    const routeTarget = resolveThreadRouteTarget(routeParams);
    const viewingDraft =
      routeTarget?.kind === "draft" ? draftStore.getDraftSession(routeTarget.draftId) : null;
    const viewingThisProject =
      viewingDraft?.environmentId === projectRef.environmentId &&
      viewingDraft.projectId === projectRef.projectId;
    if (viewingThisProject) void router.navigate({ to: "/", replace: true });
    return true;
  };
}
