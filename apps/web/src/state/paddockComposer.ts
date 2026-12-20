import { useAtomValue } from "@effect/atom-react";
import type { CreateSessionRequest } from "@paddockai/client";
import {
  type AttachmentProblem,
  type Composer,
  type Connection,
  useComposer,
} from "@paddockai/react";
import { uniqueAttachmentNames } from "@t3tools/client-runtime/attachment-names";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  PADDOCK_SEND_FAILURE_COPY,
  paddockSendRefused,
} from "@t3tools/client-runtime/paddock-sessions";
import {
  paddockMessageView,
  paddockSendFailureMessage,
} from "@t3tools/client-runtime/paddock-timeline";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { stackedThreadToast } from "../components/ui/toastHelpers";
import { toastManager } from "../components/ui/toast";

type ToastId = ReturnType<typeof toastManager.add>;
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  type DraftId,
  beginBackgroundDraftSubmissionByRef,
  composerTargetKey,
  finalizePromotedDraftThreadByRef,
  useComposerDraftStore,
} from "../composerDraftStore";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { ChatMessage } from "../types";
import { agentScopeAtom } from "./agents";
import { usePaddockThread } from "./paddockThread";
import { paddockThreadCommands } from "./paddockThreadCommands";
import { reportSandboxWakeFailure } from "./sandboxActivity";

const NO_IMAGES: ReadonlyArray<ComposerImageAttachment> = [];
const NO_FILES: ReadonlyArray<ComposerFileAttachment> = [];
const NO_PENDING: Composer["pending"] = [];
const NO_ACTION = () => {};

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

export type PaddockSendRefusal = "first-send-pending" | "first-send-failed" | "deleted";

export function paddockSendRefusal(input: {
  /** The send that creates the session, while it is out: still sending, or failed with its outcome unknown. */
  readonly firstSend: "sending" | "failed" | null;
  readonly connection: Connection | null;
}): PaddockSendRefusal | null {
  if (input.firstSend === "sending") return "first-send-pending";
  if (input.firstSend === "failed") return "first-send-failed";
  if (input.connection === "deleted") return "deleted";
  return null;
}

/** The toast of a failed send to the agent: refused, or an outcome that is not known. */
export function paddockSendFailureNotice(
  agentId: EnvironmentId,
  error: unknown,
  cwd: string,
): { readonly title: string; readonly description: string } {
  const wake = reportSandboxWakeFailure(agentId, error);
  if (!paddockSendRefused(error)) {
    return {
      title: m(PADDOCK_SEND_FAILURE_COPY.unknownTitle),
      description: wake ?? m(PADDOCK_SEND_FAILURE_COPY.unknownDescription),
    };
  }
  return {
    title: m(PADDOCK_SEND_FAILURE_COPY.refusedTitle),
    description:
      wake ??
      paddockSendFailureMessage(error instanceof Error ? error : null, cwd) ??
      m(msg("Failed to send message.")),
  };
}

export function paddockPendingMessage(input: {
  readonly messageId: string;
  readonly text: string;
  readonly metadata: Readonly<Record<string, unknown>> | null | undefined;
  readonly createdAt: string;
}): ChatMessage {
  return {
    id: MessageId.make(input.messageId),
    role: "user",
    ...paddockMessageView(input.text, input.metadata),
    runId: null,
    streaming: false,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };
}

const firstSendRestores = new Map<string, () => void>();

export function holdPaddockFirstSend(target: ComposerThreadTarget, restore: () => void): void {
  firstSendRestores.set(composerTargetKey(target), restore);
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

function linkCreatedSession(agentId: string, sessionId: string, url: string): void {
  void runAtomCommand(appAtomRegistry, paddockThreadCommands.linkPullRequest, {
    environmentId: EnvironmentId.make(agentId),
    input: { threadId: ThreadId.make(sessionId), url },
  }).then((result) => {
    if (result._tag !== "Failure") return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Unable to update the thread pull request")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      }),
    );
  });
}

export function usePaddockComposer(input: {
  readonly agentId: string;
  readonly draftId: DraftId | null;
  /** Null where the view takes no messages, which leaves the session's staged files alone. */
  readonly draftTarget: ComposerThreadTarget | null;
  readonly newSession: PaddockNewSession;
  /** The pull request the new session links once it exists, linked at that time. */
  readonly linkPullRequestUrl: string | null;
}): Composer {
  const { agentId, draftId, draftTarget } = input;
  const targetKey = draftTarget === null ? null : composerTargetKey(draftTarget);
  const createdSession = useComposerDraftStore((store) =>
    draftId === null ? null : (store.getDraftSession(draftId)?.promotedTo ?? null),
  );
  const sessionLoaded = usePaddockThread() !== null;
  const scope = useAtomValue(agentScopeAtom(EnvironmentId.make(agentId)));
  const composer = useComposer(
    draftId === null || createdSession !== null
      ? undefined
      : {
          agentId,
          session: input.newSession,
          onSessionCreated: (sessionId) => {
            if (scope === null || scope.signal.aborted) return;
            scope.sessions.add(sessionId);
            takeFirstSendRestore(targetKey);
            const ref = scopeThreadRef(EnvironmentId.make(agentId), ThreadId.make(sessionId));
            beginBackgroundDraftSubmissionByRef(ref);
            useComposerDraftStore.getState().markDraftThreadPromoting(draftId, ref);
            if (input.linkPullRequestUrl !== null) {
              linkCreatedSession(agentId, sessionId, input.linkPullRequestUrl);
            }
          },
        },
  );
  const startsSession = draftId !== null && createdSession === null;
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a sent draft becomes its thread once its session's first load arrives, before paint, or as soon as its view goes
  useLayoutEffect(() => {
    if (createdSession === null) return;
    const finalize = () => finalizePromotedDraftThreadByRef(createdSession);
    if (sessionLoaded) finalize();
    return finalize;
  }, [createdSession, sessionLoaded]);
  return composer;
}

/**
 * The session's sends not yet in its timeline, or none where `composer` is null (a child thread).
 * With `firstSendTarget`, the composer is a draft's: Paddock refusing its first send puts the
 * draft back instead of offering a retry.
 */
export function usePaddockPendingMessages(
  composer: Composer | null,
  firstSendTarget: ComposerThreadTarget | null,
  agentId: EnvironmentId,
  cwd: string,
): ReadonlyArray<ChatMessage> {
  const [firstSeenAt] = useState(() => new Map<string, string>());
  const failureToasts = useRef(new Map<string, ToastId>());
  const restoredFirstSends = useRef(new Set<string>());
  const pending = composer?.pending ?? NO_PENDING;
  const retry = composer?.retry ?? NO_ACTION;
  const discard = composer?.discard ?? NO_ACTION;
  const targetKey = firstSendTarget === null ? null : composerTargetKey(firstSendTarget);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- raises one toast per failed send and closes it once the send is no longer failed; a refused first send goes back to the draft instead, outside render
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
      if (restoredFirstSends.current.has(messageId)) continue;
      const notice = paddockSendFailureNotice(agentId, input.error, cwd);
      if (targetKey !== null && paddockSendRefused(input.error)) {
        restoredFirstSends.current.add(messageId);
        takeFirstSendRestore(targetKey)?.();
        discard(messageId);
        toastManager.add(stackedThreadToast({ type: "error", ...notice }));
        continue;
      }
      const toastId = toastManager.add(
        stackedThreadToast({
          type: "error",
          ...notice,
          timeout: 0,
          actionProps: {
            children: m(msg("Retry")),
            onClick: () => {
              failureToasts.current.delete(messageId);
              toastManager.close(toastId);
              retry(messageId);
            },
          },
          data: {
            onClose: () => {
              takeFirstSendRestore(targetKey);
              discard(messageId);
            },
          },
        }),
      );
      failureToasts.current.set(messageId, toastId);
    }
    const pendingIds = new Set(pending.map((input) => input.messageId));
    for (const messageId of firstSeenAt.keys()) {
      if (!pendingIds.has(messageId)) firstSeenAt.delete(messageId);
    }
  }, [pending, retry, discard, targetKey, firstSeenAt, agentId, cwd]);
  return pending.map((input) => {
    let createdAt = firstSeenAt.get(input.messageId);
    if (createdAt === undefined) {
      createdAt = new Date().toISOString();
      firstSeenAt.set(input.messageId, createdAt);
    }
    return paddockPendingMessage({
      messageId: input.messageId,
      text: input.text,
      metadata: input.metadata,
      createdAt,
    });
  });
}
