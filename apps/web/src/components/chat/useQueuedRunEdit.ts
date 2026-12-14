import { msg } from "gt-react";
import { withUniqueAttachmentNames } from "@t3tools/client-runtime/attachment-names";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import type { QueuedFollowUpAttachment } from "@t3tools/client-runtime/padcode-follow-up-queue";
import { makeQueuedRunEditStore } from "@t3tools/client-runtime/queued-run-edit";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatAttachment,
  type EnvironmentContextRecord,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type PreviewAnnotationPayload,
  type ResponseContextRecord,
  type RunId,
  type ScopedThreadRef,
  type ThreadContextRecord,
  type ThreadId,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { paddockMessageMetadata } from "@t3tools/client-runtime/paddock-timeline";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import type { RefObject } from "react";
import {
  queuedRunEditDraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { releaseDraftAttachments } from "../../lib/attachmentUploadQueue";
import { collectComposerPromptInlineTokens } from "../../composer-editor-mentions";
import { buildMessageContext } from "../../lib/composerContextRecords";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import {
  editFollowUp,
  fetchFollowUpAttachment,
  removeFollowUp,
  sendFollowUpNow,
} from "../../padcodeApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  followUpImageKey,
  followUpRunsAtom,
  updateFollowUpQueue,
  useFollowUpImageUrls,
} from "../../state/followUpQueue";
import { environmentThreadShells } from "../../state/threads";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import { composerDraftContentChanged } from "./composerSend.logic";
import { discardQueuedEditDraft, recoverQueuedMessageEdit } from "./queuedMessageEdit";
import type { EditQueuedRunRequest } from "./QueuedRunsControl";
import type { QueuedMessageStashMove } from "./useComposerStash";

interface EditingQueuedRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly originalText: string;
  readonly originalAttachments: ReadonlyArray<ChatAttachment>;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly updatedAt: string;
}

// Keyed by the route thread, so an edit survives navigating away and back.
const queuedRunEdits = makeQueuedRunEditStore<EditingQueuedRun>({
  registry: appAtomRegistry,
  label: "web-queued-run-edits",
});

interface QueuedRunEditContent {
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly terminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly environmentContexts: ReadonlyArray<EnvironmentContextRecord>;
  readonly replyTo?: ResponseContextRecord | null;
}

const attachmentId = (messageId: string, index: number) => `${messageId}:${index}`;

const attachmentIndex = (attachment: ChatAttachment) =>
  Number(attachment.id.slice(attachment.id.lastIndexOf(":") + 1));

/** A queued message's stored attachments, as the composer's edit chips show them. */
const queuedChatAttachments = (
  messageId: string,
  attachments: ReadonlyArray<QueuedFollowUpAttachment>,
): ReadonlyArray<ChatAttachment> =>
  attachments.map(
    (attachment, index) =>
      ({
        type: attachment.mediaType.startsWith("image/") ? "image" : "file",
        id: attachmentId(messageId, index),
        name: attachment.name,
        mimeType: attachment.mediaType,
        sizeBytes: attachment.size,
      }) as ChatAttachment,
  );

/** Edits preserve the thread draft; attachment removals stay local until save. */
export function useQueuedRunEdit(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly threadDraftTarget: ComposerThreadTarget;
  readonly activeThreadId: ThreadId | null;
  readonly promptRef: { current: string };
  readonly composerRef: RefObject<ChatComposerHandle | null>;
}) {
  const {
    environmentId,
    routeThreadRef,
    currentRouteThreadKeyRef,
    threadDraftTarget,
    activeThreadId,
    promptRef,
    composerRef,
  } = input;
  const editKey = scopedThreadKey(routeThreadRef);
  const storedEdit = useAtomValue(queuedRunEdits.atom)[editKey] ?? null;
  const editing = activeThreadId === null ? null : storedEdit;
  const isSaving = useAtomValue(queuedRunEdits.savingAtom)[editKey] === true;
  const draftTarget =
    editing === null ? threadDraftTarget : queuedRunEditDraftId(routeThreadRef, editing.runId);

  const editingImages = (editing?.originalAttachments ?? []).flatMap((attachment) =>
    attachment.type === "image" && editing !== null
      ? [
          {
            messageId: editing.messageId,
            index: attachmentIndex(attachment),
            name: attachment.name,
            mediaType: attachment.mimeType,
            updatedAt: editing.updatedAt,
          },
        ]
      : [],
  );
  const editingImageUrls = useFollowUpImageUrls(editing?.threadId ?? "", editingImages);
  const editingAttachments =
    editing === null
      ? null
      : editing.existingAttachments.map((attachment) => ({
          attachment,
          url:
            attachment.type === "image"
              ? (editingImageUrls.get(
                  followUpImageKey(editing.threadId, {
                    messageId: editing.messageId,
                    index: attachmentIndex(attachment),
                    name: attachment.name,
                    mediaType: attachment.mimeType,
                    updatedAt: editing.updatedAt,
                  }),
                ) ?? null)
              : null,
          contextIds: [],
        }));
  const existingAttachmentIds = new Set(
    (editing?.existingAttachments ?? []).map((attachment) => attachment.id),
  );
  const removedEditingAttachments =
    editing === null
      ? []
      : editing.originalAttachments
          .filter((attachment) => !existingAttachmentIds.has(attachment.id))
          .map((attachment) => ({ attachment, contextIds: [] }));

  const focusComposerSoon = () => {
    window.requestAnimationFrame(() => {
      if (currentRouteThreadKeyRef.current === editKey) composerRef.current?.focusAtEnd();
    });
  };
  const clearEditDraft = (runId: RunId) => {
    const target = queuedRunEditDraftId(routeThreadRef, runId);
    // A save in flight still sends these attachments.
    if (isSaving) {
      const store = useComposerDraftStore.getState();
      store.clearComposerContent(target);
      store.clearDraftThread(target);
    } else discardQueuedEditDraft(target);
  };

  const beginEdit = useStableCallback((request: EditQueuedRunRequest) => {
    if (activeThreadId === null) return;
    if (editing !== null && editing.runId !== request.runId) clearEditDraft(editing.runId);
    const target = queuedRunEditDraftId(routeThreadRef, request.runId);
    const text = restoreTrailingTokenSpace(request.text, collectComposerPromptInlineTokens);
    const store = useComposerDraftStore.getState();
    store.clearComposerContent(target);
    store.clearDraftThread(target);
    store.setPrompt(target, text);
    const attachments = queuedChatAttachments(request.messageId, request.attachments);
    queuedRunEdits.begin(
      editKey,
      {
        threadId: activeThreadId,
        runId: request.runId,
        messageId: request.messageId,
        originalText: text,
        originalAttachments: attachments,
        existingAttachments: attachments,
        updatedAt: request.updatedAt,
      },
      {
        runs: followUpRunsAtom(activeThreadId),
        // The message was sent or removed from another client or by the server. A changed
        // edit moves into the thread's own draft when that draft is empty; otherwise it is
        // dropped. Edits outlive navigation, so the toast is unscoped and names the thread.
        onRunLeftQueue: (_, edit) => {
          const recovery = recoverQueuedMessageEdit({
            editTarget: queuedRunEditDraftId(routeThreadRef, edit.runId),
            threadTarget: threadDraftTarget,
            originalText: edit.originalText,
            originalReplyTo: null,
            removedExistingAttachment:
              edit.existingAttachments.length < edit.originalAttachments.length,
          });
          if (recovery === "clean") return;
          const title = appAtomRegistry.get(
            environmentThreadShells.threadShellAtom({ environmentId, threadId: edit.threadId }),
          )?.title;
          toastManager.add(
            stackedThreadToast({
              type: recovery === "kept" ? "info" : "warning",
              title: m(msg("Queued message is no longer queued")),
              description:
                title === undefined
                  ? recovery === "kept"
                    ? m(msg("Your unsaved edit was kept in the composer."))
                    : m(msg("Your unsaved edit was discarded."))
                  : recovery === "kept"
                    ? m(msg`Your unsaved edit in “${{ title }}” was kept in the composer.`)
                    : m(msg`Your unsaved edit in “${{ title }}” was discarded.`),
            }),
          );
        },
      },
    );
    focusComposerSoon();
  });
  const cancelEdit = useStableCallback(() => {
    if (editing === null) return;
    clearEditDraft(editing.runId);
    queuedRunEdits.end(editKey);
    focusComposerSoon();
  });
  /** Removes the queued message of an edit already written to the stash. */
  const removeEditedRun = useStableCallback(async (move: QueuedMessageStashMove) => {
    // Keeps the edit open, and out of the run-left-queue recovery, until the removal settles.
    const finishRemoval = editing === null ? null : queuedRunEdits.startSave(editKey);
    if (editing === null || finishRemoval === null) {
      move.unstash();
      return false;
    }
    const { threadId, runId, messageId } = editing;
    const draftBeforeRemoval = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    const removed = await updateFollowUpQueue(removeFollowUp(threadId, messageId)).then(
      () => true,
      () => false,
    );
    if (!removed) {
      move.unstash();
      finishRemoval(false);
      toastManager.add({
        type: "error",
        title: m(msg("Could not move the queued message to the stash")),
        description: m(msg("The message is still queued.")),
      });
      return false;
    }
    // Typing during the removal is not in the stash entry; the run-left-queue recovery keeps it.
    const changedDuringRemoval = composerDraftContentChanged(
      draftBeforeRemoval,
      useComposerDraftStore.getState().getComposerDraft(draftTarget),
    );
    if (changedDuringRemoval) {
      for (const file of draftBeforeRemoval?.files ?? []) {
        useComposerDraftStore.getState().removeFile(draftTarget, file.id);
      }
    }
    if (finishRemoval(!changedDuringRemoval) && !changedDuringRemoval) {
      move.clearComposer();
      discardQueuedEditDraft(queuedRunEditDraftId(routeThreadRef, runId));
      focusComposerSoon();
    }
    return true;
  });
  const removeEditingAttachment = useStableCallback((removedId: string) => {
    queuedRunEdits.update(editKey, (current) => ({
      ...current,
      existingAttachments: current.existingAttachments.filter(
        (attachment) => attachment.id !== removedId,
      ),
    }));
  });
  const restoreEditingAttachment = useStableCallback((attachment: ChatAttachment) => {
    queuedRunEdits.update(editKey, (current) => {
      const keptIds = new Set([
        ...current.existingAttachments.map((entry) => entry.id),
        attachment.id,
      ]);
      // Filtering the originals keeps the restored attachment in its original position.
      return {
        ...current,
        existingAttachments: current.originalAttachments.filter((entry) => keptIds.has(entry.id)),
      };
    });
  });

  const submitEdit = async (
    edit: EditingQueuedRun,
    content: QueuedRunEditContent,
    draftChanged: () => boolean,
  ): Promise<string | null> => {
    try {
      const kept = await Promise.all(
        edit.existingAttachments.map((attachment) =>
          fetchFollowUpAttachment(edit.threadId, edit.messageId, {
            index: attachmentIndex(attachment),
            name: attachment.name,
            mediaType: attachment.mimeType,
          }),
        ),
      );
      if (draftChanged())
        return m(msg("Draft changed while preparing this message. Review it and save again."));
      const context = buildMessageContext({
        terminalContexts: content.terminalContexts.filter(
          (context) => context.text.trim().length > 0,
        ),
        reviewComments: content.reviewComments,
        previewAnnotations: content.previewAnnotations,
        threadContexts: content.threadContexts,
        environmentContexts: content.environmentContexts,
        replyTo: content.replyTo ?? null,
        attachments: [],
      });
      const prompt = content.prompt.trim();
      const added = withUniqueAttachmentNames(
        { text: prompt, records: [], attachments: [...content.images, ...content.files] },
        kept.map((file) => file.name),
      ).attachments;
      await updateFollowUpQueue(
        editFollowUp(edit.threadId, edit.messageId, {
          ifUpdatedAt: edit.updatedAt,
          text: projectComposerContextForProvider({
            text: prompt,
            records: context?.records ?? [],
          }),
          metadata: paddockMessageMetadata(prompt, context),
          files: [
            ...kept.map((file) => ({ name: file.name, data: file })),
            ...added.flatMap(({ name, file }) => (file ? [{ name, data: file }] : [])),
          ],
        }),
      );
      return null;
    } catch (error) {
      return thrownErrorMessage(error, m) ?? m(msg("Could not save the edited queued message."));
    }
  };

  const saveEdit = async (
    content: QueuedRunEditContent,
    setThreadError: (threadId: ThreadId, error: string | null) => void,
    submission?: {
      readonly dispatchMode: ComposerDispatchMode;
      readonly submissionIntent: ComposerSubmissionIntent;
    },
  ) => {
    if (editing === null || isSaving) return;
    const newAttachments = [...content.images, ...content.files];
    if (
      editing.existingAttachments.length + newAttachments.length >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      setThreadError(
        editing.threadId,
        m(
          msg`A message can have at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
        ),
      );
      return;
    }
    if (
      content.prompt.trim().length === 0 &&
      editing.existingAttachments.length === 0 &&
      newAttachments.length === 0
    ) {
      return;
    }
    // The save's result decides the edit's fate, even if the message is sent meanwhile.
    const finishSave = queuedRunEdits.startSave(editKey);
    if (finishSave === null) return;
    const draftBeforeSave = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    const draftChanged = () =>
      appAtomRegistry.get(queuedRunEdits.atom)[editKey] !== editing ||
      composerDraftContentChanged(
        draftBeforeSave,
        useComposerDraftStore.getState().getComposerDraft(draftTarget),
      );
    const error = await submitEdit(editing, content, draftChanged);
    const changedAfterSave = error === null && draftChanged();
    setThreadError(
      editing.threadId,
      changedAfterSave
        ? m(msg("The earlier edit was saved. Review your newer changes and save again."))
        : error,
    );
    const current = finishSave(error === null && !changedAfterSave);
    if (!current) {
      // A failed save can recover into the thread draft; a newer edit can also retain resources.
      const drafts = Object.values(useComposerDraftStore.getState().draftsByThreadKey);
      const retainedIds = new Set(
        drafts.flatMap((draft) =>
          [...draft.images, ...draft.files].map((attachment) => attachment.id),
        ),
      );
      releaseDraftAttachments(
        newAttachments.filter((attachment) => !retainedIds.has(attachment.id)),
      );
      const retainedPreviews = new Set(
        drafts.flatMap((draft) => draft.images.map((image) => image.previewUrl)),
      );
      for (const image of content.images) {
        if (image.previewUrl.startsWith("blob:") && !retainedPreviews.has(image.previewUrl)) {
          URL.revokeObjectURL(image.previewUrl);
        }
      }
      return;
    }
    if (error !== null || changedAfterSave) return;
    releaseDraftAttachments(newAttachments);
    clearEditDraft(editing.runId);
    if (currentRouteThreadKeyRef.current === editKey) {
      promptRef.current = "";
      composerRef.current?.resetCursorState();
      focusComposerSoon();
    }
    // A plain submit means "Update queued message"; only the opposite-action shortcut or
    // modifier-click asks to steer, as it does for a new follow-up.
    if (submission?.submissionIntent === "alternate" && submission.dispatchMode === "steer") {
      await updateFollowUpQueue(sendFollowUpNow(editing.threadId, editing.messageId)).catch(
        (error: unknown) =>
          setThreadError(
            editing.threadId,
            thrownErrorMessage(error, m) ?? m(msg("Could not send queued message")),
          ),
      );
    }
  };

  return {
    editingRunId: editing?.runId ?? null,
    isEditing: editing !== null,
    isSaving,
    draftTarget,
    editingAttachments,
    removedEditingAttachments,
    beginEdit,
    cancelEdit,
    canMoveEditToStash: editing !== null && editing.existingAttachments.length === 0,
    removeEditedRun,
    removeEditingAttachment,
    restoreEditingAttachment,
    saveEdit,
  };
}
