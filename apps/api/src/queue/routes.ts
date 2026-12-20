// @effect-diagnostics nodeBuiltinImport:off
import * as NodeBuffer from "node:buffer";

import { newMessageId } from "@paddockai/server";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "../auth.ts";
import {
  QUEUE_MAX_ATTACHMENT_BYTES,
  QUEUE_MAX_ATTACHMENTS_BYTES,
  QUEUE_MAX_MESSAGES,
  QueuedMessageId,
  QueueMessageEdit,
  QueueMessageInput,
  QueueOrder,
  QueueResume,
} from "../contract/queue.ts";
import { SessionId } from "../contract/readState.ts";
import { ApiError } from "../http.ts";
import { notFound } from "../paddock.ts";
import { sessionAccess } from "../servers.ts";
import * as UserMessages from "../streams/userMessages.ts";
import * as Queue from "./queue.ts";

const MAX_BODY_BYTES = 48 * 1024 * 1024;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeResume = Schema.decodeEffect(Schema.fromJsonString(QueueResume));
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const noStore = { "cache-control": "no-store" };
const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: noStore });

const isSessionId = Schema.is(SessionId);
const isMessageId = Schema.is(QueuedMessageId);

const invalid = (code: string, message: string) => new ApiError({ status: 400, code, message });

const notQueued = new ApiError({
  status: 404,
  code: "queued_message_not_found",
  message: "That message is no longer queued",
});

const queueChanged = new ApiError({
  status: 409,
  code: "queue_changed",
  message: "The queue changed; reload it and try again",
});

const sending = new ApiError({
  status: 409,
  code: "queued_message_sending",
  message: "That message is being sent",
});

const sessionParam = Effect.gen(function* () {
  const { sessionId } = yield* HttpRouter.params;
  if (!isSessionId(sessionId)) return yield* invalid("invalid_session_id", "Not a session id");
  return sessionId;
});

const messageParams = Effect.gen(function* () {
  const sessionId = yield* sessionParam;
  const { messageId } = yield* HttpRouter.params;
  if (!isMessageId(messageId)) return yield* notQueued;
  return { sessionId, messageId };
});

interface Upload {
  readonly text: string;
  readonly metadata: string;
  readonly attachments: ReadonlyArray<{ name: string; mediaType: string; data: NodeBuffer.Buffer }>;
}

const readInput = Effect.fn("Queue.readInput")(function* (
  schema: typeof QueueMessageInput | typeof QueueMessageEdit,
) {
  const input: QueueMessageEdit = yield* HttpServerRequest.schemaBodyJson(schema, {
    onExcessProperty: "error",
  }).pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.mapError(() =>
      invalid(
        "invalid_queued_message",
        "Expected {text, metadata?, attachments?: [{name, mediaType, data: base64}]} under 48 MiB",
      ),
    ),
  );
  let total = 0;
  const attachments = [];
  const names = new Set<string>();
  for (const attachment of input.attachments ?? []) {
    if (names.has(attachment.name)) {
      return yield* invalid("invalid_attachment", `Two attachments are named ${attachment.name}`);
    }
    names.add(attachment.name);
    if (!BASE64.test(attachment.data)) {
      return yield* invalid("invalid_attachment", `Attachment ${attachment.name} is not base64`);
    }
    const data = NodeBuffer.Buffer.from(attachment.data, "base64");
    if (data.length > QUEUE_MAX_ATTACHMENT_BYTES) {
      return yield* new ApiError({
        status: 413,
        code: "payload_too_large",
        message: `Attachment ${attachment.name} is over 20 MiB`,
      });
    }
    total += data.length;
    attachments.push({ name: attachment.name, mediaType: attachment.mediaType, data });
  }
  if (total > QUEUE_MAX_ATTACHMENTS_BYTES) {
    return yield* new ApiError({
      status: 413,
      code: "payload_too_large",
      message: "The attachments are over 32 MiB together",
    });
  }
  if (input.text.trim() === "" && attachments.length === 0) {
    return yield* invalid("empty_queued_message", "A queued message needs text or an attachment");
  }
  const metadata = yield* encodeJson(input.metadata ?? {}).pipe(Effect.orDie);
  return {
    upload: { text: input.text, metadata, attachments } satisfies Upload,
    ifUpdatedAt: input.ifUpdatedAt,
  };
});

const writeAttachments = Effect.fn("Queue.writeAttachments")(function* (
  messageId: string,
  upload: Upload,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM queued_attachments WHERE message_id = ${messageId}`;
  for (const [index, attachment] of upload.attachments.entries()) {
    yield* sql`
        INSERT INTO queued_attachments (message_id, index, name, media_type, data)
        VALUES (${messageId}, ${index}, ${attachment.name}, ${attachment.mediaType}, ${attachment.data})
      `;
  }
});

/** Locks the message for a change; refuses one being sent. */
const lockMessage = Effect.fn("Queue.lockMessage")(function* (
  userId: string,
  sessionId: string,
  messageId: string,
  ifUpdatedAt?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly sending: boolean; readonly updated_at: string }>`
      SELECT COALESCE(claimed_until > now(), false) AS sending,
        to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
      FROM queued_messages
      WHERE message_id = ${messageId} AND user_id = ${userId} AND session_id = ${sessionId}
      FOR UPDATE
    `;
  if (row === undefined) return yield* notQueued;
  if (row.sending) return yield* sending;
  if (ifUpdatedAt !== undefined && ifUpdatedAt !== row.updated_at) return yield* queueChanged;
});

const queueAccess = Effect.fn("Queue.access")(function* (sessionId: string) {
  const user = yield* Auth.CurrentUser;
  const { owner, session, role } = yield* sessionAccess(user.userId, sessionId);
  const turn = session.summary.lastTurn;
  const endedTurn = turn !== null && turn.state !== "running" ? turn.id : null;
  return { user, owner, role, endedTurn };
});

const dispatchAfter = Effect.fn("Queue.dispatchAfter")(function* (
  userId: string,
  sessionId: string,
) {
  if ((yield* Queue.dispatch(userId, sessionId)) === "gone") return yield* notFound;
  return yield* Queue.read(userId, sessionId);
});

const layerList = HttpRouter.add(
  "GET",
  "/queue",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly session_id: string }>`
      SELECT session_id FROM queue_sessions s
      WHERE user_id = ${user.userId} AND (held OR EXISTS (
        SELECT 1 FROM queued_messages m
        WHERE m.user_id = s.user_id AND m.session_id = s.session_id
      ))
      ORDER BY session_id
    `;
    const visible = yield* Effect.filter(
      rows,
      (row) =>
        sessionAccess(user.userId, row.session_id).pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) =>
              error._tag === "ApiError" &&
              (error.status === 404 || error.code === "server_unavailable"),
            () => Effect.succeed(false),
          ),
        ),
      { concurrency: 4 },
    );
    const queues = yield* Effect.forEach(visible, (row) => Queue.read(user.userId, row.session_id));
    return json({ queues });
  }),
);

const layerGet = HttpRouter.add(
  "GET",
  "/queue/:sessionId",
  Effect.gen(function* () {
    const sessionId = yield* sessionParam;
    const { user } = yield* queueAccess(sessionId);
    return json(yield* Queue.read(user.userId, sessionId));
  }),
);

const layerAppend = HttpRouter.add(
  "POST",
  "/queue/:sessionId/messages",
  Effect.gen(function* () {
    const sessionId = yield* sessionParam;
    const { upload } = yield* readInput(QueueMessageInput);
    const { user, owner, role, endedTurn } = yield* queueAccess(sessionId);
    const sql = yield* SqlClient.SqlClient;
    const messageId = newMessageId();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO queue_sessions (user_id, session_id, checked_turn)
          VALUES (${user.userId}, ${sessionId}, ${endedTurn})
          ON CONFLICT (user_id, session_id) DO UPDATE SET held = false,
            checked_turn = COALESCE(EXCLUDED.checked_turn, queue_sessions.checked_turn),
            wake_seq = queue_sessions.wake_seq + 1
        `;
        const [count] = yield* sql<{ readonly n: number; readonly next: string }>`
          SELECT count(*)::int AS n, COALESCE(max(position), 0) + 1 AS next
          FROM queued_messages WHERE user_id = ${user.userId} AND session_id = ${sessionId}
        `;
        if ((count?.n ?? 0) >= QUEUE_MAX_MESSAGES) {
          return yield* new ApiError({
            status: 409,
            code: "queue_full",
            message: `A thread queues at most ${QUEUE_MAX_MESSAGES} messages`,
          });
        }
        yield* sql`
          INSERT INTO queued_messages (message_id, user_id, session_id, position, text, metadata)
          VALUES (${messageId}, ${user.userId}, ${sessionId}, ${count?.next ?? 1},
            ${upload.text}, ${upload.metadata}::jsonb)
        `;
        yield* writeAttachments(messageId, upload);
        return yield* Queue.publish(user.userId, sessionId);
      }),
    );
    if (role === "owner") yield* UserMessages.queuedByUser(owner.paddock, sessionId);
    const settled = yield* dispatchAfter(user.userId, sessionId);
    return json({ messageId, queue: settled }, 201);
  }),
);

const layerEdit = HttpRouter.add(
  "PUT",
  "/queue/:sessionId/messages/:messageId",
  Effect.gen(function* () {
    const { sessionId, messageId } = yield* messageParams;
    const { user } = yield* queueAccess(sessionId);
    const { upload, ifUpdatedAt } = yield* readInput(QueueMessageEdit);
    const sql = yield* SqlClient.SqlClient;
    const queue = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lockMessage(user.userId, sessionId, messageId, ifUpdatedAt);
        yield* sql`
          UPDATE queued_messages
          SET text = ${upload.text}, metadata = ${upload.metadata}::jsonb,
            updated_at = now()
          WHERE message_id = ${messageId}
        `;
        yield* writeAttachments(messageId, upload);
        return yield* Queue.publish(user.userId, sessionId);
      }),
    );
    return json(queue);
  }),
);

const layerDelete = HttpRouter.add(
  "DELETE",
  "/queue/:sessionId/messages/:messageId",
  Effect.gen(function* () {
    const { sessionId, messageId } = yield* messageParams;
    const { user } = yield* queueAccess(sessionId);
    const sql = yield* SqlClient.SqlClient;
    const queue = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* lockMessage(user.userId, sessionId, messageId);
        yield* sql`DELETE FROM queued_messages WHERE message_id = ${messageId}`;
        return yield* Queue.publish(user.userId, sessionId);
      }),
    );
    return json(queue);
  }),
);

const layerAttachment = HttpRouter.add(
  "GET",
  "/queue/:sessionId/messages/:messageId/attachments/:index",
  Effect.gen(function* () {
    const { sessionId, messageId } = yield* messageParams;
    const { user } = yield* queueAccess(sessionId);
    const { index } = yield* HttpRouter.params;
    if (index === undefined || !/^\d{1,2}$/.test(index)) return yield* notQueued;
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly media_type: string; readonly data: Uint8Array }>`
      SELECT a.media_type, a.data FROM queued_attachments a
      JOIN queued_messages m ON m.message_id = a.message_id
      WHERE a.message_id = ${messageId} AND a.index = ${Number(index)}
        AND m.user_id = ${user.userId} AND m.session_id = ${sessionId}
    `;
    if (row === undefined) return yield* notQueued;
    return HttpServerResponse.uint8Array(new Uint8Array(row.data), {
      contentType: row.media_type,
      headers: {
        ...noStore,
        "content-disposition": "attachment",
        "x-content-type-options": "nosniff",
      },
    });
  }),
);

const layerSendNow = HttpRouter.add(
  "POST",
  "/queue/:sessionId/messages/:messageId/send",
  Effect.gen(function* () {
    const { sessionId, messageId } = yield* messageParams;
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql`
      SELECT 1 FROM queued_messages
      WHERE message_id = ${messageId} AND user_id = ${user.userId} AND session_id = ${sessionId}
    `;
    if (row === undefined) return yield* notQueued;
    const outcome = yield* Queue.sendNow(user.userId, sessionId, messageId);
    if (outcome === undefined) return yield* sending;
    if (outcome === "signed_out") return yield* Queue.signedOut;
    if (outcome === "gone") return yield* notFound;
    if (outcome !== "sent") {
      return yield* new ApiError({
        status: 502,
        code: "queued_message_not_sent",
        message: "Paddock did not take the message; it stays queued",
      });
    }
    return json(yield* Queue.read(user.userId, sessionId));
  }),
);

const layerOrder = HttpRouter.add(
  "PUT",
  "/queue/:sessionId/order",
  Effect.gen(function* () {
    const sessionId = yield* sessionParam;
    const { user } = yield* queueAccess(sessionId);
    const order = yield* HttpServerRequest.schemaBodyJson(QueueOrder, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => invalid("invalid_queue_order", "Expected {messageIds}")));
    const sql = yield* SqlClient.SqlClient;
    const queue = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly message_id: string }>`
          SELECT message_id FROM queued_messages
          WHERE user_id = ${user.userId} AND session_id = ${sessionId}
          FOR UPDATE
        `;
        const current = new Set(rows.map((row) => row.message_id));
        const wanted = new Set(order.messageIds);
        if (
          wanted.size !== order.messageIds.length ||
          wanted.size !== current.size ||
          order.messageIds.some((id) => !current.has(id))
        ) {
          return yield* new ApiError({
            status: 409,
            code: "queue_changed",
            message: "The queue changed; reload it and try again",
          });
        }
        for (const [index, id] of order.messageIds.entries()) {
          yield* sql`UPDATE queued_messages SET position = ${index + 1} WHERE message_id = ${id}`;
        }
        return yield* Queue.publish(user.userId, sessionId);
      }),
    );
    return json(queue);
  }),
);

const readResume = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
  if (body.trim() === "") return { afterSend: false };
  const resume = yield* decodeResume(body).pipe(
    Effect.mapError(() => invalid("invalid_resume", "Expected {afterSend?: boolean}")),
  );
  return { afterSend: resume.afterSend === true };
});

const layerResume = HttpRouter.add(
  "POST",
  "/queue/:sessionId/resume",
  Effect.gen(function* () {
    const sessionId = yield* sessionParam;
    const { afterSend } = yield* readResume;
    const { user, endedTurn } = yield* queueAccess(sessionId);
    const sql = yield* SqlClient.SqlClient;
    const queue = yield* sql.withTransaction(
      Effect.gen(function* () {
        const resumed = yield* sql`
          UPDATE queue_sessions
          SET held = false, checked_turn = COALESCE(${endedTurn}, checked_turn),
            wake_seq = wake_seq + 1,
            handled_seq = CASE WHEN ${afterSend} THEN wake_seq + 1 ELSE handled_seq END,
            checked_at = CASE WHEN ${afterSend} THEN now() ELSE checked_at END
          WHERE user_id = ${user.userId} AND session_id = ${sessionId}
          RETURNING held
        `;
        return resumed.length > 0
          ? yield* Queue.publish(user.userId, sessionId)
          : yield* Queue.read(user.userId, sessionId);
      }),
    );
    if (afterSend || queue.messages.length === 0) return json(queue);
    return json(yield* dispatchAfter(user.userId, sessionId));
  }),
);

/**
 * `/queue[/:sessionId[/messages[/:messageId[/send|/attachments/:index]]|/order|/resume]]`, see
 * `contract/queue.ts`; every change is pushed as `queue.changed` on `GET /events`.
 */
export const layer = Layer.mergeAll(
  layerList,
  layerGet,
  layerAppend,
  layerEdit,
  layerDelete,
  layerAttachment,
  layerSendNow,
  layerOrder,
  layerResume,
).pipe(Layer.provide(Auth.layerMiddleware));
