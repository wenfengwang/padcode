import { useAtomValue } from "@effect/atom-react";
import { userHiddenRoutineNoticesAtom } from "./userSettings";
import {
  paddockComposerModel,
  paddockUnlistedEffortStatus,
  pendingPaddockModelWrite,
} from "@t3tools/client-runtime/paddock-session-config";
import type { AttachmentInput, LiveFacts, Session } from "@paddockai/client";
import { type Composer, useComposer, usePaddock, useSession } from "@paddockai/react";
import { uniqueAttachmentNames } from "@t3tools/client-runtime/attachment-names";
import { agentFolderPath } from "@t3tools/client-runtime/agent-files";
import {
  followUpAlertState,
  queuedFollowUpMessage,
} from "@t3tools/client-runtime/padcode-follow-up-queue";
import {
  PADDOCK_SEND_FAILURE_COPY,
  paddockSendRefused,
} from "@t3tools/client-runtime/paddock-sessions";
import {
  paddockInputMessage,
  paddockMessageMetadata,
  paddockMessageView,
  paddockSendFailureMessage,
  stampTime,
} from "@t3tools/client-runtime/paddock-timeline";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type EnvironmentId,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";
import type { UpgradedLegacyContext } from "@t3tools/shared/composerContextLegacy";
import { isClearComposerCommand } from "@t3tools/shared/composerTrigger";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { CommonActions, useNavigation, useRoute } from "@react-navigation/native";
import { msg, part, plural, useLocale, useMessages } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import * as Dialog from "../components/ui/Dialog";
import { routeShowsThread, submittedThreadParams } from "../features/threads/thread-route-state";
import { m } from "../i18n/messages";
import { reidentifyComposerContext } from "../lib/composerContext";
import type { DraftComposerImageAttachment } from "../lib/composerImages";
import { DEFAULT_FOLLOW_UP_BEHAVIOR, resolveComposerFollowUp } from "../lib/followUpBehavior";
import { scopedThreadKey } from "../lib/scopedEntities";
import {
  buildThreadFeed,
  createThreadFeedCache,
  type LocalThreadMessage,
} from "../lib/threadActivity";
import { toPadcodeApiError } from "../padcodeApi";
import {
  getFollowUpQueue,
  queueFollowUp,
  readQueuedEditAttachments,
  replaceFollowUp,
  resumeFollowUpQueue,
  useFollowUpQueue,
} from "./followUpQueue";
import { readDraftAttachmentInputs } from "./paddockDraftAttachments";
import { composerAccount, composerAccountAtom } from "./composerAccount";
import {
  paddockAttachmentProblem,
  paddockAttachmentProblemText,
  paddockMessageText,
  sendPaddockDraft,
  paddockDraftIdentity,
  sendPaddockDraftAfterClear,
  uniquelyNamedDraft,
} from "./paddockSend";
import { beginFreshSessionSend, endFreshSessionSend } from "./freshSessionSends";
import { useEnvironmentCapability } from "./environmentCapabilities";
import type { PaddockThreadTimeline } from "./paddockThread";
import { mobilePreferencesAtom } from "./preferences";
import {
  endQueuedRunEdit,
  keptQueuedEditAttachments,
  queuedEditDraftKey,
  removeQueuedRunEditAttachment,
  startQueuedRunEditSave,
  useQueuedRunEdit,
  useQueuedRunEditSaving,
  type QueuedRunEdit,
} from "./queued-run-edit";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import { useComposerAttachmentActions } from "./use-composer-attachment-actions";
import { setPendingConnectionError } from "./use-remote-environment-registry";
import {
  appendComposerDraftAttachments,
  clearComposerDraft,
  clearComposerDraftContent,
  insertComposerDraftContext,
  getComposerDraftSnapshot,
  removeComposerDraftAttachment,
  scheduleUnusedComposerAttachmentCleanup,
  setComposerDraftText,
  isFreshSessionPending,
  setFreshSessionPending,
  useComposerDraft,
  useComposerDraftSettings,
} from "./use-composer-drafts";
import { uuidv4 } from "../lib/uuid";

const SEND_RECEIPT_WAIT_MS = 2_000;

const reportedFailedSends = new Set<string>();

function usePendingSendMessages(
  composer: Composer,
  cwd: string,
): ReadonlyArray<LocalThreadMessage> {
  const [firstSeenAt] = useState(() => new Map<string, string>());
  const { pending, retry, discard } = composer;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers retry or discard once for each failed send
  useEffect(() => {
    const pendingIds = new Set(pending.map((input) => input.messageId));
    for (const messageId of firstSeenAt.keys()) {
      if (!pendingIds.has(messageId)) firstSeenAt.delete(messageId);
    }
    for (const input of pending) {
      if (input.state !== "failed" || reportedFailedSends.has(input.messageId)) continue;
      reportedFailedSends.add(input.messageId);
      const refused = paddockSendRefused(input.error);
      Dialog.confirm({
        title: m(
          refused ? PADDOCK_SEND_FAILURE_COPY.refusedTitle : PADDOCK_SEND_FAILURE_COPY.unknownTitle,
        ),
        message: refused
          ? (paddockSendFailureMessage(input.error, cwd) ?? m(msg("Failed to send message.")))
          : m(PADDOCK_SEND_FAILURE_COPY.unknownDescription),
        confirmText: m(msg("Retry")),
        cancelText: m(msg("Discard")),
        onConfirm: () => {
          reportedFailedSends.delete(input.messageId);
          retry(input.messageId);
        },
        onCancel: () => {
          reportedFailedSends.delete(input.messageId);
          discard(input.messageId);
        },
      });
    }
  }, [pending, retry, discard, firstSeenAt, cwd]);
  return pending.map((input) => {
    let createdAt = firstSeenAt.get(input.messageId);
    if (createdAt === undefined) {
      createdAt = new Date().toISOString();
      firstSeenAt.set(input.messageId, createdAt);
    }
    return {
      id: MessageId.make(input.messageId),
      role: "user",
      ...paddockMessageView(input.text, input.metadata),
      streaming: false,
      createdAt,
      updatedAt: createdAt,
    };
  });
}

export function appendReviewCommentToDraft(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draft: UpgradedLegacyContext;
  readonly attachments?: ReadonlyArray<DraftComposerImageAttachment>;
}): void {
  const threadKey = scopedThreadKey(input.environmentId, input.threadId);
  if (
    !insertComposerDraftContext(
      threadKey,
      reidentifyComposerContext(input.draft.text, input.draft.records, uuidv4),
    )
  ) {
    Dialog.alert(
      m(msg("Too many context items")),
      m(msg("Remove some context from the draft and try again.")),
    );
    return;
  }
  if (input.attachments && input.attachments.length > 0) {
    const rejectedCount = appendComposerDraftAttachments(threadKey, input.attachments, {
      appendReference: true,
    });
    if (rejectedCount > 0) {
      setPendingConnectionError(
        m(
          msg`${plural(
            { count: rejectedCount },
            {
              one: part`${{ count: rejectedCount }} comment attachment was not added. Messages can contain at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
              other: part`${{ count: rejectedCount }} comment attachments were not added. Messages can contain at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
            },
          )}`,
        ),
      );
    }
  }
}

export function useThreadDraftForThread(input: {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
}) {
  const threadKey =
    input.environmentId && input.threadId
      ? scopedThreadKey(input.environmentId, input.threadId)
      : null;
  const draft = useComposerDraft(threadKey);

  return {
    draftMessage: draft.text,
    draftContext: draft.context,
    draftAttachments: draft.attachments,
  };
}

/**
 * The open session's composer on the Paddock SDK: the feed with its pending sends, sends from
 * the persisted draft (its model, effort and permission picks go to the session first), the
 * queue, stop and compact.
 */
export function useThreadComposerState(input: {
  readonly thread: EnvironmentThreadShell;
  readonly timeline: PaddockThreadTimeline;
  readonly live: LiveFacts | null;
  readonly session?: Session;
  readonly firstMessage?: LocalThreadMessage | undefined;
  readonly serverConfig: ServerConfig | null;
}) {
  const { thread, timeline } = input;
  const resolve = useMessages();
  const locale = useLocale();
  const { session: watched, connection, compact } = useSession();
  const session = watched ?? input.session ?? null;
  const composer = useComposer();
  const owner = useAtomValue(composerAccountAtom);
  const isCurrentAccount = () => owner !== null && owner === composerAccount();
  const client = usePaddock();
  const navigation = useNavigation();
  const route = useRoute();
  const threadKey = scopedThreadKey(thread.environmentId, thread.id);
  const sideChats = useEnvironmentCapability(thread.environmentId, "sideChats");
  const queuedRunEdit = useQueuedRunEdit(threadKey);
  const isSavingQueuedEdit = useQueuedRunEditSaving(threadKey);
  const draftKey =
    queuedRunEdit === null ? threadKey : queuedEditDraftKey(threadKey, queuedRunEdit.runId);
  const draftSettings = useComposerDraftSettings(threadKey);
  const draftAttachmentIds = useComposerDraft(threadKey)
    .attachments.map((attachment) => attachment.id)
    .join("\n");
  const preferences = useAtomValue(mobilePreferencesAtom);
  const followUpBehavior = AsyncResult.isSuccess(preferences)
    ? (preferences.value.followUpBehavior ?? DEFAULT_FOLLOW_UP_BEHAVIOR)
    : DEFAULT_FOLLOW_UP_BEHAVIOR;
  const followUpQueue = useFollowUpQueue(thread.id);
  const pendingMessages = usePendingSendMessages(composer, agentFolderPath(session?.cwd));
  const [feedCache] = useState(createThreadFeedCache);
  const hiddenRoutineNotices = useAtomValue(userHiddenRoutineNoticesAtom);
  const selectedThreadFeed = buildThreadFeed(timeline.visibleTurnItems, {
    anchoredMessages: input.firstMessage
      ? [input.firstMessage, ...pendingMessages]
      : pendingMessages,
    cache: feedCache,
    resolve,
    locale,
    hiddenRoutineNotices,
  });

  const latestComposer = useRef(composer);
  const receipts = useRef<Array<(messageId: MessageId | null) => void>>([]);
  const knownPending = useRef<ReadonlySet<string>>(new Set());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the latest composer for sends that resume after awaits
  useLayoutEffect(() => {
    latestComposer.current = composer;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands each send its message id, in order, once the SDK lists it as pending
  useEffect(() => {
    for (const pending of composer.pending) {
      if (!knownPending.current.has(pending.messageId)) {
        receipts.current.shift()?.(MessageId.make(pending.messageId));
      }
    }
    knownPending.current = new Set(composer.pending.map((pending) => pending.messageId));
  }, [composer.pending]);

  const stagedAttachmentIds = useRef<string | null>(null);
  const staging = useRef<Promise<void>>(Promise.resolve());
  const readAttachments = useRef(new Map<string, AttachmentInput>());
  const stagedCount = composer.attachments.length;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the draft's files as they are picked and hands them to the SDK composer, so its attachment limits follow the draft; a send that took them stages them again
  useEffect(() => {
    const attachments = getComposerDraftSnapshot(threadKey).attachments;
    if (stagedAttachmentIds.current === draftAttachmentIds && stagedCount === attachments.length) {
      return;
    }
    let cancelled = false;
    const read = readAttachments.current;
    const unread = attachments.filter((attachment) => !read.has(attachment.id));
    staging.current = readDraftAttachmentInputs(unread).then((inputs) => {
      unread.forEach((attachment, index) => read.set(attachment.id, inputs[index]!));
      if (cancelled || owner !== composerAccount()) return;
      const ids = new Set(attachments.map((attachment) => attachment.id));
      for (const id of read.keys()) if (!ids.has(id)) read.delete(id);
      const names = uniqueAttachmentNames(attachments.map((attachment) => attachment.name));
      const files = attachments.map(({ id }, index) => ({ ...read.get(id)!, name: names[index]! }));
      const current = latestComposer.current;
      for (let index = current.attachments.length - 1; index >= 0; index -= 1) {
        current.removeAttachment(index);
      }
      current.addAttachments(files);
      stagedAttachmentIds.current = draftAttachmentIds;
    });
    staging.current.catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [threadKey, draftAttachmentIds, stagedCount, owner]);

  const sendThroughComposer = (
    text: string,
    withAttachments: boolean,
    metadata?: Record<string, unknown>,
  ) =>
    new Promise<MessageId | null>((resolveReceipt) => {
      const settle = (messageId: MessageId | null) => {
        clearTimeout(timer);
        receipts.current = receipts.current.filter((receipt) => receipt !== settle);
        if (messageId === null) {
          const current = latestComposer.current;
          current.setText("");
          for (let index = current.attachments.length - 1; index >= 0; index -= 1) {
            current.removeAttachment(index);
          }
        }
        resolveReceipt(messageId);
      };
      const timer = setTimeout(() => settle(null), SEND_RECEIPT_WAIT_MS);
      receipts.current.push(settle);
      const current = latestComposer.current;
      if (!withAttachments) {
        for (let index = current.attachments.length - 1; index >= 0; index -= 1) {
          current.removeAttachment(index);
        }
      }
      current.setText(text);
      current.send(metadata ? { metadata } : undefined);
    });

  const runtime = thread.runtime ?? null;
  const activeThreadBusy = threadRuntimeIsActive(runtime);
  const isCompacting = timeline.visibleTurnItems.some(
    ({ item }) => item.type === "compaction" && item.status === "running",
  );
  const queuedMessage = (
    id: string,
    createdAt: string,
    {
      attachments,
      ...message
    }: ReturnType<typeof paddockInputMessage | typeof queuedFollowUpMessage>,
    held: Pick<QueuedThreadMessage, "followUpUpdatedAt" | "paddockDelivery">,
  ): QueuedThreadMessage => ({
    environmentId: thread.environmentId,
    threadId: thread.id,
    messageId: MessageId.make(id),
    commandId: CommandId.make(id),
    ...message,
    attachments: [],
    sentAttachments: attachments,
    ...held,
    createdAt,
  });
  const selectedThreadQueuedMessages: ReadonlyArray<QueuedThreadMessage> = [
    ...timeline.queue.map(({ input, delivery }) =>
      queuedMessage(
        input.id,
        DateTime.formatIso(stampTime(input.at)),
        paddockInputMessage(input, resolve),
        { paddockDelivery: delivery },
      ),
    ),
    ...followUpQueue.messages.map((item) =>
      queuedMessage(item.messageId, item.createdAt, queuedFollowUpMessage(item), {
        followUpUpdatedAt: item.updatedAt,
      }),
    ),
  ];
  const dispatchingQueuedMessageId =
    followUpQueue.messages.find((item) => item.sending)?.messageId ?? null;

  const resumeHeldQueue = async (options?: { readonly afterSend: true }) => {
    await resumeFollowUpQueue(thread.id, options).catch((error: unknown) => {
      Dialog.alert(m(msg("Could not resume queue")), toPadcodeApiError(error).message);
    });
  };

  const saveQueuedEdit = async (edit: QueuedRunEdit): Promise<MessageId | null> => {
    const finish = startQueuedRunEditSave(threadKey);
    if (finish === null) return null;
    const editDraftKey = queuedEditDraftKey(threadKey, edit.runId);
    const editDraft = getComposerDraftSnapshot(editDraftKey);
    const kept = keptQueuedEditAttachments(edit, editDraft.context);
    const draft = uniquelyNamedDraft(
      editDraft,
      kept.map((attachment) => attachment.name),
    );
    const problem = paddockAttachmentProblem(
      [...kept, ...draft.attachments].map((attachment) => attachment.sizeBytes),
    );
    if (problem !== null) {
      finish(false);
      Dialog.alert(m(msg("Could not edit message")), problem);
      return null;
    }
    try {
      const files = [
        ...(await readQueuedEditAttachments(thread.id, edit.messageId, kept)),
        ...(await readDraftAttachmentInputs(draft.attachments)),
      ];
      if (!isCurrentAccount()) return null;
      await replaceFollowUp(
        thread.id,
        edit.messageId,
        paddockMessageText(draft),
        paddockMessageMetadata(draft.text, draft.context),
        files,
        edit.updatedAt,
      );
    } catch (error) {
      if (!isCurrentAccount()) return null;
      finish(false);
      Dialog.alert(m(msg("Could not edit message")), toPadcodeApiError(error).message);
      return null;
    }
    if (!isCurrentAccount()) return null;
    if (finish(true)) clearComposerDraft(editDraftKey, { deferAttachmentCleanup: true });
    scheduleUnusedComposerAttachmentCleanup(editDraft.attachments);
    return edit.messageId;
  };

  const stagedProblem = async (draft: ReturnType<typeof getComposerDraftSnapshot>) => {
    let awaited: Promise<void>;
    do {
      awaited = staging.current;
      await awaited;
    } while (awaited !== staging.current);
    if (!isCurrentAccount()) return m(msg("Message not sent"));
    if (stagedAttachmentIds.current !== draft.attachments.map(({ id }) => id).join("\n")) {
      return m(msg("The attachments changed while sending. Send again."));
    }
    return paddockAttachmentProblemText(latestComposer.current.attachmentProblem);
  };

  const clearDraftAfterSend = (draft: ReturnType<typeof getComposerDraftSnapshot>) => {
    if (getComposerDraftSnapshot(threadKey).text === draft.text) {
      clearComposerDraftContent(threadKey, { deferAttachmentCleanup: true });
    } else {
      for (const attachment of draft.attachments) {
        removeComposerDraftAttachment(threadKey, attachment.id);
      }
    }
    scheduleUnusedComposerAttachmentCleanup(draft.attachments);
  };

  const sendInFreshSession = async (
    cleared: NonNullable<typeof session>,
    draft: ReturnType<typeof getComposerDraftSnapshot>,
  ): Promise<MessageId | null> => {
    const sent = uniquelyNamedDraft(draft);
    const send = beginFreshSessionSend(threadKey, paddockDraftIdentity(draft));
    if (send === null) {
      Dialog.alert(
        m(msg("Still sending your previous message.")),
        m(msg("Send again once it goes through or fails.")),
      );
      return null;
    }
    const outcome = await sendPaddockDraftAfterClear({
      draft: sent,
      cleared,
      staged: () => stagedProblem(draft),
      attachments: () =>
        sent.attachments.map(({ id, name }) => ({ ...readAttachments.current.get(id)!, name })),
      messageId: send.messageId,
      paddock: client,
    });
    if (!isCurrentAccount()) return null;
    endFreshSessionSend(threadKey, outcome.kind === "sent");
    if (outcome.kind === "empty") return null;
    if (outcome.kind === "refused") {
      Dialog.alert(m(PADDOCK_SEND_FAILURE_COPY.refusedTitle), outcome.reason);
      return null;
    }
    if (outcome.kind === "unknown") {
      Dialog.alert(
        m(PADDOCK_SEND_FAILURE_COPY.unknownTitle),
        m(PADDOCK_SEND_FAILURE_COPY.unknownDescription),
      );
      return null;
    }
    setFreshSessionPending(threadKey, false);
    clearDraftAfterSend(draft);
    const shown = navigation.getState()?.routes.find((candidate) => candidate.key === route.key);
    if (routeShowsThread(shown, thread.id)) {
      navigation.dispatch(
        CommonActions.setParams(
          submittedThreadParams(String(thread.environmentId), outcome.sessionId),
        ),
      );
    }
    return outcome.messageId;
  };

  const onSendMessage = async (
    followUp?: ActiveTurnComposerAction,
    onWillEnqueue?: () => void,
    freshSessionAvailable?: boolean,
    stillSendable?: () => boolean,
  ): Promise<MessageId | null> => {
    if (session === null || !isCurrentAccount()) return null;
    if (connection === "deleted") {
      Dialog.alert(m(msg("Message not sent")), m(msg("This thread was deleted.")));
      return null;
    }
    if (queuedRunEdit !== null) return saveQueuedEdit(queuedRunEdit);
    let draft = getComposerDraftSnapshot(threadKey);
    const savingModel = pendingPaddockModelWrite(thread.id);
    if (savingModel) {
      try {
        await savingModel;
      } catch {
        Dialog.alert(m(msg("Message not sent")));
        return null;
      }
      if (!isCurrentAccount()) return null;
      const current = getComposerDraftSnapshot(threadKey);
      if (
        stillSendable?.() === false ||
        current.text !== draft.text ||
        current.attachments !== draft.attachments ||
        current.context !== draft.context ||
        current.freshContext !== draft.freshContext ||
        current.runtimeMode !== draft.runtimeMode ||
        (current.modelSelection !== undefined && current.modelSelection !== draft.modelSelection)
      ) {
        Dialog.alert(m(msg("Message not sent")));
        return null;
      }
      draft = current;
    }
    if (freshSessionAvailable === true) {
      if (
        draft.attachments.length === 0 &&
        draft.context === undefined &&
        isClearComposerCommand(draft.text)
      ) {
        setComposerDraftText(threadKey, "");
        setFreshSessionPending(threadKey, true);
        return null;
      }
      if (isFreshSessionPending(threadKey)) return sendInFreshSession(session, draft);
    }
    const dispatch = resolveComposerFollowUp({
      followUp,
      defaultBehavior: followUpBehavior,
      running: activeThreadBusy,
      queued: getFollowUpQueue(thread.id).messages.length,
    });
    let queueError: string | null = null;
    const sent = uniquelyNamedDraft(draft);
    const outcome = await sendPaddockDraft({
      draft: sent,
      session,
      staged: () => stagedProblem(draft),
      updateConfig: async (config) => {
        if (isCurrentAccount() && dispatch === "steer")
          await client.session(thread.id).config.update(config);
      },
      send: async (text, metadata) => {
        if (!isCurrentAccount()) return null;
        onWillEnqueue?.();
        if (dispatch === "steer") return sendThroughComposer(text, true, metadata);
        try {
          return await queueFollowUp(
            thread.id,
            text,
            sent.attachments.map(({ id, name }) => ({ ...readAttachments.current.get(id)!, name })),
            metadata,
          );
        } catch (error) {
          queueError = toPadcodeApiError(error).message;
          return null;
        }
      },
    });
    if (!isCurrentAccount() || outcome.kind === "empty") return null;
    if (outcome.kind === "refused") {
      Dialog.alert(m(PADDOCK_SEND_FAILURE_COPY.refusedTitle), queueError ?? outcome.reason);
      return null;
    }
    if (dispatch === "steer" && getFollowUpQueue(thread.id).held) {
      void resumeHeldQueue({ afterSend: true });
    }
    clearDraftAfterSend(draft);
    return outcome.messageId;
  };

  const onSendCommand = async (command: string): Promise<MessageId | null> => {
    if (session === null || connection === "deleted") return null;
    if (command.trim().toLowerCase() === "/compact") {
      await compact().catch((error: unknown) => {
        Dialog.alert(
          m(msg("Could not compact the thread")),
          error instanceof Error ? error.message : undefined,
        );
      });
      return null;
    }
    return sendThroughComposer(command, false);
  };

  const { onPickDraftMedia, onPickDraftFiles, onNativePasteImages, onNativePasteText } =
    useComposerAttachmentActions({ draftKey, serverConfig: input.serverConfig });

  const model = session
    ? paddockComposerModel(
        {
          session,
          draft: draftSettings.modelSelection,
          live: input.live,
          nodes: timeline.nodes,
        },
        resolve,
      )
    : null;
  return {
    selectedThreadFeed,
    attachmentProblem: paddockAttachmentProblemText(composer.attachmentProblem),
    selectedThreadActivityRun: thread.latestRun ?? null,
    selectedThreadAnnouncedRun: thread.latestRun ?? null,
    selectedThreadDetailBehindShell: false,
    selectedThreadQueuedCount: followUpQueue.messages.length,
    selectedThreadSentCount: timeline.queue.length,
    selectedThreadQueuedMessages,
    dispatchingQueuedMessageId:
      dispatchingQueuedMessageId === null ? null : MessageId.make(dispatchingQueuedMessageId),
    activeWorkStartedAt: resolveThreadWorkingStartedAt({ runtime }),
    followUps: followUpAlertState(followUpQueue),
    runlessWorkActive: false,
    extensionStatuses: undefined,
    providerSubagentStatus: null,
    isCompacting,
    compactBeforeSend: null,
    composerDraftKey: draftKey,
    followUpBehavior,
    canSteerActiveTurn: true,
    queuedRunEdit,
    isSavingQueuedEdit,
    cancelQueuedRunEdit: () => endQueuedRunEdit(threadKey),
    onRemoveQueuedEditAttachment: (attachmentId: string) =>
      removeQueuedRunEditAttachment(threadKey, attachmentId),
    modelSelection: model?.selection ?? thread.modelSelection,
    modelStatus:
      model?.status ??
      paddockUnlistedEffortStatus(
        input.serverConfig?.providers ?? [],
        model?.selection,
        input.live,
        resolve,
      ),
    pendingHandoff: null,
    canSwitchThreadProvider: false,
    runtimeMode: draftSettings.runtimeMode ?? thread.runtimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    activeThreadBusy,
    onChangeDraftMessage: (value: string) => setComposerDraftText(draftKey, value),
    onPickDraftMedia,
    onPickDraftFiles,
    onNativePasteImages,
    onNativePasteText,
    onRemoveDraftImage: (imageId: string) => removeComposerDraftAttachment(draftKey, imageId),
    onResumeQueue: followUpQueue.held ? () => resumeHeldQueue() : null,
    onSendMessage,
    onSendCommand,
    sideChatUnavailableReason: sideChats
      ? null
      : m(msg("Agent threads do not have side chats yet.")),
  };
}
