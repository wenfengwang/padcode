import { messageIdFrom } from "@paddockai/server";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import type { ScheduledTaskSchedule } from "../contract/scheduledTasks.ts";
import { hmacSha256 } from "../crypto.ts";

/** How late a fixed-time run may still start; a slot missed by more is skipped. */
export const MISSED_FIXED_TIME_GRACE_MS = 10 * 60_000;

const timeOfDay = (value: string) => {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return match === null ? null : { hour: Number(match[1]), minute: Number(match[2]) };
};

export const timeZoneOf = (zone: string | null): DateTime.TimeZone =>
  Option.getOrElse(Option.flatMap(Option.fromNullishOr(zone), DateTime.zoneFromString), () =>
    DateTime.zoneMakeOffset(0),
  );

export const isTimeZone = (zone: string) => Option.isSome(DateTime.zoneMakeNamed(zone));

/**
 * The first time of `schedule` after `from` (ms), or null when it has none. An interval counts
 * elapsed time from `from`; a fixed time is the wall clock of `zone`, a skipped wall time running
 * as late as the clock change moved it and a repeated one running once, at the earlier time.
 */
export function nextRunAt(
  schedule: ScheduledTaskSchedule,
  zone: DateTime.TimeZone,
  from: number,
): number | null {
  if (schedule.type === "interval") return from + schedule.everyMs;
  if (schedule.type === "once") {
    const runAt = Date.parse(schedule.runAt);
    return runAt > from ? runAt : null;
  }
  const time = timeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  const weekdays =
    schedule.weekdays !== undefined && schedule.weekdays.length > 0
      ? new Set(schedule.weekdays)
      : null;
  const start = DateTime.makeZonedUnsafe(from, { timeZone: zone });
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = DateTime.mutate(
      DateTime.add(start, { days: offset }),
      (date) => date.setUTCHours(time.hour, time.minute, 0, 0),
      { disambiguation: "compatible" },
    );
    if (DateTime.toEpochMillis(candidate) <= from) continue;
    if (weekdays !== null && !weekdays.has(DateTime.toParts(candidate).weekDay)) continue;
    return DateTime.toEpochMillis(candidate);
  }
  return null;
}

/**
 * The time a due run sends for: `dueAt`, or for a fixed-time slot missed by more than the grace,
 * the slot `now` is still within the grace of; null when there is none, so the run is skipped.
 */
export function fireTime(
  schedule: ScheduledTaskSchedule,
  zone: DateTime.TimeZone,
  dueAt: number,
  now: number,
): number | null {
  if (schedule.type !== "fixed_time" || now - dueAt <= MISSED_FIXED_TIME_GRACE_MS) return dueAt;
  const slot = nextRunAt(schedule, zone, now - MISSED_FIXED_TIME_GRACE_MS - 1);
  return slot !== null && slot <= now ? slot : null;
}

/**
 * The time after a run for `fireAt` ended at `now`: an interval stays on its grid from `fireAt`,
 * skipping the times already past; a fixed time is the next slot after both; a one-time task has
 * none.
 */
export function followingRunAt(
  schedule: ScheduledTaskSchedule,
  zone: DateTime.TimeZone,
  fireAt: number,
  now: number,
): number | null {
  if (schedule.type === "interval") {
    return fireAt + Math.ceil((now - fireAt + 1) / schedule.everyMs) * schedule.everyMs;
  }
  return nextRunAt(schedule, zone, Math.max(fireAt, now));
}

const ONCE_RETRY_WINDOW_MS = 60 * 60_000;

/**
 * How long a run for `fireAt` may still be retried: until the task's next time, a fixed time no
 * later than its grace, a one-time task for an hour.
 */
export function retryLimit(
  schedule: ScheduledTaskSchedule,
  zone: DateTime.TimeZone,
  fireAt: number,
): number {
  if (schedule.type === "once") return fireAt + ONCE_RETRY_WINDOW_MS;
  if (schedule.type === "interval") return fireAt + schedule.everyMs;
  return Math.min(
    fireAt + MISSED_FIXED_TIME_GRACE_MS,
    nextRunAt(schedule, zone, fireAt) ?? Number.POSITIVE_INFINITY,
  );
}

/**
 * The message id of the run of `taskId` for the time `fireAt`: every retry sends the same, and
 * only the server, which holds `key`, can tell it in advance.
 */
export const fireMessageId = (key: Uint8Array, taskId: string, fireAt: number) =>
  messageIdFrom(
    hmacSha256(
      key,
      `padcode.scheduled-task:${taskId}:${DateTime.formatIso(DateTime.makeUnsafe(fireAt))}`,
    ).toString("hex"),
  );

const scheduleKey = (schedule: ScheduledTaskSchedule) => {
  if (schedule.type === "interval") return `interval:${schedule.everyMs}`;
  if (schedule.type === "once") return `once:${Date.parse(schedule.runAt)}`;
  const time = timeOfDay(schedule.timeOfDay);
  const days = [...new Set(schedule.weekdays ?? [])].toSorted((a, b) => a - b);
  return `fixed_time:${time?.hour}:${time?.minute}:${days.length === 0 || days.length === 7 ? "daily" : days.join(",")}`;
};

/** Whether two schedules fire at the same times, so an edit keeps the task's next time. */
export const sameSchedule = (a: ScheduledTaskSchedule, b: ScheduledTaskSchedule) =>
  scheduleKey(a) === scheduleKey(b);
