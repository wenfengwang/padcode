import type { AttachmentInput } from "@paddockai/client";
import { type Composer, useComposer, usePaddock, useSession } from "@paddockai/react";
import { stampTime } from "@t3tools/client-runtime/paddock-timeline";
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
import type { UpgradedLegacyContext } from "@t3tools/shared/composerContextLegacy";
import * as DateTime from "effect/DateTime";
import { msg, part, plural, useLocale, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";

import * as Dialog from "../components/ui/Dialog";
import { m } from "../i18n/messages";
import { reidentifyComposerContext } from "../lib/composerContext";
import type { DraftComposerImageAttachment } from "../lib/composerImages";
import { DEFAULT_FOLLOW_UP_BEHAVIOR } from "../lib/followUpBehavior";
import { scopedThreadKey } from "../lib/scopedEntities";
import {
  buildThreadFeed,
  createThreadFeedCache,
  type LocalThreadMessage,
} from "../lib/threadActivity";
import { readDraftAttachmentInputs } from "./paddockDraftAttachments";
import { paddockAttachmentProblem, paddockSendConfig } from "./paddockSend";
import type { PaddockThreadTimeline } from "./paddockThread";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import { useComposerAttachmentActions } from "./use-composer-attachment-actions";
import { setPendingConnectionError } from "./use-remote-environment-registry";
import {
  appendComposerDraftAttachments,
  clearComposerDraftContent,
  insertComposerDraftContext,
  getComposerDraftSnapshot,
  removeComposerDraftAttachment,
  scheduleUnusedComposerAttachmentCleanup,
  setComposerDraftText,
  useComposerDraft,
  useComposerDraftSettings,
} from "./use-composer-drafts";
import { uuidv4 } from "../lib/uuid";

const SEND_RECEIPT_WAIT_MS = 2_000;

function usePendingSendMessages(composer: Composer): ReadonlyArray<LocalThreadMessage> {
  const [firstSeenAt] = useState(() => new Map<string, string>());
  const reported = useRef(new Set<string>());
  const { pending, retry, discard } = composer;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers retry or discard once for each send Paddock certainly did not take
  useEffect(() => {
    const pendingIds = new Set(pending.map((input) => input.messageId));
    for (const messageId of reported.current) {
      if (!pendingIds.has(messageId)) reported.current.delete(messageId);
    }
    for (const messageId of firstSeenAt.keys()) {
      if (!pendingIds.has(messageId)) firstSeenAt.delete(messageId);
    }
    for (const input of pending) {
      if (input.state !== "failed" || reported.current.has(input.messageId)) continue;
      reported.current.add(input.messageId);
      Dialog.confirm({
        title: m(msg("Message not sent")),
        message: input.error?.message ?? m(msg("Failed to send message.")),
        confirmText: m(msg("Retry")),
        cancelText: m(msg("Discard")),
        onConfirm: () => {
          reported.current.delete(input.messageId);
          retry(input.messageId);
        },
        onCancel: () => discard(input.messageId),
      });
    }
  }, [pending, retry, discard, firstSeenAt]);
  return pending.map((input) => {
    let createdAt = firstSeenAt.get(input.messageId);
    if (createdAt === undefined) {
      createdAt = new Date().toISOString();
      firstSeenAt.set(input.messageId, createdAt);
    }
    return {
      id: MessageId.make(input.messageId),
      role: "user",
      text: input.text,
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
  readonly serverConfig: ServerConfig | null;
}) {
  const { thread, timeline } = input;
  const resolve = useMessages();
  const locale = useLocale();
  const { session, connection, compact } = useSession();
  const composer = useComposer();
  const client = usePaddock();
  const threadKey = scopedThreadKey(thread.environmentId, thread.id);
  const draftSettings = useComposerDraftSettings(threadKey);
  const pendingMessages = usePendingSendMessages(composer);
  const [feedCache] = useState(createThreadFeedCache);
  const selectedThreadFeed = buildThreadFeed(timeline.visibleTurnItems, {
    anchoredMessages: pendingMessages,
    cache: feedCache,
    resolve,
    locale,
  });

  const seenPending = useRef(new Set<string>());
  const sendReceipt = useRef<((messageId: MessageId) => void) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the send its message id once the SDK lists it as pending
  useEffect(() => {
    for (const pending of composer.pending) {
      if (seenPending.current.has(pending.messageId)) continue;
      seenPending.current.add(pending.messageId);
      sendReceipt.current?.(MessageId.make(pending.messageId));
      sendReceipt.current = null;
    }
  }, [composer.pending]);

  const runtime = thread.runtime ?? null;
  const activeThreadBusy = threadRuntimeIsActive(runtime);
  const isCompacting = timeline.visibleTurnItems.some(
    ({ item }) => item.type === "compaction" && item.status === "running",
  );
  const selectedThreadQueuedMessages: ReadonlyArray<QueuedThreadMessage> = composer.queue.map(
    (item) => ({
      environmentId: thread.environmentId,
      threadId: thread.id,
      messageId: MessageId.make(item.message.id),
      commandId: CommandId.make(item.message.id),
      text: item.message.text ?? "",
      attachments: [],
      createdAt: DateTime.formatIso(stampTime(item.queuedAt)),
    }),
  );

  const onSendMessage = async (
    _followUp?: unknown,
    onWillEnqueue?: () => void,
  ): Promise<MessageId | null> => {
    if (session === null) return null;
    const draft = getComposerDraftSnapshot(threadKey);
    const text = draft.text.trim();
    const attachments = draft.attachments;
    if (text.length === 0 && attachments.length === 0) return null;
    if (connection === "deleted") {
      Dialog.alert(m(msg("Message not sent")), m(msg("This thread was deleted.")));
      return null;
    }
    const problem = paddockAttachmentProblem(attachments.map((attachment) => attachment.sizeBytes));
    if (problem !== null) {
      Dialog.alert(m(msg("Message not sent")), problem);
      return null;
    }
    let files: AttachmentInput[];
    try {
      files = await readDraftAttachmentInputs(attachments);
    } catch (error) {
      Dialog.alert(
        m(msg("Message not sent")),
        error instanceof Error ? error.message : m(msg("An attachment could not be read.")),
      );
      return null;
    }
    const config = paddockSendConfig(session, draft);
    if (config !== null) {
      try {
        await client.session(thread.id).config.update(config);
      } catch (error) {
        Dialog.alert(
          m(msg("Message not sent")),
          error instanceof Error
            ? error.message
            : m(msg("The thread settings could not be saved.")),
        );
        return null;
      }
    }
    onWillEnqueue?.();
    const receipt = new Promise<MessageId | null>((resolveReceipt) => {
      sendReceipt.current = resolveReceipt;
      setTimeout(() => resolveReceipt(null), SEND_RECEIPT_WAIT_MS);
    });
    composer.setText(text);
    composer.addAttachments(files);
    composer.send();
    clearComposerDraftContent(threadKey, { deferAttachmentCleanup: true });
    scheduleUnusedComposerAttachmentCleanup(attachments);
    return receipt;
  };

  const onSendCommand = async (command: string): Promise<MessageId | null> => {
    if (session === null || connection === "deleted") return null;
    if (command.trim().toLowerCase() === "/compact") {
      await compact();
      return null;
    }
    const receipt = new Promise<MessageId | null>((resolveReceipt) => {
      sendReceipt.current = resolveReceipt;
      setTimeout(() => resolveReceipt(null), SEND_RECEIPT_WAIT_MS);
    });
    composer.setText(command);
    composer.send();
    return receipt;
  };

  const { onPickDraftMedia, onPickDraftFiles, onNativePasteImages, onNativePasteText } =
    useComposerAttachmentActions({ draftKey: threadKey, serverConfig: input.serverConfig });

  return {
    selectedThreadFeed,
    selectedThreadActivityRun: thread.latestRun ?? null,
    selectedThreadAnnouncedRun: null,
    selectedThreadDetailBehindShell: false,
    selectedThreadQueueCount: selectedThreadQueuedMessages.length,
    selectedThreadQueuedMessages,
    dispatchingQueuedMessageId: null,
    activeWorkStartedAt: resolveThreadWorkingStartedAt({ runtime }),
    runlessWorkActive: false,
    extensionStatuses: undefined,
    providerSubagentStatus: null,
    isCompacting,
    compactBeforeSend: null,
    composerDraftKey: threadKey,
    followUpBehavior: DEFAULT_FOLLOW_UP_BEHAVIOR,
    canSteerActiveTurn: false,
    queuedRunEdit: null,
    isSavingQueuedEdit: false,
    cancelQueuedRunEdit: () => {},
    onRemoveQueuedEditAttachment: (_attachmentId: string) => {},
    modelSelection: draftSettings.modelSelection ?? thread.modelSelection,
    pendingHandoff: null,
    canSwitchThreadProvider: false,
    runtimeMode: draftSettings.runtimeMode ?? thread.runtimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    activeThreadBusy,
    onChangeDraftMessage: (value: string) => setComposerDraftText(threadKey, value),
    onPickDraftMedia,
    onPickDraftFiles,
    onNativePasteImages,
    onNativePasteText,
    onRemoveDraftImage: (imageId: string) => removeComposerDraftAttachment(threadKey, imageId),
    onSendMessage,
    onSendCommand,
    sideChatUnavailableReason: m(msg("Side chats are not available on Padcode.")),
  };
}
