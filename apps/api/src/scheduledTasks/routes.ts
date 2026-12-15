import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "../auth.ts";
import {
  SCHEDULED_TASKS_PER_USER,
  ScheduledTaskEnabled,
  ScheduledTaskInput,
} from "../contract/scheduledTasks.ts";
import { randomToken } from "../crypto.ts";
import { ApiError } from "../http.ts";
import { notFound, ownedAgent, ownedSessionAgent, userPaddock } from "../paddock.ts";
import { sessionCreator } from "../sessionCreator.ts";
import { runNow } from "./runner.ts";
import { isTimeZone, nextRunAt, sameSchedule, timeZoneOf } from "./schedule.ts";
import {
  decodeSchedule,
  listTasks,
  publishTasks,
  rescheduleFixedTimes,
  TASK_COLUMNS,
  type TaskRow,
  toTask,
} from "./store.ts";

const noStore = { "cache-control": "no-store" };
const json = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: noStore });

const invalid = (message: string) =>
  new ApiError({ status: 422, code: "invalid_request", message });

const MAX_BODY_BYTES = 64 * 1024;

const readInput = HttpServerRequest.schemaBodyJson(ScheduledTaskInput, {
  onExcessProperty: "error",
}).pipe(
  Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
  Effect.mapError(
    (error) => new ApiError({ status: 400, code: "invalid_request", message: error.message }),
  ),
);

const readEnabled = HttpServerRequest.schemaBodyJson(ScheduledTaskEnabled, {
  onExcessProperty: "error",
}).pipe(
  Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
  Effect.mapError(
    () => new ApiError({ status: 400, code: "invalid_request", message: "Expected {enabled}" }),
  ),
);

const taskId = Effect.map(HttpRouter.params, ({ id }) => id ?? "");

const inFuture = (input: ScheduledTaskInput, now: number) =>
  input.schedule.type !== "once" || Date.parse(input.schedule.runAt) > now;

/**
 * A save the user may make: a known zone, a one-time task still ahead, an agent of theirs and,
 * for a thread, one on that agent that they started (the same fact auto-settle goes by).
 */
const validate = Effect.fn("ScheduledTasks.validate")(function* (
  input: ScheduledTaskInput,
  now: number,
) {
  if (!isTimeZone(input.timeZone)) return yield* invalid(`Unknown time zone ${input.timeZone}`);
  if (input.enabled && !inFuture(input, now)) return yield* invalid("Pick a time in the future.");
  const user = yield* userPaddock;
  yield* ownedAgent(user, input.agentId).pipe(
    Effect.catchIf(
      (error) => error.status === 404,
      () => Effect.fail(invalid("The agent is not one of yours.")),
    ),
  );
  if (input.sessionId === null) return;
  const agent = yield* ownedSessionAgent(user, input.sessionId).pipe(
    Effect.catchIf(
      (error) => error.status === 404,
      () => Effect.fail(invalid("The thread does not exist.")),
    ),
  );
  if (agent.id !== input.agentId) return yield* invalid("The thread is on another agent.");
  if ((yield* sessionCreator(user, input.sessionId)) !== user.userId) {
    return yield* invalid("You can only schedule into threads you started.");
  }
});

/**
 * The user's schedule zone after this save: saving a fixed-time task makes the saving device's
 * zone theirs and moves their fixed-time tasks to it.
 */
const zoneAfterSave = Effect.fn("ScheduledTasks.zoneAfterSave")(function* (
  userId: string,
  input: ScheduledTaskInput,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly schedule_time_zone: string | null }>`
    SELECT schedule_time_zone FROM users WHERE user_id = ${userId} FOR UPDATE
  `;
  const zone = row?.schedule_time_zone ?? null;
  if (input.schedule.type !== "fixed_time" || zone === input.timeZone) {
    return { zone, changed: false };
  }
  yield* sql`UPDATE users SET schedule_time_zone = ${input.timeZone} WHERE user_id = ${userId}`;
  yield* rescheduleFixedTimes(userId, input.timeZone, now);
  return { zone: input.timeZone, changed: true };
});

const iso = (at: number | null) =>
  at === null ? null : DateTime.formatIso(DateTime.makeUnsafe(at));

const columns = (input: ScheduledTaskInput) => ({
  agent_id: input.agentId,
  cwd: input.cwd,
  session_id: input.sessionId,
  title: input.title.trim(),
  prompt: input.prompt,
  enabled: input.enabled,
  schedule: JSON.stringify(input.schedule),
  new_session: JSON.stringify(input.newSession),
});

const create = Effect.gen(function* () {
  const user = yield* Auth.CurrentUser;
  const input = yield* readInput;
  const now = yield* Clock.currentTimeMillis;
  yield* validate(input, now);
  const sql = yield* SqlClient.SqlClient;
  const task = yield* sql.withTransaction(
    Effect.gen(function* () {
      const { zone } = yield* zoneAfterSave(user.userId, input, now);
      const [count] = yield* sql<{ readonly count: number }>`
        SELECT count(*)::int AS count FROM scheduled_tasks WHERE user_id = ${user.userId}
      `;
      if ((count?.count ?? 0) >= SCHEDULED_TASKS_PER_USER) {
        return yield* invalid(`You can have up to ${SCHEDULED_TASKS_PER_USER} scheduled tasks.`);
      }
      const next = input.enabled ? nextRunAt(input.schedule, timeZoneOf(zone), now) : null;
      const values = columns(input);
      const [row] = yield* sql<TaskRow>`
        INSERT INTO scheduled_tasks AS t (task_id, user_id, agent_id, cwd, session_id, title,
          prompt, enabled, schedule, new_session, next_run_at)
        VALUES (${`sct_${randomToken(16)}`}, ${user.userId}, ${values.agent_id}, ${values.cwd},
          ${values.session_id}, ${values.title}, ${values.prompt}, ${values.enabled},
          ${values.schedule}::jsonb, ${values.new_session}::jsonb, ${iso(next)}::timestamptz)
        RETURNING ${sql.unsafe(TASK_COLUMNS)}
      `;
      yield* publishTasks(user.userId);
      return toTask(row!);
    }),
  );
  return json(task);
});

const update = Effect.gen(function* () {
  const user = yield* Auth.CurrentUser;
  const id = yield* taskId;
  const input = yield* readInput;
  const now = yield* Clock.currentTimeMillis;
  yield* validate(input, now);
  const sql = yield* SqlClient.SqlClient;
  const task = yield* sql.withTransaction(
    Effect.gen(function* () {
      const [current] = yield* sql<TaskRow>`
        SELECT ${sql.unsafe(TASK_COLUMNS)} FROM scheduled_tasks t
        WHERE t.task_id = ${id} AND t.user_id = ${user.userId} FOR UPDATE
      `;
      if (current === undefined) return yield* notFound;
      const { zone, changed } = yield* zoneAfterSave(user.userId, input, now);
      const kept =
        current.enabled &&
        input.enabled &&
        !changed &&
        current.next_run_at !== null &&
        sameSchedule(decodeSchedule(current.schedule), input.schedule);
      const next = !input.enabled
        ? null
        : kept
          ? current.next_run_at
          : nextRunAt(input.schedule, timeZoneOf(zone), now);
      const values = columns(input);
      const [row] = yield* sql<TaskRow>`
        UPDATE scheduled_tasks AS t SET agent_id = ${values.agent_id}, cwd = ${values.cwd},
          session_id = ${values.session_id}, title = ${values.title}, prompt = ${values.prompt},
          enabled = ${values.enabled}, schedule = ${values.schedule}::jsonb,
          new_session = ${values.new_session}::jsonb, next_run_at = ${iso(next)}::timestamptz,
          retry_at = CASE WHEN ${kept} THEN retry_at END,
          attempts = CASE WHEN ${kept} THEN attempts ELSE 0 END,
          claim = NULL, claimed_until = NULL, updated_at = now()
        WHERE t.task_id = ${id}
        RETURNING ${sql.unsafe(TASK_COLUMNS)}
      `;
      yield* publishTasks(user.userId);
      return toTask(row!);
    }),
  );
  return json(task);
});

const setEnabled = Effect.gen(function* () {
  const user = yield* Auth.CurrentUser;
  const id = yield* taskId;
  const { enabled } = yield* readEnabled;
  const now = yield* Clock.currentTimeMillis;
  const sql = yield* SqlClient.SqlClient;
  const task = yield* sql.withTransaction(
    Effect.gen(function* () {
      const [current] = yield* sql<TaskRow & { readonly schedule_time_zone: string | null }>`
        SELECT ${sql.unsafe(TASK_COLUMNS)}, u.schedule_time_zone
        FROM scheduled_tasks t JOIN users u USING (user_id)
        WHERE t.task_id = ${id} AND t.user_id = ${user.userId} FOR UPDATE OF t
      `;
      if (current === undefined) return yield* notFound;
      if (current.enabled === enabled) return toTask(current);
      const schedule = decodeSchedule(current.schedule);
      if (enabled && schedule.type === "once" && Date.parse(schedule.runAt) <= now) {
        return yield* invalid("Pick a time in the future.");
      }
      const next = enabled
        ? nextRunAt(schedule, timeZoneOf(current.schedule_time_zone), now)
        : null;
      const [row] = yield* sql<TaskRow>`
        UPDATE scheduled_tasks AS t SET enabled = ${enabled},
          next_run_at = ${iso(next)}::timestamptz, retry_at = NULL, attempts = 0,
          claim = NULL, claimed_until = NULL, updated_at = now()
        WHERE t.task_id = ${id}
        RETURNING ${sql.unsafe(TASK_COLUMNS)}
      `;
      yield* publishTasks(user.userId);
      return toTask(row!);
    }),
  );
  return json(task);
});

const remove = Effect.gen(function* () {
  const user = yield* Auth.CurrentUser;
  const id = yield* taskId;
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const removed = yield* sql`
        DELETE FROM scheduled_tasks WHERE task_id = ${id} AND user_id = ${user.userId}
        RETURNING task_id
      `;
      if (removed.length === 0) return yield* notFound;
      yield* publishTasks(user.userId);
    }),
  );
  return HttpServerResponse.empty({ status: 204 });
});

const list = Effect.gen(function* () {
  const user = yield* Auth.CurrentUser;
  return json(yield* listTasks(user.userId));
});

const run = Effect.gen(function* () {
  const user = yield* Auth.CurrentUser;
  return json(yield* runNow(user.userId, yield* taskId));
});

export const layer = Layer.mergeAll(
  HttpRouter.add("GET", "/scheduled-tasks", list),
  HttpRouter.add("POST", "/scheduled-tasks", create),
  HttpRouter.add("PUT", "/scheduled-tasks/:id", update),
  HttpRouter.add("PATCH", "/scheduled-tasks/:id", setEnabled),
  HttpRouter.add("DELETE", "/scheduled-tasks/:id", remove),
  HttpRouter.add("POST", "/scheduled-tasks/:id/run", run),
).pipe(Layer.provide(Auth.layerMiddleware));
