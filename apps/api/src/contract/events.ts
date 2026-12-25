import * as Schema from "effect/Schema";

import { GitHubStatus, PullRequestStatus } from "./github.ts";
import { SessionQueue } from "./queue.ts";
import { ReadState } from "./readState.ts";
import { ScheduledTaskList, ScheduledTaskRun } from "./scheduledTasks.ts";
import { Settings } from "./settings.ts";

export const ServersChanged = Schema.Struct({ type: Schema.Literal("servers.changed") });

export const SettingsChanged = Schema.Struct({
  type: Schema.Literal("settings.changed"),
  settings: Settings,
});

/** Invalidate GET /voice/config without putting any key material in the event log. */
export const VoiceChanged = Schema.Struct({ type: Schema.Literal("voice.changed") });

export const ReadStateChanged = Schema.Struct({
  type: Schema.Literal("readState.changed"),
  readState: ReadState,
});

/** The user's GitHub connection changed: connected, disconnected, or the token was refused. */
export const GitHubChanged = Schema.Struct({
  type: Schema.Literal("github.changed"),
  github: GitHubStatus,
});

/** A pull request a thread links changed on GitHub. */
export const PullRequestStatusChanged = Schema.Struct({
  type: Schema.Literal("github.pr.status"),
  pullRequest: PullRequestStatus,
});

/** The thread no longer links the pull request under `key`, or it cannot be read: drop its status. */
export const PullRequestStatusRemoved = Schema.Struct({
  type: Schema.Literal("github.pr.removed"),
  sessionId: Schema.String,
  key: Schema.String,
});

/** A thread's follow-up queue changed: the whole queue as it is now. */
export const QueueChanged = Schema.Struct({
  type: Schema.Literal("queue.changed"),
  queue: SessionQueue,
});

/** The user's scheduled tasks changed: the whole list as it is now. */
export const ScheduledTasksChanged = Schema.Struct({
  type: Schema.Literal("scheduledTasks.changed"),
  list: ScheduledTaskList,
});

/** A run of one scheduled task ended, or was put off: the task's run state as it is now. */
export const ScheduledTaskRan = Schema.Struct({
  type: Schema.Literal("scheduledTasks.run"),
  run: ScheduledTaskRun,
});

/**
 * A change to the user's own Padcode data, pushed on `GET /events` to all their devices. Each
 * member is tagged by `type`; a lane that adds Padcode data appends its member here and publishes
 * it with `Events.publish` in the transaction that makes the change. Clients ignore types they do
 * not know.
 */
export const UserEvent = Schema.Union([
  ServersChanged,
  SettingsChanged,
  VoiceChanged,
  ReadStateChanged,
  GitHubChanged,
  PullRequestStatusChanged,
  PullRequestStatusRemoved,
  QueueChanged,
  ScheduledTasksChanged,
  ScheduledTaskRan,
]);
export type UserEvent = typeof UserEvent.Type;

/**
 * Sent once per connection after any backlog: the stream is live from `cursor` on. A client
 * without a cursor connects first, then loads its state, then applies the events that follow.
 */
export const Ready = Schema.Struct({ type: Schema.Literal("ready"), cursor: Schema.Int });

/**
 * The requested cursor is no longer covered (events expired, or the cursor is unknown): reload
 * all state, then continue from `cursor`.
 */
export const Resync = Schema.Struct({ type: Schema.Literal("resync"), cursor: Schema.Int });

/**
 * The `data` of every message on `GET /events` (Server-Sent Events). Stored events carry their
 * cursor as the SSE `id`; resume with the `Last-Event-ID` header or `?since=<cursor>`.
 */
export const EventMessage = Schema.Union([UserEvent, Ready, Resync]);
export type EventMessage = typeof EventMessage.Type;
