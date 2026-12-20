import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  type ScheduledTask,
  type ScheduledTaskList,
  ScheduledTaskNewSession,
  ScheduledTaskSchedule,
} from "../contract/scheduledTasks.ts";
import * as Events from "../events.ts";
import { serverAccess, sessionAccess } from "../servers.ts";
import { nextRunAt, timeZoneOf } from "./schedule.ts";

export interface TaskRow {
  readonly task_id: string;
  readonly user_id: string;
  readonly agent_id: string;
  readonly cwd: string | null;
  readonly session_id: string | null;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly schedule: unknown;
  readonly new_session: unknown;
  readonly attempts: number;
  readonly failures: number;
  readonly last_run_status: ScheduledTask["lastRunStatus"];
  readonly last_run_error: string | null;
  readonly next_run_at: number | null;
  readonly retry_at: number | null;
  readonly last_run_at: number | null;
  readonly resumed_at: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

const ms = (column: string) => `(extract(epoch FROM t.${column}) * 1000)::float8 AS ${column}`;

export const TASK_COLUMNS = [
  "t.task_id, t.user_id, t.agent_id, t.cwd, t.session_id, t.title, t.prompt, t.enabled",
  "t.schedule, t.new_session, t.attempts, t.failures, t.last_run_status, t.last_run_error",
  ...["next_run_at", "retry_at", "last_run_at", "resumed_at", "created_at", "updated_at"].map(ms),
].join(", ");

export const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
export const decodeNewSession = Schema.decodeUnknownSync(ScheduledTaskNewSession);
const isoOf = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
const iso = (at: number | null) => (at === null ? null : isoOf(at));

export const toTask = (row: TaskRow): ScheduledTask => ({
  id: row.task_id,
  agentId: row.agent_id,
  cwd: row.cwd,
  sessionId: row.session_id,
  title: row.title,
  prompt: row.prompt,
  enabled: row.enabled,
  schedule: decodeSchedule(row.schedule),
  newSession: decodeNewSession(row.new_session),
  createdAt: isoOf(row.created_at),
  updatedAt: isoOf(row.updated_at),
  nextRunAt: iso(row.next_run_at),
  lastRunAt: iso(row.last_run_at),
  lastRunStatus: row.last_run_status,
  lastRunError: row.last_run_error,
});

export const userTimeZone = Effect.fn("ScheduledTasks.userTimeZone")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly schedule_time_zone: string | null }>`
    SELECT schedule_time_zone FROM users WHERE user_id = ${userId}
  `;
  return row?.schedule_time_zone ?? null;
});

export const taskAccess = Effect.fn("ScheduledTasks.access")(function* (
  userId: string,
  agentId: string,
  sessionId: string | null,
) {
  return sessionId === null
    ? yield* serverAccess(userId, agentId)
    : yield* sessionAccess(userId, sessionId, agentId);
});

// A change to one task publishes the whole list. Don't republish a removed member's other tasks.
const visible = `EXISTS (
  SELECT 1 FROM servers s WHERE s.agent_id = t.agent_id AND (s.owner_id = t.user_id OR EXISTS (
    SELECT 1 FROM server_members m WHERE m.agent_id = t.agent_id AND m.user_id = t.user_id
  ))
)`;

export const listTasks = Effect.fn("ScheduledTasks.list")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<TaskRow>`
    SELECT ${sql.unsafe(TASK_COLUMNS)} FROM scheduled_tasks t
    WHERE t.user_id = ${userId} AND ${sql.unsafe(visible)} ORDER BY t.created_at, t.task_id
  `;
  return {
    tasks: rows.map(toTask),
    timeZone: yield* userTimeZone(userId),
  } satisfies ScheduledTaskList;
});

/** Pushes the user's list to their devices; call it in the transaction that changed it. */
export const publishTasks = Effect.fn("ScheduledTasks.publish")(function* (userId: string) {
  const list = yield* listTasks(userId);
  yield* Events.publish(userId, { type: "scheduledTasks.changed", list });
  return list;
});

/** Pushes one task's run state to the user's devices; call it in the transaction of the run. */
export const publishRun = Effect.fn("ScheduledTasks.publishRun")(function* (
  userId: string,
  taskId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<TaskRow>`
    SELECT ${sql.unsafe(TASK_COLUMNS)} FROM scheduled_tasks t
    WHERE t.task_id = ${taskId} AND t.user_id = ${userId} AND ${sql.unsafe(visible)}
  `;
  if (row === undefined) return;
  const { id, enabled, nextRunAt, lastRunAt, lastRunStatus, lastRunError } = toTask(row);
  yield* Events.publish(userId, {
    type: "scheduledTasks.run",
    run: { id, enabled, nextRunAt, lastRunAt, lastRunStatus, lastRunError },
  });
});

/** Moves every enabled fixed-time task of the user to its next time in `zone`. */
export const rescheduleFixedTimes = Effect.fn("ScheduledTasks.rescheduleFixedTimes")(function* (
  userId: string,
  zone: string | null,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly task_id: string; readonly schedule: unknown }>`
    SELECT task_id, schedule FROM scheduled_tasks
    WHERE user_id = ${userId} AND enabled AND schedule->>'type' = 'fixed_time'
    FOR UPDATE
  `;
  for (const row of rows) {
    const next = nextRunAt(decodeSchedule(row.schedule), timeZoneOf(zone), now);
    yield* sql`
      UPDATE scheduled_tasks
      SET next_run_at = ${iso(next)}::timestamptz, retry_at = NULL, attempts = 0,
        claim = NULL, claimed_until = NULL, updated_at = now()
      WHERE task_id = ${row.task_id}
    `;
  }
});
