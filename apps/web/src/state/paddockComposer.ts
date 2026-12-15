import {
  type CreateSessionRequest,
  type PaddockConnectionError,
  PaddockError,
  type Session,
} from "@paddockai/client";
import {
  type AttachmentProblem,
  type Composer,
  type Connection,
  type NewSession,
  useComposer,
} from "@paddockai/react";
import { uniqueAttachmentNames } from "@t3tools/client-runtime/attachment-names";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { clearedSessionRequest } from "@t3tools/client-runtime/paddock-sessions";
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
  composerTargetKey,
  useComposerDraftStore,
} from "../composerDraftStore";
import { m } from "../i18n/messages";
import type { ChatMessage } from "../types";
import { reportSandboxWakeFailure } from "./sandboxActivity";

const NO_IMAGES: ReadonlyArray<ComposerImageAttachment> = [];
const NO_FILES: ReadonlyArray<ComposerFileAttachment> = [];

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
  readonly startsSession: boolean;
  readonly connection: Connection | null;
}): PaddockSendRefusal | null {
  if (input.startsSession && input.composer.pending.length > 0) return "first-send-pending";
  if (input.connection === "deleted") return "deleted";
  return null;
}

const firstSendRestores = new Map<string, () => void>();

export function holdPaddockFirstSend(target: ComposerThreadTarget, restore: () => void): void {
  firstSendRestores.set(composerTargetKey(target), restore);
}

export function paddockSendRefused(error: PaddockError | PaddockConnectionError | null): boolean {
  return (
    PaddockError.is(error) &&
    error.status < 500 &&
    !(error.code === "conflict" && error.reason === "request_in_progress")
  );
}

function takeFirstSendRestore(targetKey: string | null): (() => void) | null {
  if (targetKey === null) return null;
  const restore = firstSendRestores.get(targetKey) ?? null;
  firstSendRestores.delete(targetKey);
  return restore;
}

export function sendPaddockText(composer: Composer, text: string): void {
  for (let index = composer.attachments.length - 1; index >= 0; index -= 1) {
    composer.removeAttachment(index);
  }
  composer.setText(text);
  composer.send();
}

export interface PaddockComposers {
  readonly composer: Composer;
  readonly threadComposer: Composer;
  readonly startsSession: boolean;
  readonly clearSending: boolean;
}

export function usePaddockComposer(input: {
  readonly agentId: string;
  readonly draftId: DraftId | null;
  /** Null where the view takes no messages, which leaves the session's staged files alone. */
  readonly draftTarget: ComposerThreadTarget | null;
  readonly newSession: PaddockNewSession;
  readonly clearing: Session | null;
  readonly onClearedSessionCreated: (sessionId: string, clearedFrom: Session) => void;
}): PaddockComposers {
  const { agentId, draftId, draftTarget } = input;
  const [sendingFrom, setSendingFrom] = useState<Session | null>(null);
  const clearing = input.clearing ?? sendingFrom;
  const targetKey = draftTarget === null ? null : composerTargetKey(draftTarget);
  const draftSession: NewSession | undefined =
    draftId === null
      ? undefined
      : {
          agentId,
          session: input.newSession,
          onSessionCreated: (sessionId) => {
            takeFirstSendRestore(targetKey);
            const store = useComposerDraftStore.getState();
            store.markDraftThreadPromoting(
              draftId,
              scopeThreadRef(EnvironmentId.make(agentId), ThreadId.make(sessionId)),
            );
            store.finalizePromotedDraftThread(draftId);
          },
        };
  const clearedSession: NewSession | undefined =
    clearing === null
      ? undefined
      : {
          agentId,
          session: clearedSessionRequest(clearing),
          onSessionCreated: (sessionId) => {
            takeFirstSendRestore(targetKey);
            input.onClearedSessionCreated(sessionId, clearing);
          },
        };
  const threadComposer = useComposer(draftSession);
  const clearedComposer = useComposer(clearedSession ?? draftSession);
  const composer = clearedSession === undefined ? threadComposer : clearedComposer;
  const startsSession = draftSession !== undefined || clearedSession !== undefined;
  const clearSending = clearedSession !== undefined && clearedComposer.pending.length > 0;
  const nextSendingFrom = clearSending ? clearing : null;
  if (nextSendingFrom !== sendingFrom) setSendingFrom(nextSendingFrom);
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a first send the SDK did not start leaves its text staged and nothing pending, so the draft gets it back
  useEffect(() => {
    if (!startsSession || composer.pending.length > 0 || composer.text === "") return;
    const restore = takeFirstSendRestore(targetKey);
    if (restore === null) return;
    composer.setText("");
    restore();
  }, [composer, startsSession, targetKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the SDK stops an unsettled first send when a draft's composer goes, so the draft gets that send back
  useEffect(() => {
    if (draftId === null) return;
    return () => takeFirstSendRestore(targetKey)?.();
  }, [draftId, targetKey]);
  return { composer, threadComposer, startsSession, clearSending };
}

function sendingComposers(
  composer: Composer | null,
  threadComposer: Composer | null,
): ReadonlyArray<Composer> {
  if (composer === null || threadComposer === null) return [];
  return composer === threadComposer ? [composer] : [threadComposer, composer];
}

/** The session's sends not yet in its timeline, or none where `composers` is null (a child thread). */
export function usePaddockPendingMessages(
  composers: PaddockComposers | null,
  draftTarget: ComposerThreadTarget | null,
  agentId: EnvironmentId,
  cwd: string,
): ReadonlyArray<ChatMessage> {
  const [firstSeenAt] = useState(() => new Map<string, string>());
  const failureToasts = useRef(new Map<string, ToastId>());
  const restoredFirstSends = useRef(new Set<string>());
  const composer = composers?.composer ?? null;
  const threadComposer = composers?.threadComposer ?? null;
  const startsSession = composers?.startsSession === true;
  const targetKey = draftTarget === null ? null : composerTargetKey(draftTarget);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- raises one toast per failed send and closes it once the send is no longer failed; a refused first send goes back to the draft instead, outside render
  useEffect(() => {
    const entries = sendingComposers(composer, threadComposer).flatMap((source) =>
      source.pending.map((input) => ({ source, input })),
    );
    const failed = new Set(
      entries.flatMap(({ input }) => (input.state === "failed" ? [input.messageId] : [])),
    );
    for (const [messageId, toastId] of failureToasts.current) {
      if (failed.has(messageId)) continue;
      failureToasts.current.delete(messageId);
      toastManager.close(toastId);
    }
    for (const { source, input } of entries) {
      const { messageId } = input;
      if (input.state !== "failed" || failureToasts.current.has(messageId)) continue;
      if (restoredFirstSends.current.has(messageId)) continue;
      const description =
        reportSandboxWakeFailure(agentId, input.error) ??
        paddockSendFailureMessage(input.error, cwd) ??
        m(msg("Failed to send message."));
      const firstSend = startsSession && source === composer;
      if (firstSend && paddockSendRefused(input.error)) {
        restoredFirstSends.current.add(messageId);
        takeFirstSendRestore(targetKey)?.();
        source.discard(messageId);
        toastManager.add(
          stackedThreadToast({ type: "error", title: m(msg("Message not sent")), description }),
        );
        continue;
      }
      const toastId = toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Message not sent")),
          description,
          timeout: 0,
          actionProps: {
            children: m(msg("Retry")),
            onClick: () => {
              failureToasts.current.delete(messageId);
              toastManager.close(toastId);
              source.retry(messageId);
            },
          },
          data: {
            onClose: () => {
              if (firstSend) takeFirstSendRestore(targetKey);
              source.discard(messageId);
            },
          },
        }),
      );
      failureToasts.current.set(messageId, toastId);
    }
    const pendingIds = new Set(entries.map(({ input }) => input.messageId));
    for (const messageId of firstSeenAt.keys()) {
      if (!pendingIds.has(messageId)) firstSeenAt.delete(messageId);
    }
  }, [composer, threadComposer, startsSession, targetKey, firstSeenAt, agentId, cwd]);
  const pending = sendingComposers(composer, threadComposer).flatMap((source) => source.pending);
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
