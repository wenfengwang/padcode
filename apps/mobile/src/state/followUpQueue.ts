import { useAtomValue } from "@effect/atom-react";
import type { AttachmentInput } from "@paddockai/client";
import {
  createPadcodeFollowUpQueues,
  type FollowUpQueue,
  type QueuedFollowUp,
} from "@t3tools/client-runtime/padcode-follow-up-queue";
import { paddockMessageView } from "@t3tools/client-runtime/paddock-timeline";
import type { QueuedRunStatus } from "@t3tools/client-runtime/queued-run-edit";
import type { QueuedAttachmentUpload } from "@t3tools/padcode-api/contract/queue";
import { type ChatAttachment, MessageId, RunId } from "@t3tools/contracts";
import * as Base64 from "effect/encoding/Base64";
import { Atom } from "effect/reactivity";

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
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "./atom-registry";
import { beginQueuedRunEdit, type QueuedRunEdit } from "./queued-run-edit";

const followUpQueues = createPadcodeFollowUpQueues({
  registry: appAtomRegistry,
  label: "mobile",
  fetchQueues,
  subscribe: ({ onChange, onLoad }) =>
    subscribePadcodeEvents({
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

const applied = (queue: FollowUpQueue): FollowUpQueue => {
  followUpQueues.applyQueue(queue);
  return queue;
};

export async function queuedAttachmentUploads(
  files: ReadonlyArray<AttachmentInput>,
): Promise<QueuedAttachmentUpload[]> {
  return Promise.all(
    files.map(async (file) => ({
      name: file.name,
      mediaType: file.mediaType ?? "application/octet-stream",
      data: Base64.encode(
        file.data instanceof Uint8Array ? file.data : new Uint8Array(await file.data.arrayBuffer()),
      ),
    })),
  );
}

/** Queues a follow-up on the Padcode API; the server sends it when the running turn ends. */
export async function queueFollowUp(
  sessionId: string,
  text: string,
  files: ReadonlyArray<AttachmentInput>,
  metadata?: Record<string, unknown>,
): Promise<MessageId> {
  const attachments = await queuedAttachmentUploads(files);
  const { messageId, queue } = await appendQueuedMessage(sessionId, {
    text,
    ...(metadata === undefined ? {} : { metadata }),
    ...(attachments.length > 0 ? { attachments } : {}),
  });
  applied(queue);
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
  const attachments = await queuedAttachmentUploads(files);
  return applied(
    await replaceQueuedMessage(sessionId, messageId, {
      text,
      metadata,
      attachments,
      ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }),
    }),
  );
}

export async function removeFollowUp(sessionId: string, messageId: string): Promise<FollowUpQueue> {
  return applied(await deleteQueuedMessage(sessionId, messageId));
}

export async function sendFollowUpNow(
  sessionId: string,
  messageId: string,
): Promise<FollowUpQueue> {
  return applied(await sendQueuedMessageNow(sessionId, messageId));
}

/** `afterSend` follows a steer the user just sent: the queue continues after that turn. */
export async function resumeFollowUpQueue(
  sessionId: string,
  options?: { readonly afterSend: true },
): Promise<FollowUpQueue> {
  return applied(await resumeQueue(sessionId, options));
}

const QUEUED_ATTACHMENT_ID_PREFIX = "queued-";

/** Where an edit's attachment sits in its queued message. */
export const queuedEditAttachmentIndex = (attachmentId: string) =>
  Number(attachmentId.slice(QUEUED_ATTACHMENT_ID_PREFIX.length));

/** A queued message's attachments as an edit shows them; each id names its index on the server. */
export function queuedEditAttachments(message: QueuedFollowUp): ReadonlyArray<ChatAttachment> {
  return message.attachments.map((attachment, index) => ({
    type: attachment.mediaType.startsWith("image/") ? "image" : "file",
    id: `${QUEUED_ATTACHMENT_ID_PREFIX}${String(index)}`,
    name: attachment.name,
    mimeType: attachment.mediaType,
    sizeBytes: attachment.size,
  }));
}

/** The kept attachments of an edit, read back from the server so the save can send them again. */
export function readQueuedEditAttachments(
  sessionId: string,
  messageId: string,
  attachments: ReadonlyArray<ChatAttachment>,
): Promise<AttachmentInput[]> {
  return Promise.all(
    attachments.map(async (attachment) => ({
      name: attachment.name,
      mediaType: attachment.mimeType,
      data: await fetchQueuedAttachment(
        sessionId,
        messageId,
        queuedEditAttachmentIndex(attachment.id),
      ),
    })),
  );
}

/**
 * A queued message's image as an image source: its copy on the Padcode API, cached per revision
 * of the message, since saving an edit renumbers the files.
 */
export function queuedAttachmentImageSource(
  sessionId: string,
  messageId: string,
  index: number,
  updatedAt: string,
) {
  const uri = queuedAttachmentUrl(sessionId, messageId, index);
  return {
    uri,
    cacheKey: `${uri}@${updatedAt}`,
    headers: authorizationHeaders(padcodeBearerToken()),
  };
}

export type QueuedAttachmentImageSource = ReturnType<typeof queuedAttachmentImageSource>;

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
    existingAttachments: queuedEditAttachments(message),
    ...(written.context ? { context: written.context } : {}),
  };
  beginQueuedRunEdit(threadKey, edit, queuedRunsAtom(sessionId));
  return true;
}
