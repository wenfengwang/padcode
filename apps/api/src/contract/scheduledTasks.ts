import * as Schema from "effect/Schema";

import { SessionId } from "./readState.ts";

export const SCHEDULED_TASK_MIN_INTERVAL_MS = 60_000;
export const SCHEDULED_TASKS_PER_USER = 100;
export const SCHEDULED_TASK_TITLE_MAX_LENGTH = 200;

const ISO_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

const NonEmpty = Schema.String.check(
  Schema.makeFilter((value) => value.trim() !== "" || "Expected a non-empty string"),
);

export const ScheduledTaskSchedule = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("interval"),
    everyMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(SCHEDULED_TASK_MIN_INTERVAL_MS)),
  }),
  Schema.Struct({
    type: Schema.Literal("fixed_time"),
    timeOfDay: Schema.String.check(Schema.isPattern(/^([01]?\d|2[0-3]):([0-5]\d)$/)),
    weekdays: Schema.optionalKey(
      Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("once"),
    runAt: Schema.String.check(
      Schema.makeFilter(
        (value) =>
          (ISO_WITH_OFFSET.test(value) && !Number.isNaN(Date.parse(value))) ||
          "Expected an ISO date and time with an offset",
      ),
    ),
  }),
]);
export type ScheduledTaskSchedule = typeof ScheduledTaskSchedule.Type;

/** The create of a thread a run starts, as a client creates a new thread on the agent. */
export const ScheduledTaskNewSession = Schema.Struct({
  harness: Schema.optionalKey(NonEmpty),
  config: Schema.Struct({
    model: Schema.optionalKey(NonEmpty),
    effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high", "xhigh", "max"])),
    permissionMode: Schema.optionalKey(Schema.Literals(["bypass", "auto", "workspace"])),
  }),
});
export type ScheduledTaskNewSession = typeof ScheduledTaskNewSession.Type;

const ScheduledTaskFields = {
  agentId: NonEmpty,
  /** The working directory of the task's threads as a session's create takes it; null is the agent's workspace. */
  cwd: Schema.NullOr(NonEmpty),
  /** The thread each run sends to; null starts a new thread on every run. */
  sessionId: Schema.NullOr(SessionId),
  title: NonEmpty.check(Schema.isMaxLength(SCHEDULED_TASK_TITLE_MAX_LENGTH)),
  prompt: NonEmpty,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskSchedule,
  newSession: ScheduledTaskNewSession,
};

/**
 * Body of `POST /scheduled-tasks` and `PUT /scheduled-tasks/:id`. `timeZone` is the saving
 * device's IANA zone; saving a fixed-time task makes it the user's schedule zone.
 */
export const ScheduledTaskInput = Schema.Struct({
  ...ScheduledTaskFields,
  timeZone: NonEmpty,
});
export type ScheduledTaskInput = typeof ScheduledTaskInput.Type;

export const ScheduledTaskEnabled = Schema.Struct({ enabled: Schema.Boolean });

/**
 * A scheduled task of the signed-in user. A run sends `prompt` as the user to the task's thread,
 * or to a new thread, at each time of `schedule`; `nextRunAt` is null while it is paused or has
 * no time left. `lastRunError` is the server's English reason.
 */
export const ScheduledTask = Schema.Struct({
  id: Schema.String,
  ...ScheduledTaskFields,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  nextRunAt: Schema.NullOr(Schema.String),
  lastRunAt: Schema.NullOr(Schema.String),
  lastRunStatus: Schema.Literals(["never", "succeeded", "failed"]),
  lastRunError: Schema.NullOr(Schema.String),
});
export type ScheduledTask = typeof ScheduledTask.Type;

/** The user's tasks, oldest first, and the IANA zone their fixed-time schedules run in. */
export const ScheduledTaskList = Schema.Struct({
  tasks: Schema.Array(ScheduledTask),
  timeZone: Schema.NullOr(Schema.String),
});
export type ScheduledTaskList = typeof ScheduledTaskList.Type;

/** The metadata key of a message a scheduled task sent: the task's id. */
export const SCHEDULED_TASK_METADATA_KEY = "scheduledTask";
