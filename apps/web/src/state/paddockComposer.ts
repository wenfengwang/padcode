import type { CreateSessionRequest } from "@paddockai/client";
import {
  type AttachmentProblem,
  type Composer,
  type Connection,
  useComposer,
} from "@paddockai/react";
import { uniqueAttachmentNames } from "@t3tools/client-runtime/attachment-names";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  paddockMessageView,
  paddockSendFailureMessage,
} from "@t3tools/client-runtime/paddock-timeline";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { stackedThreadToast } from "../components/ui/toastHelpers";
import { toastManager } from "../components/ui/toast";

type ToastId = ReturnType<typeof toastManager.add>;
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { m } from "../i18n/messages";
import type { ChatMessage } from "../types";
import { reportSandboxWakeFailure } from "./sandboxActivity";

const NO_IMAGES: ReadonlyArray<ComposerImageAttachment> = [];
const NO_FILES: ReadonlyArray<ComposerFileAttachment> = [];
const NO_PENDING: Composer["pending"] = [];
const NO_RETRY = () => {};

export function paddockAttachmentProblemText(problem: AttachmentProblem | null): string | null {
  switch (problem) {
    case null:
      return null;
    case "too_many":
      return m(msg("Attach at most 10 files to one message."));
    case "file_too_large":
      return m(msg("Each attachment can be at most 20 MB."));
    case "total_too_large":
      return m(msg("Attachments on one message can be at most 32 MB together."));
  }
}

export type PaddockNewSession = Omit<CreateSessionRequest, "message">;

export type PaddockSendRefusal = "first-send-pending" | "deleted";

export function paddockSendRefusal(input: {
  readonly composer: Composer;
  readonly isDraft: boolean;
  readonly connection: Connection | null;
}): PaddockSendRefusal | null {
  if (input.isDraft && input.composer.pending.length > 0) return "first-send-pending";
  if (input.connection === "deleted") return "deleted";
  return null;
}

export function usePaddockComposer(input: {
  readonly agentId: string;
  readonly draftId: DraftId | null;
  /** Null where the view takes no messages, which leaves the session's staged files alone. */
  readonly draftTarget: ComposerThreadTarget | null;
  readonly newSession: PaddockNewSession;
}): Composer {
  const { agentId, draftId } = input;
  const unsettledFirstSend = useRef<string | null>(null);
  const composer = useComposer(
    draftId === null
      ? undefined
      : {
          agentId,
          session: input.newSession,
          onSessionCreated: (sessionId) => {
            unsettledFirstSend.current = null;
            const store = useComposerDraftStore.getState();
            store.markDraftThreadPromoting(
              draftId,
              scopeThreadRef(EnvironmentId.make(agentId), ThreadId.make(sessionId)),
            );
            store.finalizePromotedDraftThread(draftId);
          },
        },
  );
  const { draftTarget } = input;
  const draftImages = useComposerDraftStore((store) =>
    draftTarget === null ? null : (store.getComposerDraft(draftTarget)?.images ?? NO_IMAGES),
  );
  const draftFiles = useComposerDraftStore((store) =>
    draftTarget === null ? null : (store.getComposerDraft(draftTarget)?.files ?? NO_FILES),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the draft's files to the SDK composer as they are picked, so its attachment limits and canSend follow the draft
  useEffect(() => {
    if (draftImages === null || draftFiles === null) return;
    const attachments = [...draftImages, ...draftFiles];
    const names = uniqueAttachmentNames(attachments.map((attachment) => attachment.name));
    const files = attachments.flatMap(({ file }, index) =>
      file ? [{ name: names[index]!, data: file }] : [],
    );
    const staged = composer.attachments;
    if (
      staged.length === files.length &&
      staged.every((entry, i) => entry.data === files[i]!.data && entry.name === files[i]!.name)
    ) {
      return;
    }
    for (let index = staged.length - 1; index >= 0; index -= 1) composer.removeAttachment(index);
    composer.addAttachments(files);
  }, [composer, draftImages, draftFiles]);
  const firstSend = draftId === null ? undefined : composer.pending[0];
  const firstSendText = firstSend
    ? paddockMessageView(firstSend.text, firstSend.metadata).text
    : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the first send for the unmount cleanup below, which runs after render state is gone
  useEffect(() => {
    unsettledFirstSend.current = firstSendText;
  }, [firstSendText]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the SDK stops an unsettled first send on unmount, so its text goes back into the empty draft
  useEffect(() => {
    if (draftId === null) return;
    return () => {
      const text = unsettledFirstSend.current;
      unsettledFirstSend.current = null;
      if (text === null) return;
      const drafts = useComposerDraftStore.getState();
      if ((drafts.getComposerDraft(draftId)?.prompt ?? "") === "") drafts.setPrompt(draftId, text);
    };
  }, [draftId]);
  return composer;
}

/** The session's sends not yet in its timeline, or none where `composer` is null (a child thread). */
export function usePaddockPendingMessages(
  composer: Composer | null,
  agentId: EnvironmentId,
  cwd: string,
): ReadonlyArray<ChatMessage> {
  const [firstSeenAt] = useState(() => new Map<string, string>());
  const failureToasts = useRef(new Map<string, ToastId>());
  const pending = composer?.pending ?? NO_PENDING;
  const retry = composer?.retry ?? NO_RETRY;
  const discard = composer?.discard ?? NO_RETRY;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- raises one toast per failed send and closes it once the send is no longer failed, outside render
  useEffect(() => {
    const failed = new Set(
      pending.flatMap((input) => (input.state === "failed" ? [input.messageId] : [])),
    );
    for (const [messageId, toastId] of failureToasts.current) {
      if (failed.has(messageId)) continue;
      failureToasts.current.delete(messageId);
      toastManager.close(toastId);
    }
    for (const input of pending) {
      const { messageId } = input;
      if (input.state !== "failed" || failureToasts.current.has(messageId)) continue;
      const toastId = toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Message not sent")),
          description:
            reportSandboxWakeFailure(agentId, input.error) ??
            paddockSendFailureMessage(input.error, cwd) ??
            m(msg("Failed to send message.")),
          timeout: 0,
          actionProps: {
            children: m(msg("Retry")),
            onClick: () => {
              failureToasts.current.delete(messageId);
              toastManager.close(toastId);
              retry(messageId);
            },
          },
          data: { onClose: () => discard(messageId) },
        }),
      );
      failureToasts.current.set(messageId, toastId);
    }
    const pendingIds = new Set(pending.map((input) => input.messageId));
    for (const messageId of firstSeenAt.keys()) {
      if (!pendingIds.has(messageId)) firstSeenAt.delete(messageId);
    }
  }, [pending, retry, discard, firstSeenAt, agentId, cwd]);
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
      runId: null,
      streaming: false,
      createdAt,
      updatedAt: createdAt,
    };
  });
}
