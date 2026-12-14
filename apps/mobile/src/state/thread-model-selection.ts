import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { paddockModelConfig } from "@t3tools/client-runtime/paddock-session-config";
import type { EnvironmentId, ModelSelection, ThreadId } from "@t3tools/contracts";

import { scopedThreadKey } from "../lib/scopedEntities";
import * as Dialog from "../components/ui/Dialog";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "./atom-registry";
import { activeComposerDraftKey, getQueuedRunEdit, isQueuedRunEditSaving } from "./queued-run-edit";
import { readPaddockClient } from "./paddockClient";
import { environmentThreadShells } from "./threads";
import {
  releaseComposerDraftModelSelection,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

/** Sets an existing thread's pick on the thread, so any next turn runs on it. */
export function selectThreadModel(
  ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly draftKey?: string;
  },
  value: ModelSelection,
): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  // Its own object, so an older reply for an equal pick cannot release this one.
  const modelSelection = { ...value };
  const draftKey = activeComposerDraftKey(
    threadKey,
    ref.draftKey ?? threadKey,
    getQueuedRunEdit(threadKey),
  );
  if (draftKey !== threadKey && isQueuedRunEditSaving(threadKey)) return;
  updateComposerDraftSettings(draftKey, { modelSelection });
  if (draftKey !== threadKey) return;
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  if (thread?.modelSelection.instanceId !== modelSelection.instanceId) return;
  void Promise.resolve()
    .then(() =>
      readPaddockClient().session(ref.threadId).config.update(paddockModelConfig(modelSelection)),
    )
    .then(
      // Released on the reply, so a later change from another client shows.
      () => releaseComposerDraftModelSelection(threadKey, modelSelection),
      (error: unknown) =>
        Dialog.alert(
          m(msg("Could not apply model selection")),
          m(
            msg`This model pick was not saved. ${{ detail: thrownErrorMessage(error, m) ?? m(msg("Try again.")) }}`,
          ),
        ),
    );
}
