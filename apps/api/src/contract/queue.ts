import * as Schema from "effect/Schema";

import { SessionId } from "./readState.ts";

/** A Paddock message id: `msg_` and a ULID. A queued message keeps it when Padcode sends it. */
export const QueuedMessageId = Schema.String.check(
  Schema.isPattern(/^msg_[0-9a-hjkmnp-tv-z]{26}$/),
);

export const QUEUE_MAX_MESSAGES = 50;
export const QUEUE_MAX_TEXT = 200_000;
export const QUEUE_MAX_ATTACHMENTS = 10;
export const QUEUE_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const QUEUE_MAX_ATTACHMENTS_BYTES = 32 * 1024 * 1024;

export const QueuedAttachment = Schema.Struct({
  name: Schema.String,
  mediaType: Schema.String,
  size: Schema.Int,
});
export type QueuedAttachment = typeof QueuedAttachment.Type;

/** A follow-up the user queued; Padcode sends it as a turn of its own. `sending` while it is. */
export const QueuedMessage = Schema.Struct({
  messageId: QueuedMessageId,
  text: Schema.String,
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  attachments: Schema.Array(QueuedAttachment),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  sending: Schema.Boolean,
});
export type QueuedMessage = typeof QueuedMessage.Type;

/**
 * One session's follow-up queue in send order; the server sends the next message as each turn ends.
 * A turn ending other than completed (stop, failure) holds it until `POST .../resume` or a new
 * message from the user. `revision` grows with every change: keep the higher one.
 */
export const SessionQueue = Schema.Struct({
  sessionId: SessionId,
  revision: Schema.Int,
  held: Schema.Boolean,
  messages: Schema.Array(QueuedMessage),
});
export type SessionQueue = typeof SessionQueue.Type;

const AttachmentName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(255),
  Schema.makeFilter((name: string) => !name.includes("/") && !name.includes("\0")),
  Schema.makeFilter((name: string) => name !== "." && name !== ".."),
);

const MediaType = Schema.String.check(
  Schema.isPattern(/^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/),
);

/** An attachment as the client uploads it: the bytes base64-encoded. */
export const QueuedAttachmentUpload = Schema.Struct({
  name: AttachmentName,
  mediaType: MediaType,
  data: Schema.String,
});
export type QueuedAttachmentUpload = typeof QueuedAttachmentUpload.Type;

/**
 * Body of `POST /queue/:sessionId/messages` (append) and, with `ifUpdatedAt`, of
 * `PUT /queue/:sessionId/messages/:id` (replace text, metadata and attachments). Limits match Paddock's send: at most 10 attachments,
 * each at most 20 MiB, 32 MiB together, no two of one name. Appending is a message from the user:
 * it resumes a held queue.
 */
export const QueueMessageInput = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(QUEUE_MAX_TEXT)),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  attachments: Schema.optionalKey(
    Schema.Array(QueuedAttachmentUpload).check(Schema.isMaxLength(QUEUE_MAX_ATTACHMENTS)),
  ),
});
export type QueueMessageInput = typeof QueueMessageInput.Type;

/** Body of `PUT /queue/:sessionId/messages/:id`: refused with 409 when the message changed since `ifUpdatedAt`. */
export const QueueMessageEdit = Schema.Struct({
  ...QueueMessageInput.fields,
  ifUpdatedAt: Schema.optionalKey(Schema.String),
});
export type QueueMessageEdit = typeof QueueMessageEdit.Type;

/** Body of `PUT /queue/:sessionId/order`: every queued message id, in the new order. */
export const QueueOrder = Schema.Struct({
  messageIds: Schema.Array(QueuedMessageId).check(Schema.isMaxLength(QUEUE_MAX_MESSAGES)),
});
export type QueueOrder = typeof QueueOrder.Type;

/** Body of `POST /queue/:sessionId/resume`, optional: `afterSend` after the client sent a message itself, so the queue continues after that message's turn. */
export const QueueResume = Schema.Struct({
  afterSend: Schema.optionalKey(Schema.Boolean),
});
export type QueueResume = typeof QueueResume.Type;
