import { newMessageId } from "@paddockai/server";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { ApiConfig } from "../config.ts";
import { SCHEDULED_TASK_METADATA_KEY } from "../contract/scheduledTasks.ts";
import { deriveKey, randomToken } from "../crypto.ts";
import { ApiError, isApiError } from "../http.ts";
import { call, notFound } from "../paddock.ts";
import * as Queue from "../queue/queue.ts";
import { type serverAccess, serverUnavailable, type sessionAccess } from "../servers.ts";
import { sessionCreator } from "../sessionCreator.ts";
import { handler } from "../streams/handlers.ts";
import { fireMessageId, fireTime, followingRunAt, retryLimit, timeZoneOf } from "./schedule.ts";
import {
  decodeNewSession,
  decodeSchedule,
  publishRun,
  publishTasks,
  TASK_COLUMNS,
  taskAccess,
  type TaskRow,
  toTask,
} from "./store.ts";

const TICK = Duration.seconds(15);
const CLAIM_SECONDS = 120;
const DELIVER_TIMEOUT = Duration.seconds(90);
const SEND_TIMEOUT = Duration.seconds(30);
const BATCH = 25;
const CONCURRENCY = 4;
const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 10 * 60_000;
const SIGNED_OUT_PAUSE_SECONDS = 60;
const RUNNER_DOWN_SECONDS = 60;
const PAUSE_AFTER_FAILURES = 3;

const MISSED = {
  down: "Missed a scheduled run because Padcode was not running at that time.",
  signedOut: "Missed a scheduled run because you were signed out at that time.",
  behind: "Missed a scheduled run because Padcode was more than 10 minutes behind.",
};
const AGENT_GONE = "The agent no longer exists.";
const AGENT_LEFT = "The agent is no longer one of your Padcode agents.";
const HELD =
  "A previous run is held in the thread's queue. Resume or remove it to run this task again.";
const QUEUE_FULL = "The thread's queue is full.";
const NOT_YOURS = "Paddock answered with a thread someone else started.";
const NO_ANSWER = "Paddock did not answer in time.";
const TOO_LATE = "Paddock did not take the message before the task's next time.";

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

const signedOut = new ApiError({
  status: 409,
  code: "no_paddock_credential",
  message: "Sign in to Padcode again to run scheduled tasks.",
});

type Claimed = TaskRow & { readonly schedule_time_zone: string | null };

/** How a delivery ended: a transient failure may be retried, the others are final. */
type Delivery =
  | { readonly kind: "sent" }
  | { readonly kind: "skipped" }
  | { readonly kind: "lost" }
  | { readonly kind: "signedOut" }
  | { readonly kind: "transient"; readonly error: string; readonly retryAt: number | null }
  | { readonly kind: "failed"; readonly error: string; readonly permanent: boolean }
  | { readonly kind: "agentGone" }
  | { readonly kind: "threadGone" };

/** What a run writes back: `next` is the task's next time after it. */
type Outcome =
  | { readonly kind: "sent" }
  | { readonly kind: "skipped" }
  | { readonly kind: "failed"; readonly error: string; readonly permanent: boolean }
  | { readonly kind: "retry"; readonly retryAt: number }
  | { readonly kind: "missed"; readonly error: string }
  | { readonly kind: "agentGone" }
  | { readonly kind: "remove" }
  | { readonly kind: "release"; readonly pauseSeconds: number };

const messageKey = Effect.map(ApiConfig, (config) =>
  deriveKey(Redacted.value(config.voiceKeySecret), "padcode-scheduled-task-message"),
);

const errorRetryAt = (error: ApiError, now: number) => {
  const at = error.retryAt === undefined ? Number.NaN : Date.parse(error.retryAt);
  const after = error.retryAfterMs === undefined ? Number.NaN : now + error.retryAfterMs;
  const known = [at, after].filter((value) => !Number.isNaN(value));
  return known.length === 0 ? null : Math.max(...known);
};

const classify = (row: TaskRow, error: unknown, now: number): Delivery => {
  if (!isApiError(error)) return { kind: "transient", error: NO_ANSWER, retryAt: null };
  if (error.code === "message_id_exists") return { kind: "sent" };
  if (error.code === "no_paddock_credential") return { kind: "signedOut" };
  if (error.status === 404) {
    return row.session_id === null ? { kind: "agentGone" } : { kind: "threadGone" };
  }
  if (error.status >= 500 || error.status === 429 || error.code === "request_in_progress") {
    return { kind: "transient", error: error.message, retryAt: errorRetryAt(error, now) };
  }
  return { kind: "failed", error: error.message, permanent: true };
};

const holdsClaim = Effect.fn("ScheduledTasks.holdsClaim")(function* (
  taskId: string,
  claim: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT 1 FROM scheduled_tasks
    WHERE task_id = ${taskId} AND claim = ${claim} AND claimed_until > now()
  `;
  return rows.length > 0;
});

const messageOf = (row: TaskRow, messageId: string) => ({
  messageId,
  text: row.prompt,
  metadata: { [SCHEDULED_TASK_METADATA_KEY]: row.task_id },
});

/** Only a session this task's user created may satisfy a retry of its private external id. */
const startThread = Effect.fn("ScheduledTasks.startThread")(function* (
  access: Effect.Success<ReturnType<typeof serverAccess>>,
  row: TaskRow,
  messageId: string,
) {
  const { harness, config } = decodeNewSession(row.new_session);
  const { paddock, options } = yield* Queue.writerFor(row.user_id, access);
  const result = yield* call((signal) =>
    paddock.agent(access.agent.id).sessions.create(
      {
        externalId: messageId,
        ...(harness === undefined ? {} : { harness }),
        ...(row.cwd === null ? {} : { cwd: row.cwd }),
        config,
        metadata: { title: row.title },
        message: messageOf(row, messageId),
      },
      { signal, ...options },
    ),
  ).pipe(Effect.timeout(SEND_TIMEOUT));
  if (
    result.session.agentId !== row.agent_id ||
    result.session.deleted ||
    (!result.created && (yield* sessionCreator(access.owner, result.session.id)) !== row.user_id)
  ) {
    return { kind: "failed", error: NOT_YOURS, permanent: true } satisfies Delivery;
  }
  return { kind: "sent" } satisfies Delivery;
});

/**
 * A run to the task's thread. A thread at work, or with follow-ups waiting, gets the prompt in
 * its follow-up queue, to run as its own turn after them, as T3 queued it; an idle one gets it
 * now. A scheduled run is skipped while the task's earlier message still waits in that queue,
 * and fails while the queue is held with it.
 */
const sendToThread = Effect.fn("ScheduledTasks.sendToThread")(function* (
  access: Effect.Success<ReturnType<typeof sessionAccess>>,
  row: TaskRow,
  messageId: string,
  skipWhileQueued: boolean,
) {
  const { id: sessionId, summary } = access.session;
  const queued = yield* Queue.queuedWith(
    row.user_id,
    sessionId,
    SCHEDULED_TASK_METADATA_KEY,
    row.task_id,
  );
  if (skipWhileQueued && queued.matching) {
    return queued.held
      ? ({ kind: "failed", error: HELD, permanent: false } satisfies Delivery)
      : ({ kind: "skipped" } satisfies Delivery);
  }
  if (summary.running || summary.queued > 0 || queued.waiting > 0) {
    const turn = summary.lastTurn;
    const added = yield* Queue.appendMessage(
      row.user_id,
      sessionId,
      messageOf(row, messageId),
      turn !== null && turn.state !== "running" ? turn.id : null,
    );
    return added
      ? ({ kind: "sent" } satisfies Delivery)
      : ({ kind: "failed", error: QUEUE_FULL, permanent: false } satisfies Delivery);
  }
  const { paddock, options } = yield* Queue.writerFor(row.user_id, access);
  yield* call((signal) =>
    paddock.session(sessionId).send(messageOf(row, messageId), { signal, ...options }),
  ).pipe(Effect.timeout(SEND_TIMEOUT));
  return { kind: "sent" } satisfies Delivery;
});

/** Sends the task's prompt as its user while the task still holds this run's claim. */
const deliver = Effect.fn("ScheduledTasks.deliver")(
  function* (row: TaskRow, claim: string, messageId: string, skipWhileQueued: boolean) {
    const access = yield* taskAccess(row.user_id, row.agent_id, row.session_id);
    if (!(yield* holdsClaim(row.task_id, claim))) return { kind: "lost" } satisfies Delivery;
    return yield* Effect.gen(function* () {
      return "session" in access
        ? yield* sendToThread(access, row, messageId, skipWhileQueued)
        : yield* startThread(access, row, messageId);
    }).pipe(
      Effect.catch((error) =>
        Effect.map(Clock.currentTimeMillis, (now) => classify(row, error, now)),
      ),
    );
  },
  Effect.timeoutOrElse({ duration: DELIVER_TIMEOUT, orElse: () => Effect.fail(serverUnavailable) }),
);

const iso = (at: number | null) =>
  at === null ? null : DateTime.formatIso(DateTime.makeUnsafe(at));

/**
 * Writes how the run ended, if the task still holds this run's claim, and pushes it: a removal as
 * the whole list, anything else as the task's run state. A run now keeps the task's times.
 */
const finish = Effect.fn("ScheduledTasks.finish")(function* (
  row: Claimed,
  claim: string,
  outcome: Outcome,
  next: number | null,
  now: number,
  manual: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  const held = sql`task_id = ${row.task_id} AND claim = ${claim}`;
  const release = sql`claim = NULL, claimed_until = NULL, updated_at = now()`;
  const times = manual
    ? sql`next_run_at = next_run_at`
    : sql`next_run_at = ${iso(next)}::timestamptz, retry_at = NULL, attempts = 0`;
  const at = iso(now);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const changed = yield* (() => {
        switch (outcome.kind) {
          case "remove":
            return sql`DELETE FROM scheduled_tasks WHERE ${held} RETURNING task_id`;
          case "release":
            return sql`
              UPDATE scheduled_tasks SET claim = NULL,
                claimed_until = now() + ${outcome.pauseSeconds} * interval '1 second'
              WHERE ${held} RETURNING task_id`;
          case "retry":
            return sql`
              UPDATE scheduled_tasks SET attempts = attempts + 1,
                retry_at = ${iso(outcome.retryAt)}::timestamptz,
                next_run_at = ${iso(next)}::timestamptz, ${release}
              WHERE ${held} RETURNING task_id`;
          case "agentGone":
            return sql`
              UPDATE scheduled_tasks SET enabled = false, next_run_at = NULL, retry_at = NULL,
                attempts = 0, last_run_at = ${at}::timestamptz, last_run_status = 'failed',
                last_run_error = ${AGENT_GONE}, ${release}
              WHERE ${held} RETURNING task_id`;
          case "skipped":
            return sql`UPDATE scheduled_tasks SET ${times}, ${release} WHERE ${held} RETURNING task_id`;
          case "missed":
            return sql`
              UPDATE scheduled_tasks SET ${times}, last_run_status = 'failed',
                last_run_error = ${outcome.error}, ${release}
              WHERE ${held} RETURNING task_id`;
          case "sent":
            return sql`
              UPDATE scheduled_tasks SET ${times}, last_run_at = ${at}::timestamptz,
                last_run_status = 'succeeded', last_run_error = NULL, failures = 0, ${release}
              WHERE ${held} RETURNING task_id`;
          case "failed": {
            const counted = outcome.permanent ? 1 : 0;
            return sql`
              UPDATE scheduled_tasks SET ${times}, last_run_at = ${at}::timestamptz,
                last_run_status = 'failed', last_run_error = ${outcome.error},
                failures = failures + ${counted}, ${release}
              WHERE ${held} RETURNING task_id`.pipe(
              Effect.tap((rows) =>
                rows.length === 0 || row.failures + counted < PAUSE_AFTER_FAILURES
                  ? Effect.void
                  : sql`
                      UPDATE scheduled_tasks SET enabled = false, next_run_at = NULL,
                        retry_at = NULL, attempts = 0
                      WHERE task_id = ${row.task_id}`,
              ),
            );
          }
        }
      })();
      if (changed.length === 0 || outcome.kind === "retry" || outcome.kind === "release") return;
      yield* outcome.kind === "remove"
        ? publishTasks(row.user_id)
        : publishRun(row.user_id, row.task_id);
    }),
  );
});

const releaseClaim = (taskId: string, claim: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      UPDATE scheduled_tasks SET claim = NULL, claimed_until = NULL
      WHERE task_id = ${taskId} AND claim = ${claim}
    `,
  ).pipe(Effect.ignore);

/** Why a fixed-time slot was missed: the user signed out, Padcode was down, or it fell behind. */
const missedBecause = (row: TaskRow, dueAt: number, aliveSince: number) =>
  row.resumed_at !== null && row.resumed_at > dueAt
    ? MISSED.signedOut
    : aliveSince > dueAt
      ? MISSED.down
      : MISSED.behind;

/**
 * One due run of a claimed task, for the time it is due. A fixed-time slot missed by more than
 * the grace is skipped; a transient failure retries the same time with the same message id while
 * the retry limit allows, then counts as failed. An interval stays on its grid.
 */
const runScheduled = Effect.fn("ScheduledTasks.runScheduled")(function* (
  row: Claimed,
  claim: string,
  key: Uint8Array,
  aliveSince: number,
) {
  const now = yield* Clock.currentTimeMillis;
  const schedule = decodeSchedule(row.schedule);
  const zone = timeZoneOf(row.schedule_time_zone);
  const dueAt = row.next_run_at ?? now;
  const following = (fireAt: number) =>
    schedule.type === "once" ? null : followingRunAt(schedule, zone, fireAt, now);
  const done = (outcome: Outcome, next: number | null) =>
    finish(row, claim, outcome, next, now, false);
  if (row.attempts > 0 && now >= retryLimit(schedule, zone, dueAt)) {
    return yield* done({ kind: "failed", error: TOO_LATE, permanent: false }, following(dueAt));
  }
  const fireAt = row.attempts > 0 ? dueAt : fireTime(schedule, zone, dueAt, now);
  if (fireAt === null) {
    return yield* done(
      { kind: "missed", error: missedBecause(row, dueAt, aliveSince) },
      following(dueAt),
    );
  }
  const delivery = yield* deliver(
    row,
    claim,
    fireMessageId(key, row.task_id, fireAt),
    row.session_id !== null && schedule.type !== "once",
  ).pipe(Effect.catch((error) => Effect.succeed(classify(row, error, now))));
  switch (delivery.kind) {
    case "lost":
      return;
    case "signedOut":
      return yield* done({ kind: "release", pauseSeconds: SIGNED_OUT_PAUSE_SECONDS }, null);
    case "sent":
      return yield* done(
        schedule.type === "once" ? { kind: "remove" } : delivery,
        following(fireAt),
      );
    case "threadGone":
      return yield* done({ kind: "remove" }, null);
    case "transient": {
      const retryAt = Math.max(
        now + Math.min(RETRY_BASE_MS * 2 ** row.attempts, RETRY_CAP_MS),
        delivery.retryAt ?? 0,
      );
      return retryAt < retryLimit(schedule, zone, fireAt)
        ? yield* done({ kind: "retry", retryAt }, fireAt)
        : yield* done(
            { kind: "failed", error: delivery.error, permanent: false },
            following(fireAt),
          );
    }
    default:
      return yield* done(delivery, following(fireAt));
  }
});

const claimColumns = `${TASK_COLUMNS}, u.schedule_time_zone`;

/**
 * Claims the tasks due now, across replicas, and runs them, a batch after another until one is
 * not full. `users` narrows it to some users' tasks.
 */
export const runDue = Effect.fn("ScheduledTasks.runDue")(function* (
  options: { readonly users?: ReadonlyArray<string> } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const key = yield* messageKey;
  const scope =
    options.users === undefined ? sql`` : sql`AND t.user_id IN ${sql.in(options.users)}`;
  const [runner] = yield* sql<{ readonly alive_since: number }>`
    UPDATE scheduled_task_runner SET
      alive_since = CASE WHEN scanned_at < now() - ${RUNNER_DOWN_SECONDS} * interval '1 second'
        THEN now() ELSE alive_since END,
      scanned_at = now()
    RETURNING (extract(epoch FROM alive_since) * 1000)::float8 AS alive_since
  `;
  yield* sql`
    UPDATE scheduled_tasks t SET waiting_sign_in = false, resumed_at = now()
    FROM users u
    WHERE t.waiting_sign_in AND u.user_id = t.user_id AND u.signed_out_at IS NULL ${scope}
  `;
  yield* sql`
    UPDATE scheduled_tasks t SET waiting_sign_in = true
    FROM users u
    WHERE t.enabled AND NOT t.waiting_sign_in AND COALESCE(t.retry_at, t.next_run_at) <= now()
      AND u.user_id = t.user_id AND u.signed_out_at IS NOT NULL ${scope}
  `;
  const aliveSince = runner?.alive_since ?? 0;
  for (;;) {
    const claim = randomToken(16);
    const rows = yield* sql<Claimed>`
      WITH due AS (
        SELECT t.task_id FROM scheduled_tasks t
        WHERE t.enabled AND NOT t.waiting_sign_in
          AND COALESCE(t.retry_at, t.next_run_at) <= now()
          AND (t.claimed_until IS NULL OR t.claimed_until < now()) ${scope}
        ORDER BY COALESCE(t.retry_at, t.next_run_at) LIMIT ${BATCH}
        FOR UPDATE OF t SKIP LOCKED
      )
      UPDATE scheduled_tasks t
      SET claim = ${claim}, claimed_until = now() + ${CLAIM_SECONDS} * interval '1 second'
      FROM due, users u
      WHERE t.task_id = due.task_id AND u.user_id = t.user_id AND u.signed_out_at IS NULL
      RETURNING ${sql.unsafe(claimColumns)}
    `;
    yield* Effect.forEach(
      rows,
      (row) =>
        runScheduled(row, claim, key, aliveSince).pipe(
          Effect.onInterrupt(() => releaseClaim(row.task_id, claim)),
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
    if (rows.length < BATCH) return;
  }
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
  const delivery = yield* deliver(row, claim, newMessageId(), false).pipe(
    Effect.onError(() => releaseClaim(taskId, claim)),
  );
  const now = yield* Clock.currentTimeMillis;
  const done = (outcome: Outcome) => finish(row, claim, outcome, null, now, true);
  switch (delivery.kind) {
    case "lost":
      return yield* running;
    case "signedOut":
      yield* done({ kind: "release", pauseSeconds: 0 });
      return yield* signedOut;
    case "threadGone":
      yield* done({ kind: "remove" });
      return yield* threadGone;
    case "agentGone":
      yield* done(delivery);
      return yield* notFound;
    case "transient":
      yield* done({ kind: "failed", error: delivery.error, permanent: false });
      break;
    default:
      yield* done(delivery);
  }
  const [updated] = yield* sql<TaskRow>`
    SELECT ${sql.unsafe(TASK_COLUMNS)} FROM scheduled_tasks t
    WHERE t.task_id = ${taskId} AND t.user_id = ${userId}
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

/** Pauses the user's tasks on agents that are no longer among their Padcode agents. */
export const pauseLeftAgents = Effect.fn("ScheduledTasks.pauseLeftAgents")(function* (
  userId: string,
  agentIds: ReadonlySet<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const tasks = yield* sql<{ readonly task_id: string; readonly agent_id: string }>`
        SELECT task_id, agent_id FROM scheduled_tasks WHERE user_id = ${userId} AND enabled
        FOR UPDATE
      `;
      const left = tasks.filter((task) => !agentIds.has(task.agent_id));
      if (left.length === 0) return;
      yield* sql`
        UPDATE scheduled_tasks SET enabled = false, next_run_at = NULL, retry_at = NULL,
          attempts = 0, claim = NULL, claimed_until = NULL, last_run_error = ${AGENT_LEFT},
          updated_at = now()
        WHERE task_id IN ${sql.in(left.map((task) => task.task_id))}
      `;
      yield* publishTasks(userId);
    }),
  );
});

/**
 * Keeps the user's tasks in step with their threads and agents: a deleted thread's tasks go, as
 * T3 removed them, and tasks on an agent that left the user's Padcode agents pause.
 */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return handler({
    name: "scheduledTasks",
    types: [],
    deleted: (sessionId, context) =>
      dropThreadTasks(context.userId, sessionId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ),
    agents: (context, agentIds) =>
      pauseLeftAgents(context.userId, agentIds).pipe(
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
