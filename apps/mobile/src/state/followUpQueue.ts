import { useAtomValue } from "@effect/atom-react";
import type { AttachmentInput } from "@paddockai/client";
import {
  createPadcodeFollowUpQueues,
  type FollowUpQueue,
  queuedAttachmentIndex,
  queuedChatAttachments,
} from "@t3tools/client-runtime/padcode-follow-up-queue";
import { paddockMessageView } from "@t3tools/client-runtime/paddock-timeline";
import type { QueuedRunStatus } from "@t3tools/client-runtime/queued-run-edit";
import type { QueuedAttachmentUpload } from "@t3tools/padcode-api/contract/queue";
import { type ChatAttachment, MessageId, RunId } from "@t3tools/contracts";
import * as Base64 from "effect/encoding/Base64";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react-native";
import { useEffect, useState } from "react";

import {
  appendQueuedMessage,
  authorizationHeaders,
  deleteQueuedMessage,
  fetchQueuedAttachment,
  fetchQueues,
  padcodeBearerToken,
  queuedAttachmentUrl,
  replaceQueuedMessage,
  resumeQueue,
  sendQueuedMessageNow,
} from "../padcodeApi";
import { m } from "../i18n/messages";
import { downloadAttachmentForPreview } from "../lib/attachmentDownload";
import { agentScopeFor, subscribeServerEvents } from "./agents";
import { appAtomRegistry } from "./atom-registry";
import { composerAccount } from "./composerAccount";
import { beginQueuedRunEdit, type QueuedRunEdit } from "./queued-run-edit";

const followUpQueues = createPadcodeFollowUpQueues({
  registry: appAtomRegistry,
  label: "mobile",
  fetchQueues,
  subscribe: ({ onChange, onLoad }) =>
    subscribeServerEvents({
      onEvent: (event) => {
        if (event.type === "queue.changed") onChange(event.queue);
      },
      onLoad,
    }),
});

export const { sessionQueueAtom, startFollowUpQueueSync } = followUpQueues;

export function useFollowUpQueue(sessionId: string): FollowUpQueue {
  return useAtomValue(sessionQueueAtom(sessionId));
}

export function getFollowUpQueue(sessionId: string): FollowUpQueue {
  return appAtomRegistry.get(sessionQueueAtom(sessionId));
}

/** The files of a follow-up as the Padcode API takes them: base64, read from bytes or a Blob. */
export async function queuedAttachmentUploads(
  files: ReadonlyArray<AttachmentInput>,
): Promise<QueuedAttachmentUpload[]> {
  return Promise.all(
    files.map(async (file) => ({
      name: file.name,
      mediaType: file.mediaType ?? "application/octet-stream",
      data:
        file.data instanceof Uint8Array
          ? Base64.encode(file.data)
          : await blobBase64(file.name, file.data),
    })),
  );
}

function blobBase64(name: string, blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : "";
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () =>
      reject(new Error(m(msg`Could not read '${{ name }}'.`), { cause: reader.error }));
    reader.readAsDataURL(blob);
  });
}

/** Queues a follow-up on the Padcode API; the server sends it when the running turn ends. */
export async function queueFollowUp(
  sessionId: string,
  text: string,
  files: ReadonlyArray<AttachmentInput>,
  metadata?: Record<string, unknown>,
): Promise<MessageId> {
  const owner = composerAccount();
  const scope = agentScopeFor({ sessionId });
  const attachments = await queuedAttachmentUploads(files);
  if (!owner || owner !== composerAccount() || !scope || scope.signal.aborted)
    throw new Error(m(msg("Message not sent")));
  const { messageId, queue } = await appendQueuedMessage(sessionId, {
    text,
    ...(metadata === undefined ? {} : { metadata }),
    ...(attachments.length > 0 ? { attachments } : {}),
  });
  if (owner === composerAccount() && !scope.signal.aborted) followUpQueues.applyQueue(queue);
  return MessageId.make(messageId);
}

export async function replaceFollowUp(
  sessionId: string,
  messageId: string,
  text: string,
  metadata: Readonly<Record<string, unknown>>,
  files: ReadonlyArray<AttachmentInput>,
  ifUpdatedAt?: string,
): Promise<FollowUpQueue> {
  const owner = composerAccount();
  const scope = agentScopeFor({ sessionId });
  const attachments = await queuedAttachmentUploads(files);
  if (!owner || owner !== composerAccount() || !scope || scope.signal.aborted)
    throw new Error(m(msg("Message not sent")));
  const queue = await replaceQueuedMessage(sessionId, messageId, {
    text,
    metadata,
    attachments,
    ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }),
  });
  if (owner === composerAccount() && !scope.signal.aborted) followUpQueues.applyQueue(queue);
  return queue;
}

export async function removeFollowUp(sessionId: string, messageId: string): Promise<FollowUpQueue> {
  return followUpQueues.updateQueue(deleteQueuedMessage(sessionId, messageId));
}

export async function sendFollowUpNow(
  sessionId: string,
  messageId: string,
): Promise<FollowUpQueue> {
  return followUpQueues.updateQueue(sendQueuedMessageNow(sessionId, messageId));
}

/** `afterSend` follows a steer the user just sent: the queue continues after that turn. */
export async function resumeFollowUpQueue(
  sessionId: string,
  options?: { readonly afterSend: true },
): Promise<FollowUpQueue> {
  return followUpQueues.updateQueue(resumeQueue(sessionId, options));
}

/** The kept attachments of an edit, read back from the server as they were queued. */
export function readQueuedEditAttachments(
  sessionId: string,
  messageId: string,
  attachments: ReadonlyArray<ChatAttachment>,
): Promise<AttachmentInput[]> {
  return Promise.all(
    attachments.map(async (attachment) => ({
      name: attachment.name,
      ...(await fetchQueuedAttachment(sessionId, messageId, queuedAttachmentIndex(attachment.id))),
    })),
  );
}

function queuedAttachmentRequest(sessionId: string, messageId: string, index: number) {
  return {
    url: queuedAttachmentUrl(sessionId, messageId, index),
    headers: authorizationHeaders(padcodeBearerToken()),
  };
}

export function queuedAttachmentImageSource(
  sessionId: string,
  messageId: string,
  index: number,
  updatedAt: string,
) {
  const { url, headers } = queuedAttachmentRequest(sessionId, messageId, index);
  const scope = agentScopeFor({ sessionId });
  return { uri: url, cacheKey: `${scope?.userId ?? ""}:${url}@${updatedAt}`, headers };
}

export type QueuedAttachmentImageSource = ReturnType<typeof queuedAttachmentImageSource>;

type QueuedAttachmentFile = Pick<ChatAttachment, "id" | "name" | "mimeType">;

/**
 * A queued attachment as a local file for a viewer, a player or the share sheet, read from the
 * URL its image source reads; `release` deletes the file.
 */
export async function openQueuedAttachment(
  sessionId: string,
  messageId: string,
  attachment: QueuedAttachmentFile,
  signal: AbortSignal,
): Promise<{ readonly url: string; readonly release: () => void } | null> {
  const scope = agentScopeFor({ sessionId });
  if (scope === null) return null;
  const file = await downloadAttachmentForPreview({
    ...queuedAttachmentRequest(sessionId, messageId, queuedAttachmentIndex(attachment.id)),
    attachment,
    signal: AbortSignal.any([signal, scope.signal]),
  });
  if (scope.signal.aborted) {
    file?.dispose();
    return null;
  }
  return file === null ? null : { url: file.uri, release: file.dispose };
}

/** Holds the file it opened last, until it opens another or is disposed. */
export function createQueuedAttachmentOpener() {
  let current: { readonly abort: AbortController; release: (() => void) | null } | null = null;
  const dispose = () => {
    current?.abort.abort();
    current?.release?.();
    current = null;
  };
  const open = async (
    sessionId: string,
    messageId: string,
    attachment: QueuedAttachmentFile,
  ): Promise<string | null> => {
    dispose();
    const slot = { abort: new AbortController(), release: null as (() => void) | null };
    current = slot;
    try {
      const lease = await openQueuedAttachment(sessionId, messageId, attachment, slot.abort.signal);
      if (current !== slot || lease === null) {
        lease?.release();
        return null;
      }
      slot.release = lease.release;
      return lease.url;
    } catch (cause) {
      if (current !== slot) return null;
      current = null;
      throw cause;
    }
  };
  return { open, dispose };
}

/** One queued attachment file at a time for this component, let go when it opens another or goes away. */
export function useQueuedAttachmentOpener() {
  const [opener] = useState(createQueuedAttachmentOpener);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets go of this component's file when it goes away
  useEffect(() => () => opener.dispose(), [opener]);
  return opener.open;
}

/** A queued attachment's local file while this component shows it; a new revision reads it again. */
export function useQueuedAttachmentFile(
  queued: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly updatedAt: string;
    readonly attachment: QueuedAttachmentFile;
  } | null,
): { readonly uri: string | null; readonly error: Error | null } {
  const open = useQueuedAttachmentOpener();
  const key =
    queued === null
      ? null
      : JSON.stringify([
          queued.sessionId,
          queued.messageId,
          queued.updatedAt,
          queued.attachment.id,
        ]);
  const [file, setFile] = useState<{
    readonly key: string;
    readonly uri: string | null;
    readonly error: Error | null;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the queued file once per revision and holds it while shown
  useEffect(() => {
    if (queued === null || key === null) return;
    let current = true;
    open(queued.sessionId, queued.messageId, queued.attachment).then(
      (uri) => {
        if (current) setFile({ key, uri, error: null });
      },
      (error: unknown) => {
        if (current) {
          setFile({
            key,
            uri: null,
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      },
    );
    return () => {
      current = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the key names the file; a new revision reads it again
  }, [key]);
  return file !== null && file.key === key ? file : { uri: null, error: null };
}

const queuedRunsAtom = Atom.family((sessionId: string) =>
  Atom.make((get): ReadonlyArray<QueuedRunStatus> =>
    get(sessionQueueAtom(sessionId)).messages.map((message) => ({
      id: RunId.make(message.messageId),
      status: message.sending ? "sending" : "queued",
    })),
  ).pipe(Atom.withLabel(`mobile-follow-up-queue-runs:${sessionId}`)),
);

/**
 * Opens a queued follow-up in the thread's composer. The edit's run id is the queued message id;
 * the edit ends when the message leaves the queue. False when the message is not queued here.
 */
export function beginFollowUpEdit(
  threadKey: string,
  sessionId: string,
  messageId: string,
): boolean {
  const message = getFollowUpQueue(sessionId).messages.find(
    (candidate) => candidate.messageId === messageId,
  );
  if (message === undefined || message.sending) return false;
  const written = paddockMessageView(message.text, message.metadata);
  const edit: QueuedRunEdit = {
    runId: RunId.make(message.messageId),
    messageId: MessageId.make(message.messageId),
    originalText: written.text,
    updatedAt: message.updatedAt,
    existingAttachments: queuedChatAttachments(message),
    ...(written.context ? { context: written.context } : {}),
  };
  beginQueuedRunEdit(threadKey, edit, queuedRunsAtom(sessionId));
  return true;
}
