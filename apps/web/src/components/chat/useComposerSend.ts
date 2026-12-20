import { COMPACT_COMMAND_PATTERN } from "@t3tools/client-runtime/state/context-window";
import * as Equal from "effect/Equal";
import type { Session } from "@paddockai/client";
import type { Composer } from "@paddockai/react";
import { useRouter } from "@tanstack/react-router";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { withUniqueAttachmentNames } from "@t3tools/client-runtime/attachment-names";
import { paddockMessageMetadata } from "@t3tools/client-runtime/paddock-timeline";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { prepareDraftWorktree } from "../../state/draftWorktree";
import {
  holdPaddockFirstSend,
  paddockAttachmentProblemText,
  paddockSendFailureNotice,
  type PaddockSendRefusal,
} from "../../state/paddockComposer";
import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { isClearComposerCommand, parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import { armFreshSession, sendInFreshSession } from "./freshSessions";
import type { CodexFeedbackSubmission } from "./codexFeedback";
import {
  mergeDirectPreviewAnnotation,
  shouldDockDraftHeroForSubmission,
  buildExpiredTerminalContextToastCopy,
  deriveComposerSendState,
  boundAttachmentIds,
  formatOutgoingPrompt,
  deriveComposerSendTitle,
  snapshotComposerSend,
  withMessageContext,
  makeThreadErrorSetter,
} from "../ChatView.logic";
import { buildThreadRouteParams, isThreadRoutePathname } from "../../threadRoutes";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import {
  type EnvironmentId,
  type PreviewAnnotationPayload,
  ThreadId,
  type ResponseContextRecord,
  type ThreadContextRecord,
} from "@t3tools/contracts";
import { type SetStateAction, useRef } from "react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type ComposerSubmissionIntent } from "../../composer-logic";
import { recordPromptSent } from "../GitHubStarPrompt";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  useComposerDraftStore,
  DraftId,
} from "../../composerDraftStore";
import {
  collectInlineContextIds,
  ensureInlineContextReferences,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";
import {
  buildMessageContext,
  previewAnnotationContextReference,
  responseContextReference,
} from "../../lib/composerContextRecords";
import { environmentServerConfigsAtom } from "../../state/server";
import { runMobileComposerTransition } from "./draftHeroTransition";
import { useClientSettingsHydrated } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { environmentPresentations } from "../../state/presentation";
import {
  composerDraftContentChanged,
  loadBalancingSendWarning,
  referencedThreadContexts,
} from "./composerSend.logic";
import type { SideChatMessage } from "./useSideChat";
import { type ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import {
  resolveFollowUpDispatch,
  type FollowUpBehavior,
  type FollowUpQueue,
} from "@t3tools/client-runtime/padcode-follow-up-queue";
import { pendingPaddockModelWrite } from "@t3tools/client-runtime/paddock-session-config";
import { queueFollowUp, resumeFollowUpQueue } from "../../padcodeApi";
import { padcodeAccountSignal } from "../../state/padcodeAuth";
import { updateFollowUpQueue } from "../../state/followUpQueue";
import {
  readAttachmentUpload,
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
} from "../../lib/attachmentUploadQueue";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  countPreparingComposerImages,
  holdComposerSend,
  watchComposerSendEdits,
} from "./preparingComposerImages";
import { fileAttachmentCapabilityBlockReason } from "./composerAttachmentFiles";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  threadContextsOutsideEnvironment,
} from "@t3tools/shared/composerContextReferences";
import {
  draftFanoutSelectionsAtom,
  draftSendState,
  prepareTurnAttachments,
  restoreComposerDraft,
} from "./chatViewSend";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { Dispatch } from "react";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import type { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import type { usePendingThreadRequests } from "./usePendingThreadRequests";
import type { useQueuedRunEdit } from "./useQueuedRunEdit";
import type { useUsageLimitsPanel } from "./useUsageLimitsPanel";

const ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE = 3;

function readEnvironmentPresentation(environmentId: EnvironmentId) {
  return appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId);
}

function liveAttachmentCapabilities(
  environmentId: EnvironmentId,
  files: ReadonlyArray<ComposerFileAttachment>,
) {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId) ?? null;
  const supportsAttachmentUploads =
    config !== null && config.environment.capabilities.attachmentUploads !== false;
  return {
    supportsAttachmentUploads,
    fileBlockReason: fileAttachmentCapabilityBlockReason({
      files,
      attachmentUploadsCapabilityKnown: supportsAttachmentUploads,
      supportsAttachmentUploads,
      maxFileAttachmentBytes:
        config?.environment.capabilities.fileAttachments?.maxUploadBytes ?? null,
    }),
  };
}

// The reply leads the message, so its card sits above the text it is about. Text that
// already points at that response, from a pasted card, keeps its one reference.
function withReplyReference(prompt: string, replyTo: ResponseContextRecord | null) {
  return replyTo && !collectInlineContextIds(prompt).includes(replyTo.contextId)
    ? `${formatInlineContextReference(responseContextReference(replyTo))} ${prompt}`
    : prompt;
}

function draftHasNonPromptContent(target: ComposerThreadTarget) {
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  return draft ? composerDraftHasUserContent({ ...draft, prompt: "" }) : false;
}

type PendingThreadRequests = ReturnType<typeof usePendingThreadRequests>;
type DraftEnvironmentRouting = ReturnType<typeof useDraftEnvironmentRouting>;
type UsageLimitsPanel = ReturnType<typeof useUsageLimitsPanel>;

interface ComposerSendInput {
  readonly workspaceMissing?: boolean;
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly draftId: DraftId | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeThreadKey: string | null;
  readonly activeProject: EnvironmentProject | null;
  readonly isServerThread: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly promptRef: { current: string };
  readonly queuedRunEdit: ReturnType<typeof useQueuedRunEdit>;
  readonly isRevertingCheckpoint: boolean;
  readonly threadDetailLoading: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly isSendBusy: boolean;
  readonly sendQueuesBehindSetup: boolean;
  readonly isDraftHeroState: boolean;
  readonly panelAnimationsActive: boolean;
  readonly panelAnimationDurationMs: number;
  /** `/clear` can arm a fresh session on this thread. */
  readonly freshSessionAvailable: boolean;
  readonly usageLimitsKey: string | null;
  readonly usageLimitsOffered: boolean;
  readonly openUsageLimits: UsageLimitsPanel["open"];
  readonly needsLoadBalancing: boolean;
  readonly loadBalancing: DraftEnvironmentRouting["loadBalancing"];
  readonly refreshBeforeSend: DraftEnvironmentRouting["refreshBeforeSend"];
  readonly readPendingEnvironmentChange: DraftEnvironmentRouting["readPendingEnvironmentChange"];
  readonly activePendingUserInput: PendingThreadRequests["activePendingUserInput"];
  readonly onAdvanceActivePendingUserInput: PendingThreadRequests["onAdvanceActivePendingUserInput"];
  readonly captureDraftHeroComposerRect: () => void;
  readonly setDockedDraftHeroThreadKey: Dispatch<SetStateAction<string | null>>;
  readonly setFeedbackSubmissionsByThreadKey: Dispatch<
    SetStateAction<Record<string, ReadonlyArray<CodexFeedbackSubmission>>>
  >;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
  readonly acknowledgeActiveThreadWoke: () => void;
  /** Resolves true once the side chat started and got the message. */
  readonly onSideChat?: ((message: SideChatMessage | undefined) => Promise<boolean>) | undefined;
  /** Refuses `/side` with this reason and keeps the draft. */
  readonly sideChatDisabledReason: string | null;
  readonly paddockComposer: Composer;
  /** The session `/clear` armed this thread to start after; the send creates the linked one. */
  readonly freshSession: Session | null;
  readonly paddockSendRefusal: PaddockSendRefusal | null;
  /** The thread's follow-up queue on the Padcode server; null on a draft. */
  readonly followUpQueue: FollowUpQueue | null;
  readonly followUpBehavior: FollowUpBehavior;
  /** The thread came back idle with a large stale context: compact it before this message. */
  readonly compactBeforeSend: boolean;
  readonly compactThread: () => Promise<unknown>;
}

/**
 * Everything the composer's send button can start: a turn on this thread or a new one,
 * a multiple-model start, a queued or steering message, a plan follow-up or implementation
 * thread, and resuming an interrupted run. Each path restores the draft
 * when it fails.
 */
export function useComposerSend(input: ComposerSendInput) {
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    activeThread,
    activeThreadKey,
    activeProject,
    isServerThread,
    logicalProjectEnvironments,
    composerRef,
    composerDraftTarget,
    promptRef,
    queuedRunEdit,
    isRevertingCheckpoint,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    isSendBusy,
    sendQueuesBehindSetup,
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
    freshSessionAvailable,
    usageLimitsKey,
    usageLimitsOffered,
    openUsageLimits,
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    readPendingEnvironmentChange,
    activePendingUserInput,
    onAdvanceActivePendingUserInput,
    captureDraftHeroComposerRect,
    setDockedDraftHeroThreadKey,
    setThreadError,
    acknowledgeActiveThreadWoke,
    onSideChat,
    sideChatDisabledReason,
    paddockComposer,
    freshSession,
    paddockSendRefusal,
    followUpQueue,
    followUpBehavior,
    compactBeforeSend,
    compactThread,
  } = input;
  const router = useRouter();
  const clientSettingsHydrated = useClientSettingsHydrated();
  const account = padcodeAccountSignal();
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);
  const environmentUnavailableSendToastSlotRef = useRef(0);

  const onSend = async (
    e?: { preventDefault: () => void },
    dispatchMode: ComposerDispatchMode = "auto",
    submissionIntent: ComposerSubmissionIntent = "foreground",
    directAnnotation?: {
      annotation: PreviewAnnotationPayload;
      image: ComposerImageAttachment | null;
    },
    detachedOverride?: {
      readonly prompt: string;
      readonly sendContext: ReturnType<NonNullable<ComposerHandleRef["current"]>["getSendContext"]>;
    },
  ) => {
    e?.preventDefault();
    if (account?.aborted) return;
    // What the user pressed send on; uploads below can take a while.
    let promptAtSend = detachedOverride ? detachedOverride.prompt : promptRef.current;
    if (
      usageLimitsOffered &&
      usageLimitsKey !== null &&
      !directAnnotation &&
      !draftHasNonPromptContent(composerDraftTarget) &&
      countPreparingComposerImages(composerTargetKey(composerDraftTarget)) === 0 &&
      isUsageLimitsCommand(promptAtSend)
    ) {
      if (openUsageLimits()) {
        setComposerDraftPrompt(composerDraftTarget, "");
        if (currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = "";
          composerRef.current?.resetCursorState();
        }
      }
      return;
    }

    // Read before any wait; the composer on screen may belong to another thread after it.
    let sendCtx = detachedOverride
      ? detachedOverride.sendContext
      : composerRef.current?.getSendContext();
    const isCurrentRouteThread = () => currentRouteThreadKeyRef.current === routeThreadKey;
    // `/side` beats an open question and a plan follow-up, which would send the text to main.
    const sideChatCommand =
      sendCtx && !directAnnotation && !queuedRunEdit.isEditing
        ? parseSideChatCommand(promptAtSend)
        : null;
    const answeringQuestion =
      Boolean(activePendingUserInput) && sendCtx?.answeringPendingUserInput !== false;
    const startsSideChat =
      onSideChat !== undefined && sideChatCommand !== null && sideChatDisabledReason === null;
    // An answer responds to the open request rather than starting a turn, so the new-message
    // guards below (loading, busy, provider) must not swallow it.
    if (answeringQuestion && !startsSideChat && !directAnnotation) {
      if (activeThread) onAdvanceActivePendingUserInput();
      return;
    }

    const notifyDirectAnnotationAttached = () => {
      if (!directAnnotation) return;
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Annotation attached to draft")),
          description: m(
            msg("Sending is unavailable right now. Finish the current action, then send."),
          ),
        }),
      );
    };
    if (
      !activeThread ||
      // Saving a queued edit is fine; steering or restarting with it starts a turn.
      (input.workspaceMissing &&
        (!queuedRunEdit.isEditing || dispatchMode === "steer" || dispatchMode === "restart")) ||
      isRevertingCheckpoint ||
      !clientSettingsHydrated ||
      threadDetailLoading ||
      readPendingEnvironmentChange() !== null
    ) {
      notifyDirectAnnotationAttached();
      return;
    }
    if ((isSendBusy && !sendQueuesBehindSetup) || sendInFlightRef.current) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
      } else {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: m(msg("Still sending your previous message.")),
            description: m(msg("Send again once it goes through or fails.")),
          }),
        );
      }
      return;
    }
    if (needsLoadBalancing) {
      const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      toastManager.add({
        type: "warning",
        ...loadBalancingSendWarning({
          pending: loadBalancing.pending,
          threadContexts: draft ? referencedThreadContexts(draft) : [],
          candidateEnvironmentIds: logicalProjectEnvironments.map(
            (candidate) => candidate.environmentId,
          ),
        }),
      });
      return;
    }
    if (activeEnvironmentUnavailable) {
      const toastSlot = environmentUnavailableSendToastSlotRef.current;
      environmentUnavailableSendToastSlotRef.current =
        (toastSlot + 1) % ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE;
      toastManager.add({
        ...stackedThreadToast({
          type: "warning",
          title: m(msg("Not connected: message not sent")),
          description: m(msg("Reconnecting to the environment. Try again once it is connected.")),
        }),
        id: `chat-send-environment-unavailable:${toastSlot}`,
      });
      return;
    }
    // Where side chats are unavailable, `/side` text can still be a literal answer.
    if (sideChatDisabledReason !== null && sideChatCommand && !answeringQuestion) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Side chat not started")),
          description: sideChatDisabledReason,
        }),
      );
      return;
    }
    const heldForImages = directAnnotation ? null : holdComposerSend(composerDraftTarget);
    if (heldForImages) {
      if ((await heldForImages).status === "cancelled" || account?.aborted) return;
      const draftAfterHold = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      if (!draftAfterHold) return;
      // A dictation sent after leaving the thread carries its transcript outside the draft.
      promptAtSend = detachedOverride ? detachedOverride.prompt : draftAfterHold.prompt;
      if (sendCtx) {
        sendCtx = {
          ...sendCtx,
          prompt: promptAtSend,
          images: draftAfterHold.images,
          files: draftAfterHold.files,
          terminalContexts: draftAfterHold.terminalContexts,
          previewAnnotations: draftAfterHold.previewAnnotations,
          reviewComments: draftAfterHold.reviewComments,
          threadContexts: draftAfterHold.threadContexts,
          environmentContexts: draftAfterHold.environmentContexts,
        };
      }
    }
    const startDraftAttachmentUploads = (
      attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
    ) => {
      for (const attachment of attachments) {
        const upload =
          readAttachmentUpload(attachment.id)?.status === "failed"
            ? retryAttachmentUpload
            : startAttachmentUpload;
        upload({ environmentId, image: attachment, draftTarget: composerDraftTarget });
      }
    };
    const warnStrandedThreadContext = (
      text: string,
      records: ReadonlyArray<ThreadContextRecord>,
    ) => {
      const strandedThread = threadContextsOutsideEnvironment({
        text,
        records,
        environmentId,
      })[0];
      if (!strandedThread) return false;
      const owner =
        readEnvironmentPresentation(strandedThread.environmentId)?.entry.target.label ?? null;
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Attached thread is on another machine")),
          description:
            owner === null
              ? m(
                  msg`This machine's agent can't read "${{ title: strandedThread.title }}". Remove it, or switch back to its machine to send.`,
                )
              : m(
                  msg`This machine's agent can't read "${{ title: strandedThread.title }}". Remove it, or switch back to ${{ owner }} to send.`,
                ),
        }),
      );
      return true;
    };
    if (onSideChat && sendCtx && sideChatCommand && sideChatDisabledReason === null) {
      const replyTo =
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.replyTo ?? null;
      const prompt = withReplyReference(sideChatCommand.prompt, replyTo);
      const { sendableTerminalContexts, hasSendableContent } = deriveComposerSendState({
        prompt,
        imageCount: sendCtx.images.length + sendCtx.files.length,
        terminalContexts: sendCtx.terminalContexts,
        elementContextCount:
          (replyTo === null ? 0 : 1) +
          sendCtx.previewAnnotations.length +
          sendCtx.reviewComments.length +
          sendCtx.threadContexts.length +
          sendCtx.environmentContexts.length,
      });
      // An answer's text and attachments live in the question's draft, apart from this one.
      if (
        sendCtx.answeringPendingUserInput &&
        (replyTo !== null ||
          sendCtx.images.length > 0 ||
          sendCtx.files.length > 0 ||
          sendableTerminalContexts.length > 0 ||
          sendCtx.previewAnnotations.length > 0 ||
          sendCtx.reviewComments.length > 0 ||
          sendCtx.threadContexts.length > 0 ||
          sendCtx.environmentContexts.length > 0)
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Side chat not started")),
            description: m(msg("Remove the attachments and context, then send it again.")),
          }),
        );
        return;
      }
      if (warnStrandedThreadContext(prompt, sendCtx.threadContexts)) return;
      const snapshot = snapshotComposerSend({
        ...sendCtx,
        prompt,
        sendableTerminalContexts,
        replyTo,
      });
      const capabilities = liveAttachmentCapabilities(environmentId, snapshot.files);
      if (capabilities.fileBlockReason !== null) {
        setThreadError(activeThread.id, capabilities.fileBlockReason);
        return;
      }
      const sendsDraft = hasSendableContent && !sendCtx.answeringPendingUserInput;
      sendInFlightRef.current = true;
      if (capabilities.supportsAttachmentUploads) startDraftAttachmentUploads(snapshot.attachments);
      // Cleared at send, like a regular message, so nothing in it can change or vanish mid-start.
      if (sendsDraft) {
        clearComposerDraftContent(composerDraftTarget);
        if (currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = "";
          composerRef.current?.resetCursorState();
        }
      }
      const started = await settlePromise(async () => {
        if (!hasSendableContent) return onSideChat(undefined);
        const attachments = await prepareTurnAttachments({
          environmentId,
          attachments: snapshot.attachments,
          usesAttachmentUploads: capabilities.supportsAttachmentUploads,
          draftTarget: composerDraftTarget,
        });
        // `onSideChat` forks the thread on screen, which may have changed during the upload.
        if (account?.aborted || currentRouteThreadKeyRef.current !== routeThreadKey) return false;
        const attachmentIds = boundAttachmentIds(attachments, snapshot.attachments);
        return onSideChat({
          attachments,
          ...withMessageContext({
            text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            context: buildMessageContext({
              ...snapshot,
              attachments: snapshot.attachments.map((attachment, index) => ({
                attachment,
                attachmentId: attachmentIds[index]!,
              })),
            }),
          }),
          titleSeed: deriveComposerSendTitle(snapshot),
        });
      }).finally(() => {
        sendInFlightRef.current = false;
      });
      if (account?.aborted) return;
      const startedOk = started._tag === "Success" && started.value;
      if (started._tag === "Failure") {
        const error = squashAtomCommandFailure(started);
        setThreadError(
          activeThread.id,
          error instanceof Error ? error.message : m(msg("Could not start a side chat.")),
        );
      }
      if (sendsDraft) {
        if (startedOk && capabilities.supportsAttachmentUploads) {
          releaseDraftAttachments(snapshot.attachments);
        }
        // A restore clones the images first, so the sent previews can go either way.
        if (!startedOk)
          restoreComposerDraft(composerDraftTarget, { ...snapshot, draftText: promptAtSend });
        for (const image of snapshot.images) {
          if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
        }
        if (!startedOk && currentRouteThreadKeyRef.current === routeThreadKey) {
          const prompt =
            useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ??
            promptAtSend;
          promptRef.current = prompt;
          composerRef.current?.resetCursorState({ prompt });
        }
        return;
      }
      // Answering a question, the composer shows the answer, which lives apart from this draft.
      if (startedOk && currentRouteThreadKeyRef.current === routeThreadKey) {
        if (!sendCtx.answeringPendingUserInput && promptRef.current === promptAtSend) {
          setComposerDraftPrompt(composerDraftTarget, "");
          promptRef.current = "";
        }
        composerRef.current?.resetCursorState();
      }
      return;
    }
    if (answeringQuestion) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
        return;
      }
      onAdvanceActivePendingUserInput();
      return;
    }
    if (!sendCtx) {
      notifyDirectAnnotationAttached();
      return;
    }
    const {
      images: sendContextImages,
      files: composerFiles,
      terminalContexts: composerTerminalContexts,
      previewAnnotations: sendContextPreviewAnnotations,
      reviewComments: composerReviewComments,
      threadContexts: composerThreadContexts,
      environmentContexts: composerEnvironmentContexts,
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
      selectedModelSelection: ctxSelectedModelSelection,
    } = sendCtx;
    const { images: composerImages, previewAnnotations: composerPreviewAnnotations } =
      mergeDirectPreviewAnnotation({
        images: sendContextImages,
        fileCount: composerFiles.length,
        previewAnnotations: sendContextPreviewAnnotations,
        direct: directAnnotation,
      });
    // A direct "send annotation" writes the draft and sends in the same tick; the reference
    // must be in the text now, not after the next render.
    const draftPrompt = directAnnotation
      ? ensureInlineContextReferences(promptAtSend, [
          previewAnnotationContextReference(directAnnotation.annotation),
        ])
      : promptAtSend;
    const replyTo =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.replyTo ?? null;
    const promptForSend = withReplyReference(draftPrompt, replyTo);
    if (warnStrandedThreadContext(promptForSend, composerThreadContexts)) return;
    if (queuedRunEdit.isEditing) {
      // A queued message stays in its thread, so saving `/side` would send it to main.
      if (!directAnnotation && parseSideChatCommand(promptAtSend)) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Queued message not updated")),
            description: m(
              msg("A queued message can't move to a side chat. Remove /side or /btw to save it."),
            ),
          }),
        );
        return;
      }
      // Edit mode repurposes the composer: sending saves the queued message
      // in place instead of dispatching a new turn.
      await queuedRunEdit.saveEdit(
        {
          modelSelection: ctxSelectedModelSelection,
          prompt: promptForSend,
          images: composerImages,
          files: composerFiles,
          terminalContexts: composerTerminalContexts,
          reviewComments: composerReviewComments,
          previewAnnotations: composerPreviewAnnotations,
          threadContexts: composerThreadContexts,
          environmentContexts: composerEnvironmentContexts,
          replyTo,
        },
        setThreadError,
        { dispatchMode, submissionIntent },
      );
      return;
    }
    const {
      trimmedPrompt: trimmed,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      expiredTerminalContextCount,
      hasSendableContent,
    } = deriveComposerSendState({
      prompt: promptForSend,
      imageCount: composerImages.length + composerFiles.length,
      terminalContexts: composerTerminalContexts,
      elementContextCount:
        composerPreviewAnnotations.length +
        composerReviewComments.length +
        composerThreadContexts.length +
        composerEnvironmentContexts.length,
    });
    const composerHoldsOnlyText =
      composerImages.length === 0 &&
      composerFiles.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0 &&
      composerThreadContexts.length === 0 &&
      composerEnvironmentContexts.length === 0 &&
      replyTo === null;
    if (freshSessionAvailable && composerHoldsOnlyText && isClearComposerCommand(trimmed)) {
      armFreshSession(routeThreadKey);
      clearComposerDraftContent(composerDraftTarget);
      if (currentRouteThreadKeyRef.current === routeThreadKey) {
        promptRef.current = "";
        composerRef.current?.resetCursorState();
      }
      return;
    }
    if (!hasSendableContent) {
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "empty",
        );
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: toastCopy.title,
            description: toastCopy.description,
          }),
        );
      }
      return;
    }
    if (!activeProject) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Choose a workspace first")),
          description: m(msg("This draft no longer points to an available workspace.")),
        }),
      );
      return;
    }
    const threadIdForSend = activeThread.id;
    const sendSnapshot = snapshotComposerSend({
      prompt: promptForSend,
      images: composerImages,
      files: composerFiles,
      terminalContexts: composerTerminalContexts,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      previewAnnotations: composerPreviewAnnotations,
      reviewComments: composerReviewComments,
      threadContexts: composerThreadContexts,
      environmentContexts: composerEnvironmentContexts,
      replyTo,
    });
    const {
      attachments: composerAttachmentsSnapshot,
      terminalContexts: composerTerminalContextsSnapshot,
      previewAnnotations: composerPreviewAnnotationsSnapshot,
      reviewComments: composerReviewCommentsSnapshot,
      threadContexts: composerThreadContextsSnapshot,
      environmentContexts: composerEnvironmentContextsSnapshot,
      messageText: messageTextForSend,
    } = sendSnapshot;
    // Records bind attachments by the id each side knows: the local id for the optimistic
    // row, the upload id (or local id on the data-URL path) on the wire; the Paddock timeline
    // rebinds them, in order, to the message's attachments.
    const buildOutgoingMessageContext = (attachmentIds: ReadonlyArray<string>) =>
      buildMessageContext({
        terminalContexts: composerTerminalContextsSnapshot,
        reviewComments: composerReviewCommentsSnapshot,
        previewAnnotations: composerPreviewAnnotationsSnapshot,
        threadContexts: composerThreadContextsSnapshot,
        environmentContexts: composerEnvironmentContextsSnapshot,
        replyTo,
        attachments: composerAttachmentsSnapshot.map((attachment, index) => ({
          attachment,
          attachmentId: attachmentIds[index] ?? attachment.id,
        })),
      });
    const builtMessageContext = buildOutgoingMessageContext(
      composerAttachmentsSnapshot.map((attachment) => attachment.id),
    );
    const sentMessage = withUniqueAttachmentNames({
      text: messageTextForSend,
      records: builtMessageContext?.records ?? [],
      attachments: composerAttachmentsSnapshot,
    });
    const outgoingMessageContext = builtMessageContext && {
      ...builtMessageContext,
      records: sentMessage.records,
    };
    const outgoingMessageText = formatOutgoingPrompt({
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      models: ctxSelectedProviderModels,
      effort: ctxSelectedPromptEffort,
      text: sentMessage.text || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    });
    if (
      isCurrentRouteThread() &&
      composerRef.current?.validateProviderInput(outgoingMessageText) === false
    ) {
      return;
    }

    const draftBeforePreparation = useComposerDraftStore
      .getState()
      .getComposerDraft(composerDraftTarget);
    const draftChangedDuringPreparation = () => {
      if (isCurrentRouteThread() && composerRef.current?.hasPendingAttachments() === true)
        return true;
      const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      return composerDraftContentChanged(draftBeforePreparation, draft);
    };
    const attachmentProblem = paddockAttachmentProblemText(paddockComposer.attachmentProblem);
    if (attachmentProblem !== null) {
      setThreadError(threadIdForSend, attachmentProblem);
      return;
    }
    const files = paddockComposer.attachments;
    const paddockText = projectComposerContextForProvider({
      text: outgoingMessageText,
      records: outgoingMessageContext?.records ?? [],
    });
    if (paddockSendRefusal === "first-send-pending") {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Still sending your previous message.")),
          description: m(msg("Send again once it goes through or fails.")),
        }),
      );
      return;
    }
    if (paddockSendRefusal === "first-send-failed") {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Your previous message failed to send.")),
          description: m(msg("Retry or dismiss it first.")),
        }),
      );
      return;
    }
    if (
      paddockSendRefusal === "deleted" ||
      (paddockText.trim() === "" && paddockComposer.attachments.length === 0)
    ) {
      toastManager.add(stackedThreadToast({ type: "warning", title: m(msg("Message not sent")) }));
      return;
    }
    sendInFlightRef.current = true;
    const savingModel = pendingPaddockModelWrite(threadIdForSend);
    if (savingModel && (await settlePromise(() => savingModel))._tag === "Failure") {
      sendInFlightRef.current = false;
      setThreadError(threadIdForSend, m(msg("Message not sent")));
      return;
    }

    if (
      isCurrentRouteThread() &&
      shouldDockDraftHeroForSubmission({ isDraftHeroState, activeThreadKey, submissionIntent }) &&
      activeThreadKey
    ) {
      const docking = runMobileComposerTransition(
        () => {
          captureDraftHeroComposerRect();
          setDockedDraftHeroThreadKey(activeThreadKey);
        },
        {
          active: panelAnimationsActive,
          durationMs: panelAnimationDurationMs,
        },
      );
      // Awaiting only a real transition keeps an inline dock in the same render as the send.
      if (docking) await docking;
    }

    if (account?.aborted) return;
    if (draftChangedDuringPreparation()) {
      sendInFlightRef.current = false;
      setThreadError(
        threadIdForSend,
        m(msg("Draft changed while preparing this message. Review it and send again.")),
      );
      setDockedDraftHeroThreadKey((currentThreadKey) =>
        currentThreadKey === activeThreadKey ? null : currentThreadKey,
      );
      return;
    }
    setThreadError(threadIdForSend, null);
    if (expiredTerminalContextCount > 0) {
      const toastCopy = buildExpiredTerminalContextToastCopy(
        expiredTerminalContextCount,
        "omitted",
      );
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: toastCopy.title,
          description: toastCopy.description,
        }),
      );
    }
    clearComposerDraftContent(composerDraftTarget);
    // The prompt ref and cursor belong to the thread on screen, which may no longer be this one.
    if (currentRouteThreadKeyRef.current === routeThreadKey) {
      promptRef.current = "";
      composerRef.current?.resetCursorState();
    }
    const restoreDraft = () => {
      if (account?.aborted) return;
      restoreComposerDraft(composerDraftTarget, { ...sendSnapshot, draftText: promptAtSend });
      if (currentRouteThreadKeyRef.current !== routeThreadKey) return;
      const prompt =
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ??
        promptAtSend;
      promptRef.current = prompt;
      composerRef.current?.resetCursorState({ prompt });
    };
    const metadata = paddockMessageMetadata(sentMessage.text, outgoingMessageContext);
    if (freshSession !== null) {
      const origin = scopeThreadRef(environmentId, ThreadId.make(freshSession.id));
      const cwd = agentFolderPath(freshSession.cwd);
      sendInFreshSession({
        threadKey: routeThreadKey,
        cleared: freshSession,
        text: paddockText,
        attachments: [...files],
        metadata,
        created: (sessionId) => {
          if (!isThreadRoutePathname(router.state.location.pathname, origin)) return;
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(environmentId, ThreadId.make(sessionId))),
          });
        },
        refused: (error) => {
          restoreDraft();
          toastManager.add(
            stackedThreadToast({
              type: "error",
              ...paddockSendFailureNotice(environmentId, error, cwd),
            }),
          );
        },
        failed: (error, retry, discard) => {
          const toastId = toastManager.add(
            stackedThreadToast({
              type: "error",
              ...paddockSendFailureNotice(environmentId, error, cwd),
              timeout: 0,
              actionProps: {
                children: m(msg("Retry")),
                onClick: () => {
                  toastManager.close(toastId);
                  retry();
                },
              },
              data: { onClose: discard },
            }),
          );
        },
      });
      sendInFlightRef.current = false;
      void recordPromptSent(environmentId);
      return;
    }
    const compactFirst =
      compactBeforeSend &&
      followUpQueue !== null &&
      !COMPACT_COMMAND_PATTERN.test(messageTextForSend);
    if (compactFirst) {
      const compacted = await settlePromise(compactThread);
      if (account?.aborted) return;
      if (compacted._tag === "Failure") {
        setThreadError(threadIdForSend, m(msg("Context not compacted before sending")));
      }
    }
    const followUp = compactFirst
      ? "queue"
      : followUpQueue === null || dispatchMode === "steer" || dispatchMode === "restart"
        ? "steer"
        : dispatchMode === "queue"
          ? "queue"
          : resolveFollowUpDispatch({
              defaultBehavior: followUpBehavior,
              invert: submissionIntent === "alternate",
              running: false,
              queued: followUpQueue.messages.length,
            });
    if (followUp === "queue") {
      const queued = await settlePromise(() =>
        updateFollowUpQueue(
          queueFollowUp(threadIdForSend, {
            text: paddockText,
            files,
            metadata,
          }),
        ),
      );
      sendInFlightRef.current = false;
      if (account?.aborted) return;
      if (queued._tag === "Failure") {
        restoreComposerDraft(composerDraftTarget, { ...sendSnapshot, draftText: promptAtSend });
        if (currentRouteThreadKeyRef.current === routeThreadKey) {
          promptRef.current = promptAtSend;
          composerRef.current?.resetCursorState({ prompt: promptAtSend });
        }
        const error = squashAtomCommandFailure(queued);
        setThreadError(
          threadIdForSend,
          error instanceof Error ? error.message : m(msg("Message not sent")),
        );
      }
      return;
    }
    if (draftId !== null) holdPaddockFirstSend(composerDraftTarget, restoreDraft);
    paddockComposer.setText(paddockText);
    paddockComposer.send({ metadata });
    sendInFlightRef.current = false;
    if (followUpQueue?.held === true) {
      void updateFollowUpQueue(resumeFollowUpQueue(threadIdForSend, { afterSend: true })).catch(
        (error: unknown) =>
          setThreadError(
            threadIdForSend,
            thrownErrorMessage(error, m) ?? m(msg("Could not resume thread.")),
          ),
      );
    }
    if (isServerThread) acknowledgeActiveThreadWoke();
    void recordPromptSent(environmentId);
  };

  const onSendLatest = useStableCallback(onSend);
  const reportDraftChangedBeforeSend = () => {
    if (currentRouteThreadKeyRef.current !== routeThreadKey || !activeThread) return;
    setThreadError(
      activeThread.id,
      m(msg("Draft changed while preparing this message. Review it and send again.")),
    );
  };
  const waitBeforeSend = async <T>(pending: Promise<T>) => {
    const finishWatching = watchComposerSendEdits(composerDraftTarget);
    const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
    const fanoutSelections = appAtomRegistry.get(fanoutSelectionsAtom);
    sendInFlightRef.current = true;
    const result = await pending
      .catch((error: unknown) => {
        finishWatching();
        return Promise.reject(error);
      })
      .finally(() => {
        sendInFlightRef.current = false;
      });
    const watchedStatus = finishWatching();
    const draftStatus =
      watchedStatus === "ready" &&
      !Equal.equals(fanoutSelections, appAtomRegistry.get(fanoutSelectionsAtom))
        ? "edited"
        : watchedStatus;
    const sameRoute = currentRouteThreadKeyRef.current === routeThreadKey;
    if (draftStatus === "edited") reportDraftChangedBeforeSend();
    return { result, draftReady: !account?.aborted && draftStatus === "ready", sameRoute };
  };
  const sendWithEnvironmentRefresh = async (...args: Parameters<typeof onSend>) => {
    const refresh =
      args[3] || sendInFlightRef.current || readPendingEnvironmentChange() !== null
        ? null
        : refreshBeforeSend();
    if (refresh === null) return onSend(...args);
    const { result: ready, draftReady } = await waitBeforeSend(refresh);
    if (ready && draftReady) return onSendLatest(...args);
  };
  const sendWithEnvironmentRefreshLatest = useStableCallback(sendWithEnvironmentRefresh);
  const onSendWithRouting = async (...args: Parameters<typeof onSend>) => {
    args[0]?.preventDefault();
    const workspaceDefault =
      draftId && !sendInFlightRef.current ? readPendingWorkspaceDefault(draftId) : null;
    if (workspaceDefault === null) return sendWithEnvironmentRefresh(...args);
    const { result, draftReady, sameRoute } = await waitBeforeSend(workspaceDefault);
    if (result === "moved") reportDraftChangedBeforeSend();
    if (result === false || result === "moved" || !draftReady || !sameRoute) return;
    return sendWithEnvironmentRefreshLatest(...args);
  };
  const onSendWithRoutingLatest = useStableCallback(onSendWithRouting);
  const onSendInWorktree = async (...args: Parameters<typeof onSend>) => {
    args[0]?.preventDefault();
    const worktree = draftId && !sendInFlightRef.current ? prepareDraftWorktree(draftId) : null;
    if (worktree === null) return onSendWithRouting(...args);
    const { result, draftReady, sameRoute } = await waitBeforeSend(worktree);
    if (!result || !draftReady || !sameRoute) return;
    return onSendWithRoutingLatest(...args);
  };
  // No load-balancing refresh: it bails once the draft is no longer displayed, which is the
  // only time a detached send runs, so the draft keeps the environment it was dictated for.
  const captureDetachedSend = useStableCallback(() => onSend);
  return { onSend: onSendInWorktree, captureDetachedSend };
}
