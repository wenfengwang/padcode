import type { KnownEvent } from "@paddockai/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import type { PushKind } from "../contract/push.ts";
import { call } from "../paddock.ts";
import { handler } from "../streams/handlers.ts";
import {
  MAX_BODY,
  MAX_TITLE,
  type Notification,
  type PushUnavailable,
  type SendOutcome,
  truncate,
} from "./notification.ts";
import { PushSenders } from "./senders.ts";

const STALE_AFTER_MS = 5 * 60_000;
const QUESTION_STALE_AFTER_MS = 24 * 60 * 60_000;
const RETRY = { times: 1, schedule: Schedule.spaced("1 second") };

type PushEvent = Extract<
  KnownEvent,
  {
    type:
      | "session.turn.ended"
      | "session.question.asked"
      | "session.task.ended"
      | "session.thread.ended";
  }
>;

type BackgroundEnd = Extract<PushEvent, { type: "session.task.ended" | "session.thread.ended" }>;

type Send = (notification: Notification) => Effect.Effect<SendOutcome, PushUnavailable>;

interface DeviceRow {
  readonly device_id: string;
  readonly platform: "ios" | "android";
  readonly token: string;
  readonly app_id: string;
  readonly environment: "sandbox" | "production" | null;
  readonly version: string;
}

const kindOf = (event: PushEvent): PushKind | undefined => {
  if (event.type === "session.question.asked") return "question";
  if (event.type !== "session.turn.ended") return "turn.completed";
  switch (event.data.outcome) {
    case "completed":
      return "turn.completed";
    case "failed":
      return "turn.failed";
    default:
      return undefined;
  }
};

const LABEL_MAX = 80;

const label = (text: string | null | undefined) => {
  const line = text?.trim().split("\n")[0]?.trim();
  if (!line) return "";
  const chars = Array.from(line);
  return ` "${chars.length <= LABEL_MAX ? line : `${chars.slice(0, LABEL_MAX - 1).join("")}…`}"`;
};

const backgroundReport = (
  event: BackgroundEnd,
  snapshot: {
    readonly tasks: ReadonlyArray<{
      readonly id: string;
      readonly kind: string;
      readonly description: string | null;
      readonly command: string | null;
    }>;
    readonly threads: ReadonlyArray<{ readonly id: string; readonly description: string | null }>;
  },
) => {
  const outcome = event.data.outcome;
  const verb = outcome === "failed" ? "failed" : outcome === "stopped" ? "was stopped" : "finished";
  if (event.type === "session.thread.ended") {
    const thread = snapshot.threads.find((candidate) => candidate.id === event.threadId);
    return `Subagent${label(thread?.description)} ${verb}`;
  }
  const task = snapshot.tasks.find((candidate) => candidate.id === event.data.taskId);
  const noun =
    task?.kind === "monitor" ? "Monitor" : task?.kind === "shell" ? "Command" : "Background task";
  const exit = event.data.exitCode === null ? "" : ` (exit ${event.data.exitCode})`;
  return `${noun}${label(task?.description ?? task?.command)} ${verb}${exit}`;
};

const metadataTime = (metadata: Readonly<Record<string, unknown>>, key: string) => {
  const value = metadata[key];
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
};

const stampTime = (
  stamp: { readonly occurredAt: string | null; readonly recordedAt: string | null } | null,
) => {
  const at = stamp?.recordedAt ?? stamp?.occurredAt;
  return at == null ? undefined : Date.parse(at);
};

const holdsBackground = (background: {
  readonly threads: number | null;
  readonly tasks: number | null;
}) => (background.threads ?? 0) + (background.tasks ?? 0) > 0;

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const senders = yield* PushSenders;

  const senderFor = (device: DeviceRow): Send | undefined => {
    if (device.platform === "android") {
      if (Option.isNone(senders.fcm)) return undefined;
      const fcm = senders.fcm.value;
      return (notification) =>
        fcm.send({ token: device.token, appId: device.app_id }, notification);
    }
    const environment = device.environment;
    if (Option.isNone(senders.apns) || environment === null) return undefined;
    const apns = senders.apns.value;
    if (!apns.bundleIds.includes(device.app_id)) return undefined;
    return (notification) =>
      apns.send({ token: device.token, topic: device.app_id, environment }, notification);
  };

  const deliver = (eventId: string, device: DeviceRow, send: Send, notification: Notification) =>
    send(notification).pipe(
      Effect.retry(RETRY),
      Effect.flatMap((outcome) =>
        outcome === "unregistered"
          ? Effect.logInfo("push device dropped", {
              platform: device.platform,
              environment: device.environment,
            }).pipe(
              Effect.andThen(sql`
                DELETE FROM push_devices
                WHERE device_id = ${device.device_id} AND updated_at::text = ${device.version}
              `),
            )
          : sql`
              INSERT INTO push_deliveries (event_id, device_id, outcome)
              VALUES (${eventId}, ${device.device_id}, ${outcome})
              ON CONFLICT DO NOTHING
            `,
      ),
      Effect.catchTags({
        PushUnavailable: (error) =>
          Effect.logWarning("push unavailable", {
            service: error.service,
            status: error.status,
            reason: error.reason,
          }),
      }),
    );

  return handler({
    name: "push",
    types: [
      "session.turn.ended",
      "session.question.asked",
      "session.task.ended",
      "session.thread.ended",
    ],
    handle: Effect.fn("Push.handle")(function* (event, { userId, agentId, paddock }) {
      if (Option.isNone(senders.apns) && Option.isNone(senders.fcm)) return;
      const { sessionId, id: eventId } = event;
      if (sessionId === null || eventId === undefined) return;
      const kind = kindOf(event);
      if (kind === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      const age = now - Date.parse(event.occurredAt);
      const question = event.type === "session.question.asked";
      if (!(age <= (question ? QUESTION_STALE_AFTER_MS : STALE_AFTER_MS))) return;

      const devices = yield* sql`SELECT 1 FROM push_devices WHERE user_id = ${userId} LIMIT 1`;
      if (devices.length === 0) return;

      const session = paddock.session(sessionId);
      const snapshot = yield* call((signal) => session.view({ turns: 1 }, { signal })).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.undefined,
        ),
      );
      if (snapshot === undefined || snapshot.deleted) return;
      const occurred = Date.parse(event.occurredAt);
      if (!question) {
        const summary = snapshot.summary;
        if (summary.running) return;
        if (kind === "turn.completed" && holdsBackground(summary.background)) return;
        const lastTurn = summary.lastTurn;
        if (event.type !== "session.turn.ended") {
          if (lastTurn === null || lastTurn.state !== "completed") return;
          const ended = stampTime(lastTurn.endedAt);
          if (ended === undefined || !(Date.parse(event.recordedAt) >= ended)) return;
          const thread = snapshot.threads.find((candidate) => candidate.id === event.threadId);
          if (event.type === "session.thread.ended" && thread?.kind === "main") return;
        }
        const settled = metadataTime(snapshot.metadata, "settled");
        const started = lastTurn === null ? undefined : stampTime(lastTurn.startedAt);
        if (settled !== undefined && (started === undefined || settled >= started)) return;
        const snoozedUntil = metadataTime(snapshot.metadata, "snoozedUntil");
        if (kind === "turn.completed" && snoozedUntil !== undefined && snoozedUntil > occurred) {
          return;
        }
      }
      if (
        question &&
        age > STALE_AFTER_MS &&
        !snapshot.summary.pendingQuestions.some((pending) => pending.id === eventId)
      ) {
        return;
      }

      const deliveryId =
        event.type === "session.turn.ended" || question
          ? eventId
          : `background:${snapshot.summary.lastTurn?.id ?? eventId}`;
      const rows = yield* sql<DeviceRow>`
        SELECT device_id, platform, token, app_id, environment, updated_at::text AS version
        FROM push_devices d
        WHERE user_id = ${userId} AND NOT EXISTS (
          SELECT 1 FROM push_deliveries p
          WHERE p.event_id = ${deliveryId} AND p.device_id = d.device_id
        )
      `;
      const targets = rows.flatMap((device) => {
        const send = senderFor(device);
        return send === undefined ? [] : [{ device, send }];
      });
      if (targets.length === 0) return;

      let body: string;
      if (event.type === "session.question.asked") {
        body = event.data.questions[0]?.prompt ?? "Waiting for your answer";
      } else if (event.type !== "session.turn.ended") {
        body = backgroundReport(event, snapshot);
      } else {
        const thread = snapshot.threads.find((candidate) => candidate.id === event.threadId);
        if (thread !== undefined && thread.kind !== "main") return;
        if (kind === "turn.failed") {
          const detail = event.data.error ?? event.data.reason;
          body = detail === null ? "Failed" : `Failed: ${detail}`;
        } else {
          const turnId = event.turnId;
          const latest = snapshot.turns.find((candidate) => candidate.id === turnId);
          const turn =
            latest !== undefined || turnId === null
              ? latest
              : yield* call((signal) => session.getTurn(turnId, { signal })).pipe(
                  Effect.catchIf(
                    (error) => error.status === 404,
                    () => Effect.undefined,
                  ),
                );
          const result = turn?.results.findLast((candidate) => nonEmpty(candidate.text));
          body = nonEmpty(result?.text) ?? "Finished";
        }
      }
      const notification: Notification = {
        title: truncate(nonEmpty(snapshot.metadata.title) ?? "Padcode", MAX_TITLE),
        body: truncate(body, MAX_BODY),
        data: { kind, agentId, sessionId },
      };

      yield* Effect.forEach(
        targets,
        ({ device, send }) => deliver(deliveryId, device, send, notification),
        { concurrency: "unbounded", discard: true },
      );
      yield* sql`DELETE FROM push_deliveries WHERE delivered_at < now() - interval '1 day'`;
    }),
  });
});
