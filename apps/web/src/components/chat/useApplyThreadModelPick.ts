import { usePaddock } from "@paddockai/react";
import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { savePaddockModelPick } from "@t3tools/client-runtime/paddock-session-config";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function useApplyThreadModelPick() {
  const client = usePaddock();
  return async (target: ComposerThreadTarget, field: "model" | "effort" = "model") => {
    if (typeof target === "string") return;
    const store = useComposerDraftStore.getState();
    const draft = store.draftsByThreadKey[scopedThreadKey(target)];
    if (!draft?.modelSelectionExplicit || !draft.activeProvider) return;
    const pick = draft.modelSelectionByProvider[draft.activeProvider];
    if (!pick || store.draftThreadsByThreadKey[scopedThreadKey(target)]) return;
    try {
      await savePaddockModelPick(client, target.threadId, pick, field);
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not apply model selection")),
          description: m(
            msg`This model pick was not saved. ${{ detail: thrownErrorMessage(error, m) ?? m(msg("Try again.")) }}`,
          ),
        }),
      );
    }
    useComposerDraftStore.getState().releaseModelSelection(target, pick);
  };
}
