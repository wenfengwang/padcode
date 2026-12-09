import type { CreateSessionRequest } from "@paddockai/client";
import { type Composer, type Connection, useComposer } from "@paddockai/react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { stackedThreadToast } from "../components/ui/toastHelpers";
import { toastManager } from "../components/ui/toast";

type ToastId = ReturnType<typeof toastManager.add>;
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { m } from "../i18n/messages";
import type { ChatMessage } from "../types";

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export function paddockAttachmentProblem(files: ReadonlyArray<Blob>): string | null {
  if (files.length > MAX_ATTACHMENTS) return m(msg("Attach at most 10 files to one message."));
  if (files.some((file) => file.size > MAX_ATTACHMENT_BYTES)) {
    return m(msg("Each attachment can be at most 20 MB."));
  }
  if (files.reduce((total, file) => total + file.size, 0) > MAX_TOTAL_BYTES) {
    return m(msg("Attachments on one message can be at most 32 MB together."));
  }
  return null;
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
  const firstSendText = draftId === null ? null : (composer.pending[0]?.text ?? null);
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

export function usePaddockPendingMessages(composer: Composer): ReadonlyArray<ChatMessage> {
  const [firstSeenAt] = useState(() => new Map<string, string>());
  const failureToasts = useRef(new Map<string, ToastId>());
  const { pending, retry, discard } = composer;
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
          description: input.error?.message ?? m(msg("Failed to send message.")),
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
      runId: null,
      streaming: false,
      createdAt,
      updatedAt: createdAt,
    };
  });
}
