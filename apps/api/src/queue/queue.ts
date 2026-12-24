import { Paddock, type Session } from "@paddockai/server";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { QUEUE_MAX_MESSAGES, type QueuedMessage, type SessionQueue } from "../contract/queue.ts";
import * as Events from "../events.ts";
import { ApiError, isApiError } from "../http.ts";
import { call, notFound } from "../paddock.ts";
import { mintToken, type serverAccess, serverUnavailable, sessionAccess } from "../servers.ts";

const LEASE_SECONDS = 300;
const RECHECK_SECONDS = 60;
const READ_TIMEOUT = Duration.seconds(20);
const SEND_TIMEOUT = Duration.seconds(45);
const MAX_ROUNDS = 5;
const MAX_HISTORY_PAGES = 10;
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 5 * 60_000;
const SCAN_EVERY = Duration.seconds(2);
const SCAN_BATCH = 50;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const ISO = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

interface MessageRow {
  readonly message_id: string;
  readonly text: string;
  readonly metadata: Record<string, unknown>;
  readonly attachments: ReadonlyArray<{ name: string; mediaType: string; size: number }>;
  readonly created_at: string;
  readonly updated_at: string;
  readonly sending: boolean;
}

const toMessage = (row: MessageRow): QueuedMessage => ({
  messageId: row.message_id,
  text: row.text,
  metadata: row.metadata,
  attachments: row.attachments,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  sending: row.sending,
});

export const read = Effect.fn("Queue.read")(function* (userId: string, sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [state] = yield* sql<{ readonly held: boolean; readonly revision: string }>`
    SELECT held, revision FROM queue_sessions
    WHERE user_id = ${userId} AND session_id = ${sessionId}
  `;
  if (state === undefined) {
    return { sessionId, revision: 0, held: false, messages: [] } satisfies SessionQueue;
  }
  const rows = yield* sql<MessageRow>`
    SELECT m.message_id, m.text, m.metadata,
      ${sql.unsafe(ISO("m.created_at"))} AS created_at,
      ${sql.unsafe(ISO("m.updated_at"))} AS updated_at,
      COALESCE(m.claimed_until > now(), false) AS sending,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'name', a.name, 'mediaType', a.media_type, 'size', octet_length(a.data)
        ) ORDER BY a.index)
        FROM queued_attachments a WHERE a.message_id = m.message_id
      ), '[]'::jsonb) AS attachments
    FROM queued_messages m
    WHERE m.user_id = ${userId} AND m.session_id = ${sessionId}
    ORDER BY m.position
  `;
  return {
    sessionId,
    revision: Number(state.revision),
    held: state.held,
    messages: rows.map(toMessage),
  } satisfies SessionQueue;
});

export const sendsMore = Effect.fn("Queue.sendsMore")(function* (
  userId: string,
  sessionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT 1 FROM queue_sessions s
    WHERE s.user_id = ${userId} AND s.session_id = ${sessionId} AND NOT s.held
      AND EXISTS (
        SELECT 1 FROM queued_messages m
        WHERE m.user_id = s.user_id AND m.session_id = s.session_id
      )
  `;
  return rows.length > 0;
});

/** Gives the session's queue a new revision and publishes it; call it inside the changing transaction. */
export const publish = Effect.fn("Queue.publish")(function* (userId: string, sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE queue_sessions SET revision = nextval('queue_revisions')
    WHERE user_id = ${userId} AND session_id = ${sessionId}
  `;
  const queue = yield* read(userId, sessionId);
  yield* Events.publish(userId, { type: "queue.changed", queue });
  return queue;
});

/**
 * Queues a message Padcode sends on its own (a scheduled task's) after the session's queued
 * ones, leaving the queue held or not as it is; false when the queue is full. Queuing the same
 * message id again changes nothing.
 */
export const appendMessage = Effect.fn("Queue.appendMessage")(function* (
  userId: string,
  sessionId: string,
  message: {
    readonly messageId: string;
    readonly text: string;
    readonly metadata: Readonly<Record<string, unknown>>;
  },
  endedTurn: string | null,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO queue_sessions (user_id, session_id)
        VALUES (${userId}, ${sessionId})
        ON CONFLICT (user_id, session_id) DO UPDATE SET wake_seq = queue_sessions.wake_seq + 1
      `;
      const [count] = yield* sql<{ readonly n: number; readonly next: string }>`
        SELECT count(*)::int AS n, COALESCE(max(position), 0) + 1 AS next
        FROM queued_messages WHERE user_id = ${userId} AND session_id = ${sessionId}
      `;
      if ((count?.n ?? 0) >= QUEUE_MAX_MESSAGES) return false;
      if (count?.n === 0) {
        yield* sql`UPDATE queue_sessions SET checked_turn = ${endedTurn}
          WHERE user_id = ${userId} AND session_id = ${sessionId}`;
      }
      const inserted = yield* sql`
        INSERT INTO queued_messages (message_id, user_id, session_id, position, text, metadata)
        VALUES (${message.messageId}, ${userId}, ${sessionId}, ${count?.next ?? 1},
          ${message.text}, ${yield* encodeJson(message.metadata).pipe(Effect.orDie)}::jsonb)
        ON CONFLICT (message_id) DO NOTHING
        RETURNING 1
      `;
      if (inserted.length > 0) yield* publish(userId, sessionId);
      return true;
    }),
  );
});

/** Whether the session's queue is held, how many messages wait in it, and whether one has `metadata[key] = value`. */
export const queuedWith = Effect.fn("Queue.queuedWith")(function* (
  userId: string,
  sessionId: string,
  key: string,
  value: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly held: boolean | null;
    readonly waiting: number;
    readonly matching: number;
  }>`
    SELECT
      (SELECT held FROM queue_sessions WHERE user_id = ${userId} AND session_id = ${sessionId})
        AS held,
      count(*)::int AS waiting,
      (count(*) FILTER (WHERE metadata->>${key} = ${value}))::int AS matching
    FROM queued_messages WHERE user_id = ${userId} AND session_id = ${sessionId}
  `;
  return {
    held: row?.held === true,
    waiting: row?.waiting ?? 0,
    matching: (row?.matching ?? 0) > 0,
  };
});

/** Asks the dispatcher to look at the session again, e.g. because one of its turns ended. */
export const wake = Effect.fn("Queue.wake")(function* (userId: string, sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE queue_sessions SET wake_seq = wake_seq + 1, failures = 0, retry_at = NULL
    WHERE user_id = ${userId} AND session_id = ${sessionId}
  `;
});

export const drop = Effect.fn("Queue.drop")(function* (userId: string, sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const deleted = yield* sql`
        DELETE FROM queue_sessions WHERE user_id = ${userId} AND session_id = ${sessionId}
        RETURNING 1
      `;
      if (deleted.length === 0) return;
      const [next] = yield* sql<{ readonly revision: string }>`
        SELECT nextval('queue_revisions') AS revision
      `;
      yield* Events.publish(userId, {
        type: "queue.changed",
        queue: { sessionId, revision: Number(next?.revision ?? 0), held: false, messages: [] },
      });
    }),
  );
});

interface Lease {
  readonly seq: string;
  checkedTurn: string | null;
}

const takeLease = Effect.fn("Queue.takeLease")(function* (userId: string, sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [state] = yield* sql<{
        readonly held: boolean;
        readonly checked_turn: string | null;
        readonly wake_seq: string;
        readonly leased: boolean;
        readonly queued: boolean;
      }>`
        SELECT held, checked_turn, wake_seq, COALESCE(lease_until > now(), false) AS leased,
          EXISTS (
            SELECT 1 FROM queued_messages m
            WHERE m.user_id = s.user_id AND m.session_id = s.session_id
          ) AS queued
        FROM queue_sessions s
        WHERE user_id = ${userId} AND session_id = ${sessionId}
        FOR UPDATE
      `;
      if (state === undefined || state.leased) return undefined;
      if (state.held || !state.queued) {
        yield* sql`
          UPDATE queue_sessions SET handled_seq = wake_seq, checked_at = now()
          WHERE user_id = ${userId} AND session_id = ${sessionId}
        `;
        return undefined;
      }
      yield* sql`
        UPDATE queue_sessions SET lease_until = now() + ${LEASE_SECONDS} * interval '1 second'
        WHERE user_id = ${userId} AND session_id = ${sessionId}
      `;
      return { seq: state.wake_seq, checkedTurn: state.checked_turn } satisfies Lease;
    }),
  );
});

const endLease = Effect.fn("Queue.endLease")(function* (
  userId: string,
  sessionId: string,
  lease: Lease,
  handled: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE queue_sessions
    SET lease_until = NULL, checked_at = now(),
      handled_seq = CASE WHEN ${handled} THEN GREATEST(handled_seq, ${lease.seq}::bigint)
        ELSE handled_seq END,
      failures = CASE WHEN ${handled} THEN 0 ELSE failures END,
      retry_at = CASE WHEN ${handled} THEN NULL ELSE retry_at END
    WHERE user_id = ${userId} AND session_id = ${sessionId}
  `;
});

interface Claimed {
  readonly message_id: string;
  readonly text: string;
  readonly metadata: Record<string, unknown>;
}

const claimMessage = Effect.fn("Queue.claimMessage")(function* (
  userId: string,
  sessionId: string,
  messageId: string | null,
  wakeSeq: string | null = null,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* sql<Claimed>`
        UPDATE queued_messages SET claimed_until = now() + ${LEASE_SECONDS} * interval '1 second'
        WHERE message_id = (
          SELECT message_id FROM queued_messages
          WHERE user_id = ${userId} AND session_id = ${sessionId}
            AND (${messageId}::text IS NULL OR message_id = ${messageId})
          ORDER BY position LIMIT 1
          FOR UPDATE
        ) AND (claimed_until IS NULL OR claimed_until < now())
          AND (${wakeSeq}::bigint IS NULL OR EXISTS (
            SELECT 1 FROM queue_sessions WHERE user_id = ${userId} AND session_id = ${sessionId}
              AND wake_seq = ${wakeSeq} AND NOT held AND lease_until > now()
          ))
        RETURNING message_id, text, metadata
      `;
      if (row !== undefined) yield* publish(userId, sessionId);
      return row;
    }),
  );
});

const releaseMessage = Effect.fn("Queue.releaseMessage")(function* (
  userId: string,
  sessionId: string,
  messageId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`UPDATE queued_messages SET claimed_until = NULL WHERE message_id = ${messageId}`;
      yield* publish(userId, sessionId);
    }),
  );
});

const delivered = Effect.fn("Queue.delivered")(function* (
  userId: string,
  sessionId: string,
  messageId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM queued_messages WHERE message_id = ${messageId}`;
      yield* publish(userId, sessionId);
    }),
  );
});

const recordCheck = Effect.fn("Queue.recordCheck")(function* (
  userId: string,
  sessionId: string,
  check: { readonly held: boolean; readonly turnId: string | null; readonly wakeSeq?: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const wakeSeq = check.wakeSeq ?? null;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const updated = yield* sql`
        UPDATE queue_sessions s SET held = ${check.held}, checked_turn = COALESCE(${check.turnId}, checked_turn)
        WHERE user_id = ${userId} AND session_id = ${sessionId}
          AND (${wakeSeq}::bigint IS NULL OR (wake_seq = ${wakeSeq} AND NOT held))
          AND EXISTS (SELECT 1 FROM queued_messages m
            WHERE m.user_id = s.user_id AND m.session_id = s.session_id)
        RETURNING 1
      `;
      if (updated.length === 0) return false;
      if (check.held) yield* publish(userId, sessionId);
      return true;
    }),
  );
});

type SessionAccess = Effect.Success<ReturnType<typeof sessionAccess>>;

/** Contiguous main turns, newest first. Turn indices start at one and span generations. */
async function* mainTurns({ owner, session }: SessionAccess, signal: AbortSignal) {
  const handle = owner.paddock.session(session.id);
  let cursor: string | undefined;
  let expected: number | undefined;
  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const { turns, nextCursor } = await handle.history(
      { threadId: "main", ...(cursor === undefined ? { limit: 2 } : { cursor, limit: 10 }) },
      { signal },
    );
    if (turns.length === 0) return;
    for (const turn of turns.toReversed()) {
      if (turn.threadId !== "main" || (expected !== undefined && turn.index !== expected)) return;
      yield turn;
      if (turn.index === 1) return;
      expected = turn.index - 1;
    }
    if (nextCursor === null) return;
    cursor = nextCursor;
  }
}

/** A user action acknowledges turns already over, never the turn open when it began. */
export const endedTurn = Effect.fn("Queue.endedTurn")(function* (access: SessionAccess) {
  const { lastTurn, running } = access.session.summary;
  if (!running) return lastTurn?.id ?? null;
  const previous = yield* call(async (signal) => {
    let found = false;
    for await (const turn of mainTurns(access, signal)) {
      if (found) return turn.id;
      if (turn.id !== lastTurn?.id) continue;
      if (turn.index === 1) return null;
      found = true;
    }
    return undefined;
  }).pipe(
    Effect.timeoutOrElse({ duration: READ_TIMEOUT, orElse: () => Effect.fail(serverUnavailable) }),
  );
  if (previous === undefined) return yield* serverUnavailable;
  return previous;
});

/** A missing boundary cannot authorize a send. */
const completedSince = Effect.fn("Queue.completedSince")(function* (
  access: SessionAccess,
  checkedTurn: string | null,
) {
  const latest = access.session.summary.lastTurn;
  if (latest?.state !== "completed") return false;
  return yield* call(async (signal) => {
    let first = true;
    for await (const turn of mainTurns(access, signal)) {
      if (first && turn.id !== latest.id) return serverUnavailable;
      first = false;
      if (turn.id === checkedTurn) return true;
      if (turn.state !== "completed") return false;
      if (turn.index === 1) return checkedTurn === null;
    }
    return false;
  });
});

export const signedOut = new ApiError({
  status: 409,
  code: "no_paddock_credential",
  message: "Sign in again to reconnect Padcode to Paddock",
});

/** A member's author is bound to a fresh token, never an author header on the owner's OAuth request. */
export const writerFor = Effect.fn("Queue.writerFor")(function* (
  userId: string,
  {
    owner,
    agent,
    role,
    session,
  }: Effect.Success<ReturnType<typeof serverAccess>> & {
    readonly session?: Session;
  },
) {
  if (role === "owner") {
    if (owner.userId !== userId) return yield* notFound;
    return { paddock: owner.paddock, options: { author: { id: userId } } };
  }
  const sql = yield* SqlClient.SqlClient;
  const [actor] = yield* sql<{ email: string | null }>`
    SELECT email FROM users WHERE user_id = ${userId} AND signed_out_at IS NULL
  `;
  if (!actor) return yield* signedOut;
  const token = yield* mintToken(
    { userId, email: actor.email },
    session ? { sessionId: session.id, agentId: agent.id } : { agentIds: [agent.id] },
  );
  if (token.projectId !== owner.projectId) return yield* serverUnavailable;
  return {
    paddock: new Paddock({ credential: token.token, baseUrl: owner.baseUrl, maxRetries: 0 }),
    options: {},
  };
});

const backOff = Effect.fn("Queue.backOff")(function* (
  userId: string,
  sessionId: string,
  failure: ApiError,
) {
  const sql = yield* SqlClient.SqlClient;
  const retryAt =
    failure.retryAt && !Number.isNaN(Date.parse(failure.retryAt)) ? failure.retryAt : null;
  yield* sql`
    UPDATE queue_sessions SET failures = failures + 1,
      retry_at = GREATEST(
        now() + least(${RETRY_BASE_MS} * power(2, least(failures, 20)), ${RETRY_CAP_MS})
          * interval '1 millisecond',
        ${retryAt}::timestamptz,
        now() + ${failure.retryAfterMs ?? null}::float8 * interval '1 millisecond'
      )
    WHERE user_id = ${userId} AND session_id = ${sessionId}
  `;
});

const isIdle = (session: Session) => !session.summary.running && session.summary.queued === 0;

const send = Effect.fn("Queue.send")(function* (
  userId: string,
  access: SessionAccess,
  message: Claimed,
) {
  const sql = yield* SqlClient.SqlClient;
  const attachments = yield* sql<{
    readonly name: string;
    readonly media_type: string;
    readonly data: Uint8Array;
  }>`
    SELECT name, media_type, data FROM queued_attachments
    WHERE message_id = ${message.message_id} ORDER BY index
  `;
  const { paddock, options } = yield* writerFor(userId, access);
  yield* call((signal) =>
    paddock.session(access.session.id).send(
      {
        messageId: message.message_id,
        text: message.text,
        metadata: message.metadata,
        ...(attachments.length > 0
          ? {
              attachments: attachments.map((attachment) => ({
                name: attachment.name,
                mediaType: attachment.media_type,
                data: new Uint8Array(attachment.data),
              })),
            }
          : {}),
      },
      { signal, ...options },
    ),
  ).pipe(
    Effect.catchIf(
      (failure) => failure.code === "message_id_exists",
      () => Effect.void,
    ),
  );
});

export type Outcome = "sent" | "waiting" | "held" | "gone" | "failed" | "signed_out";

type Settled = "sent" | "gone" | "failed" | "held" | "signed_out";

const settle = Effect.fn("Queue.settle")(function* (
  userId: string,
  access: SessionAccess,
  message: Claimed,
) {
  const sessionId = access.session.id;
  const failure = yield* send(userId, access, message).pipe(
    Effect.timeoutOrElse({ duration: SEND_TIMEOUT, orElse: () => Effect.fail(serverUnavailable) }),
    Effect.catchTags({ ApiError: (error) => Effect.succeed(error) }),
  );
  if (!failure) {
    yield* delivered(userId, sessionId, message.message_id);
    return "sent" satisfies Settled;
  }
  if (failure.status === 404 && failure.code === "not_found") {
    yield* drop(userId, sessionId);
    return "gone" satisfies Settled;
  }
  yield* Effect.logWarning("queued message not sent", {
    userId,
    sessionId,
    messageId: message.message_id,
    status: failure.status,
    code: failure.code,
  });
  yield* releaseMessage(userId, sessionId, message.message_id);
  if (failure.code === "no_paddock_credential") return "signed_out" satisfies Settled;
  if (failure.status >= 500 || failure.status === 429 || failure.code === "request_in_progress") {
    yield* backOff(userId, sessionId, failure);
    return "failed" satisfies Settled;
  }
  yield* recordCheck(userId, sessionId, { held: true, turnId: null });
  return "held" satisfies Settled;
});

const dispatchRounds = Effect.fn("Queue.dispatchRounds")(function* (
  userId: string,
  sessionId: string,
  lease: Lease,
  claimed: { current: string | null },
) {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const access = yield* sessionAccess(userId, sessionId).pipe(
      Effect.timeoutOrElse({
        duration: READ_TIMEOUT,
        orElse: () => Effect.fail(serverUnavailable),
      }),
      Effect.catchTags({ ApiError: (error) => Effect.succeed(error) }),
    );
    if (isApiError(access)) {
      if (access.status === 404) {
        yield* drop(userId, sessionId);
        return "gone" satisfies Outcome;
      }
      if (access.code === "no_paddock_credential") return "signed_out" satisfies Outcome;
      yield* backOff(userId, sessionId, access);
      return "failed" satisfies Outcome;
    }
    if (!isIdle(access.session)) return "waiting" satisfies Outcome;
    const turn = access.session.summary.lastTurn;
    if (turn !== null && turn.id !== lease.checkedTurn) {
      const completed = yield* completedSince(access, lease.checkedTurn).pipe(
        Effect.timeoutOrElse({
          duration: READ_TIMEOUT,
          orElse: () => Effect.fail(serverUnavailable),
        }),
        Effect.catchTags({ ApiError: (error) => Effect.succeed(error) }),
      );
      if (isApiError(completed)) {
        if (completed.code === "no_paddock_credential") return "signed_out" satisfies Outcome;
        if (completed.status >= 500 || completed.status === 429) {
          yield* backOff(userId, sessionId, completed);
          return "failed" satisfies Outcome;
        }
      }
      const updated = yield* recordCheck(userId, sessionId, {
        held: completed !== true,
        turnId: turn.id,
        wakeSeq: lease.seq,
      });
      if (!updated) return "waiting" satisfies Outcome;
      if (completed !== true) return "held" satisfies Outcome;
      lease.checkedTurn = turn.id;
      // Recheck access and idleness after reading history, before claiming an input.
      continue;
    }
    const message = yield* claimMessage(userId, sessionId, null, lease.seq);
    if (message === undefined) return "waiting" satisfies Outcome;
    claimed.current = message.message_id;
    const settled = yield* settle(userId, access, message);
    claimed.current = null;
    if (settled !== "sent") return settled;
  }
  return "failed" satisfies Outcome;
});

/**
 * Sends the session's queued messages while its turn has ended: under the session lease, after a
 * fresh read of the session, the first message with its queued id as Paddock's message id, then
 * reads again. A turn not seen before that ended other than completed holds the queue.
 */
export const dispatch = Effect.fn("Queue.dispatch")(function* (userId: string, sessionId: string) {
  const lease = yield* takeLease(userId, sessionId);
  if (lease === undefined) return "waiting" satisfies Outcome;
  const claimed = { current: null as string | null };
  return yield* dispatchRounds(userId, sessionId, lease, claimed).pipe(
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        if (claimed.current !== null) yield* releaseMessage(userId, sessionId, claimed.current);
        const outcome = Exit.isSuccess(exit) ? exit.value : "failed";
        yield* endLease(userId, sessionId, lease, outcome !== "failed");
      }).pipe(Effect.ignore),
    ),
  );
});

/** Sends one queued message now, whatever the session is doing: into a running turn, it steers. */
export const sendNow = Effect.fn("Queue.sendNow")(function* (
  userId: string,
  sessionId: string,
  messageId: string,
) {
  const access = yield* sessionAccess(userId, sessionId);
  const message = yield* claimMessage(userId, sessionId, messageId);
  if (message === undefined) return undefined;
  return yield* settle(userId, access, message).pipe(
    Effect.onInterrupt(() => releaseMessage(userId, sessionId, messageId).pipe(Effect.ignore)),
  );
});

/** One scan: dispatches every unheld queue that was woken, or not checked for a minute. */
export const dispatchDue = Effect.fn("Queue.dispatchDue")(function* (
  options: { readonly users?: ReadonlyArray<string> } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const scope =
    options.users === undefined ? sql`` : sql`AND s.user_id IN ${sql.in(options.users)}`;
  const due = yield* sql<{ readonly user_id: string; readonly session_id: string }>`
    SELECT user_id, session_id FROM queue_sessions s
    JOIN users u USING (user_id)
    WHERE NOT held AND u.signed_out_at IS NULL
      ${scope}
      AND (lease_until IS NULL OR lease_until < now())
      AND (retry_at IS NULL OR retry_at <= now())
      AND (wake_seq > handled_seq OR checked_at IS NULL
        OR checked_at < now() - ${RECHECK_SECONDS} * interval '1 second')
      AND EXISTS (
        SELECT 1 FROM queued_messages m
        WHERE m.user_id = s.user_id AND m.session_id = s.session_id
      )
    ORDER BY checked_at NULLS FIRST
    LIMIT ${SCAN_BATCH}
  `;
  yield* Effect.forEach(
    due,
    (row) =>
      dispatch(row.user_id, row.session_id).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("queue dispatch failed", {
            userId: row.user_id,
            sessionId: row.session_id,
            cause: Cause.pretty(cause),
          }).pipe(
            Effect.andThen(
              sql`
                UPDATE queue_sessions SET checked_at = now(), handled_seq = wake_seq
                WHERE user_id = ${row.user_id} AND session_id = ${row.session_id}
              `.pipe(Effect.ignore),
            ),
          ),
        ),
      ),
    { concurrency: 8, discard: true },
  );
});

/** Runs `dispatchDue` every two seconds on every replica; leases keep them from sending twice. */
export const layerDispatcher = Layer.effectDiscard(
  dispatchDue().pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("queue scan failed", { cause: Cause.pretty(cause) }),
    ),
    Effect.delay(SCAN_EVERY),
    Effect.forever,
    Effect.forkScoped,
  ),
);
