import { newMessageId } from "@paddockai/server";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { SCHEDULED_TASK_METADATA_KEY } from "../contract/scheduledTasks.ts";
import { randomToken } from "../crypto.ts";
import { ApiError, isApiError } from "../http.ts";
import { call, notFound, paddockFor, type UserPaddock } from "../paddock.ts";
import { handler } from "../streams/handlers.ts";
import { fireMessageId, fireTime, nextRunAt, timeZoneOf } from "./schedule.ts";
import {
  decodeNewSession,
  decodeSchedule,
  publishTasks,
  TASK_COLUMNS,
  type TaskRow,
  toTask,
} from "./store.ts";

const TICK = Duration.seconds(15);
const CLAIM_SECONDS = 120;
const BATCH = 25;
const CONCURRENCY = 4;
const SEND_TIMEOUT = Duration.seconds(30);
const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 10 * 60_000;
const ONCE_RETRY_WINDOW_MS = 60 * 60_000;

const MISSED = "Missed a scheduled run because the server was not running at that time.";
const AGENT_GONE = "The agent no longer exists.";
const SIGNED_OUT = "Sign in to Padcode again to run scheduled tasks.";
const NO_ANSWER = "Paddock did not answer in time.";

const threadGone = new ApiError({
  status: 404,
  code: "thread_deleted",
  message: "The thread was deleted, so its scheduled task was removed.",
});

const running = new ApiError({
  status: 409,
  code: "task_running",
  message: "This task is running; try again in a moment.",
});

type Claimed = TaskRow & { readonly schedule_time_zone: string | null };

/** How a delivery ended: a transient failure may be retried, the others are final. */
type Delivery =
  | { readonly kind: "sent" }
  | { readonly kind: "skipped" }
  | { readonly kind: "transient"; readonly error: string; readonly retryAt: number | null }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "agentGone" }
  | { readonly kind: "threadGone" };

type Outcome =
  | Exclude<Delivery, { readonly kind: "transient" }>
  | { readonly kind: "retry"; readonly retryAt: number }
  | { readonly kind: "missed" }
  | { readonly kind: "spent" };

const errorRetryAt = (error: ApiError, now: number) => {
  const at = error.retryAt === undefined ? Number.NaN : Date.parse(error.retryAt);
  const after = error.retryAfterMs === undefined ? Number.NaN : now + error.retryAfterMs;
  const known = [at, after].filter((value) => !Number.isNaN(value));
  return known.length === 0 ? null : Math.max(...known);
};

const classify = (row: TaskRow, error: unknown, now: number): Delivery => {
  if (!isApiError(error)) return { kind: "transient", error: NO_ANSWER, retryAt: null };
  if (error.code === "message_id_exists") return { kind: "sent" };
  if (error.code === "no_paddock_credential") return { kind: "failed", error: SIGNED_OUT };
  if (error.status === 404)
    return row.session_id === null ? { kind: "agentGone" } : { kind: "threadGone" };
  if (error.status >= 500 || error.status === 429 || error.code === "request_in_progress") {
    return { kind: "transient", error: error.message, retryAt: errorRetryAt(error, now) };
  }
  return { kind: "failed", error: error.message };
};

/** Whether a message this task sent earlier is still queued in its thread. */
const previousRunQueued = (user: UserPaddock, row: TaskRow) =>
  call((signal) => user.paddock.session(row.session_id!).view({ turns: 1 }, { signal })).pipe(
    Effect.map((snapshot) =>
      snapshot.queue.some(
        (item) => item.message.metadata[SCHEDULED_TASK_METADATA_KEY] === row.task_id,
      ),
    ),
  );

const send = (
  user: UserPaddock,
  row: TaskRow,
  messageId: string,
): Effect.Effect<void, ApiError> => {
  const message = {
    messageId,
    text: row.prompt,
    metadata: { [SCHEDULED_TASK_METADATA_KEY]: row.task_id },
  };
  const author = { id: user.userId };
  if (row.session_id !== null) {
    const sessionId = row.session_id;
    return call((signal) => user.paddock.session(sessionId).send(message, { signal, author })).pipe(
      Effect.asVoid,
    );
  }
  const { harness, config } = decodeNewSession(row.new_session);
  return call((signal) =>
    user.paddock.agent(row.agent_id).sessions.create(
      {
        externalId: messageId,
        ...(harness === undefined ? {} : { harness }),
        ...(row.cwd === null ? {} : { cwd: row.cwd }),
        config,
        metadata: { title: row.title },
        message,
      },
      { signal, author },
    ),
  ).pipe(Effect.asVoid);
};

/**
 * Sends the task's prompt as its user. A scheduled run to a thread is skipped while the message
 * of an earlier run is still queued there, so a busy thread does not collect one per time.
 */
const deliver = Effect.fn("ScheduledTasks.deliver")(
  function* (row: TaskRow, messageId: string, skipWhileQueued: boolean) {
    const user = yield* paddockFor(row.user_id, null);
    if (skipWhileQueued) {
      const queued = yield* previousRunQueued(user, row).pipe(
        Effect.catchIf(
          (error) => error.status !== 404,
          () => Effect.succeed(false),
        ),
      );
      if (queued) return { kind: "skipped" } satisfies Delivery;
    }
    yield* send(user, row, messageId).pipe(Effect.timeout(SEND_TIMEOUT));
    return { kind: "sent" } satisfies Delivery;
  },
  (effect, row) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.map(Clock.currentTimeMillis, (now): Delivery => classify(row, error, now)),
      ),
    ),
);

const iso = (at: number | null) =>
  at === null ? null : DateTime.formatIso(DateTime.makeUnsafe(at));

/** Writes how the run ended, if the task still holds this run's claim, and pushes the list. */
const finish = Effect.fn("ScheduledTasks.finish")(function* (
  row: Claimed,
  claim: string,
  outcome: Outcome,
  next: number | null,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const held = sql`task_id = ${row.task_id} AND claim = ${claim}`;
  const release = sql`claim = NULL, claimed_until = NULL, updated_at = now()`;
  const at = iso(now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const changed = yield* (() => {
        switch (outcome.kind) {
          case "threadGone":
          case "spent":
            return sql`DELETE FROM scheduled_tasks WHERE ${held} RETURNING task_id`;
          case "agentGone":
            return sql`
              UPDATE scheduled_tasks SET enabled = false, next_run_at = NULL, retry_at = NULL,
                attempts = 0, last_run_at = ${at}::timestamptz, last_run_status = 'failed',
                last_run_error = ${AGENT_GONE}, ${release}
              WHERE ${held} RETURNING task_id`;
          case "retry":
            return sql`
              UPDATE scheduled_tasks SET attempts = attempts + 1,
                retry_at = ${iso(outcome.retryAt)}::timestamptz,
                next_run_at = ${iso(next)}::timestamptz, ${release}
              WHERE ${held} RETURNING task_id`;
          case "skipped":
            return sql`
              UPDATE scheduled_tasks SET next_run_at = ${iso(next)}::timestamptz,
                retry_at = NULL, attempts = 0, ${release}
              WHERE ${held} RETURNING task_id`;
          case "missed":
            return sql`
              UPDATE scheduled_tasks SET next_run_at = ${iso(next)}::timestamptz,
                retry_at = NULL, attempts = 0, last_run_status = 'failed',
                last_run_error = ${MISSED}, ${release}
              WHERE ${held} RETURNING task_id`;
          case "sent":
          case "failed":
            return sql`
              UPDATE scheduled_tasks SET next_run_at = ${iso(next)}::timestamptz,
                retry_at = NULL, attempts = 0, last_run_at = ${at}::timestamptz,
                last_run_status = ${outcome.kind === "sent" ? "succeeded" : "failed"},
                last_run_error = ${outcome.kind === "failed" ? outcome.error : null}, ${release}
              WHERE ${held} RETURNING task_id`;
        }
      })();
      if (changed.length > 0 && outcome.kind !== "retry") yield* publishTasks(row.user_id);
    }),
  );
});

/**
 * One due run of a claimed task, for the time it is due. A fixed-time slot missed by more than
 * the grace is skipped; a transient failure retries the same time with the same message id until
 * the task's next time (a one-time task: an hour), then counts as failed.
 */
const runScheduled = Effect.fn("ScheduledTasks.runScheduled")(function* (
  row: Claimed,
  claim: string,
) {
  const now = yield* Clock.currentTimeMillis;
  const schedule = decodeSchedule(row.schedule);
  const zone = timeZoneOf(row.schedule_time_zone);
  const dueAt = row.next_run_at ?? now;
  const after = (from: number) => nextRunAt(schedule, zone, from);
  const fireAt = row.attempts > 0 ? dueAt : fireTime(schedule, zone, dueAt, now);
  if (fireAt === null) return yield* finish(row, claim, { kind: "missed" }, after(now), now);
  const delivery = yield* deliver(
    row,
    fireMessageId(row.task_id, fireAt),
    row.session_id !== null && schedule.type !== "once" && row.attempts === 0,
  );
  const following = schedule.type === "once" ? null : after(Math.max(fireAt, now));
  switch (delivery.kind) {
    case "sent":
      return yield* finish(
        row,
        claim,
        schedule.type === "once" ? { kind: "spent" } : delivery,
        following,
        now,
      );
    case "skipped":
      return yield* finish(row, claim, delivery, after(now), now);
    case "transient": {
      const retryAt = Math.max(
        now + Math.min(RETRY_BASE_MS * 2 ** row.attempts, RETRY_CAP_MS),
        delivery.retryAt ?? 0,
      );
      const limit =
        schedule.type === "once" ? fireAt + ONCE_RETRY_WINDOW_MS : (after(fireAt) ?? Infinity);
      return retryAt < limit
        ? yield* finish(row, claim, { kind: "retry", retryAt }, fireAt, now)
        : yield* finish(row, claim, { kind: "failed", error: delivery.error }, following, now);
    }
    default:
      return yield* finish(row, claim, delivery, following, now);
  }
});

const claimColumns = `${TASK_COLUMNS}, u.schedule_time_zone`;

/** Claims the tasks due now, across replicas, and runs them. */
export const runDue = Effect.fn("ScheduledTasks.runDue")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const claim = randomToken(16);
  const rows = yield* sql<Claimed>`
    WITH due AS (
      SELECT t.task_id FROM scheduled_tasks t JOIN users u USING (user_id)
      WHERE t.enabled AND u.signed_out_at IS NULL
        AND COALESCE(t.retry_at, t.next_run_at) <= now()
        AND (t.claimed_until IS NULL OR t.claimed_until < now())
      ORDER BY COALESCE(t.retry_at, t.next_run_at) LIMIT ${BATCH}
      FOR UPDATE OF t SKIP LOCKED
    )
    UPDATE scheduled_tasks t
    SET claim = ${claim}, claimed_until = now() + ${CLAIM_SECONDS} * interval '1 second'
    FROM due, users u
    WHERE t.task_id = due.task_id AND u.user_id = t.user_id
    RETURNING ${sql.unsafe(claimColumns)}
  `;
  yield* Effect.forEach(
    rows,
    (row) =>
      runScheduled(row, claim).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("scheduled task run failed", {
                taskId: row.task_id,
                cause: Cause.pretty(cause),
              }),
        ),
      ),
    { concurrency: CONCURRENCY, discard: true },
  );
});

/**
 * `POST /scheduled-tasks/:id/run`: sends the task's prompt now, once, without moving its next
 * time. A failure is recorded as the last run, not retried.
 */
export const runNow = Effect.fn("ScheduledTasks.runNow")(function* (
  userId: string,
  taskId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const claim = randomToken(16);
  const [row] = yield* sql<Claimed>`
    UPDATE scheduled_tasks t
    SET claim = ${claim}, claimed_until = now() + ${CLAIM_SECONDS} * interval '1 second'
    FROM users u
    WHERE t.task_id = ${taskId} AND t.user_id = ${userId} AND u.user_id = t.user_id
      AND (t.claimed_until IS NULL OR t.claimed_until < now())
    RETURNING ${sql.unsafe(claimColumns)}
  `;
  if (row === undefined) {
    const [exists] = yield* sql`
      SELECT 1 FROM scheduled_tasks WHERE task_id = ${taskId} AND user_id = ${userId}
    `;
    return yield* exists === undefined ? notFound : running;
  }
  const now = yield* Clock.currentTimeMillis;
  const delivery = yield* deliver(row, newMessageId(), false);
  const outcome: Outcome =
    delivery.kind === "transient" ? { kind: "failed", error: delivery.error } : delivery;
  yield* finish(row, claim, outcome, row.next_run_at, now);
  if (outcome.kind === "threadGone") return yield* threadGone;
  const [updated] = yield* sql<TaskRow>`
    SELECT ${sql.unsafe(TASK_COLUMNS)} FROM scheduled_tasks t WHERE t.task_id = ${taskId}
  `;
  if (updated === undefined) return yield* notFound;
  return toTask(updated);
});

/** Removes the user's tasks bound to a thread that was deleted. */
export const dropThreadTasks = Effect.fn("ScheduledTasks.dropThreadTasks")(function* (
  userId: string,
  sessionId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const removed = yield* sql`
        DELETE FROM scheduled_tasks WHERE user_id = ${userId} AND session_id = ${sessionId}
        RETURNING task_id
      `;
      if (removed.length > 0) yield* publishTasks(userId);
    }),
  );
});

/** Drops the tasks of each thread the user deletes, as T3 removed a deleted thread's tasks. */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return handler({
    name: "scheduledTasks",
    types: [],
    deleted: (sessionId, context) =>
      dropThreadTasks(context.userId, sessionId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ),
  });
});

/** Runs the due tasks every few seconds on every replica; claims keep them from running twice. */
export const layerRunner = Layer.effectDiscard(
  runDue().pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("scheduled task scan failed", { cause: Cause.pretty(cause) }),
    ),
    Effect.repeat(Schedule.spaced(TICK)),
    Effect.forkScoped,
  ),
);
