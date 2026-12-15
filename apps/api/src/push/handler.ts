import type { KnownEvent, Paddock, SessionSnapshot } from "@paddockai/server";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import type { PushKind } from "../contract/push.ts";
import { type ThreadAlert, threadAlertCopy, turnFailureLabel } from "../contract/threadAlerts.ts";
import { call } from "../paddock.ts";
import * as Queue from "../queue/queue.ts";
import { handler, type StreamContext } from "../streams/handlers.ts";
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
const VIEW_WAIT = Duration.seconds(10);

const BACKGROUND_ENDS = [
  "session.task.ended",
  "session.task.killed",
  "session.thread.ended",
  "session.thread.killed",
] as const;

type BackgroundEnd = (typeof BACKGROUND_ENDS)[number];

type PushEvent = Extract<
  KnownEvent,
  { type: "session.turn.ended" | "session.question.asked" | BackgroundEnd }
>;

const BACKGROUND_END_TYPES: ReadonlySet<string> = new Set(BACKGROUND_ENDS);

const isBackgroundEnd = (event: PushEvent): event is Extract<PushEvent, { type: BackgroundEnd }> =>
  BACKGROUND_END_TYPES.has(event.type);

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

const holdsCompletion = (snapshot: {
  readonly threads: ReadonlyArray<{ readonly kind: string; readonly state: string }>;
  readonly tasks: ReadonlyArray<{ readonly kind: string; readonly state: string }>;
}) =>
  snapshot.threads.some((thread) => thread.kind !== "main" && thread.state === "running") ||
  snapshot.tasks.some((task) => task.kind === "other" && task.state === "running");

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

const settledSinceLastTurn = (snapshot: SessionSnapshot) => {
  const settled = metadataTime(snapshot.metadata, "settled");
  const lastTurn = snapshot.summary.lastTurn;
  const started = lastTurn === null ? undefined : stampTime(lastTurn.startedAt);
  return settled !== undefined && (started === undefined || settled >= started);
};

const snoozedPast = (snapshot: SessionSnapshot, completedAt: number) => {
  const snoozedUntil = metadataTime(snapshot.metadata, "snoozedUntil");
  return snoozedUntil !== undefined && snoozedUntil > completedAt;
};

const resultText = (snapshot: SessionSnapshot, turnId: string | null) =>
  nonEmpty(
    snapshot.turns
      .find((turn) => turn.id === turnId)
      ?.results.findLast((result) => nonEmpty(result.text))?.text,
  ) ?? null;

const makePushes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const senders = yield* PushSenders;
  const enabled = Option.isSome(senders.apns) || Option.isSome(senders.fcm);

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

  const hasDevices = (userId: string) =>
    sql`SELECT 1 FROM push_devices WHERE user_id = ${userId} LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
    );

  const readSnapshot = (paddock: Paddock, sessionId: string) =>
    call((signal) => paddock.session(sessionId).view({ turns: 1 }, { signal })).pipe(
      Effect.catchIf(
        (error) => error.status === 404,
        () => Effect.undefined,
      ),
      Effect.timeout(VIEW_WAIT),
    );

  const push = Effect.fn("Push.push")(function* (input: {
    readonly userId: string;
    readonly deliveryId: string;
    readonly snapshot: SessionSnapshot;
    readonly alert: Omit<ThreadAlert, "threadTitle">;
    readonly kind: PushKind;
  }) {
    const rows = yield* sql<DeviceRow>`
      SELECT device_id, platform, token, app_id, environment, updated_at::text AS version
      FROM push_devices d
      WHERE user_id = ${input.userId} AND NOT EXISTS (
        SELECT 1 FROM push_deliveries p
        WHERE p.event_id = ${input.deliveryId} AND p.device_id = d.device_id
      )
    `;
    const targets = rows.flatMap((device) => {
      const send = senderFor(device);
      return send === undefined ? [] : [{ device, send }];
    });
    if (targets.length === 0) return;
    const copy = threadAlertCopy({
      ...input.alert,
      threadTitle: nonEmpty(input.snapshot.metadata.title) ?? null,
    });
    const notification: Notification = {
      title: truncate(copy.title, MAX_TITLE),
      body: truncate(copy.body, MAX_BODY),
      data: { kind: input.kind, agentId: input.snapshot.agentId, sessionId: input.snapshot.id },
    };
    yield* Effect.forEach(
      targets,
      ({ device, send }) => deliver(input.deliveryId, device, send, notification),
      { concurrency: "unbounded", discard: true },
    );
    yield* sql`DELETE FROM push_deliveries WHERE delivered_at < now() - interval '1 day'`;
  });

  const handle = Effect.fn("Push.handle")(function* (
    event: PushEvent,
    { userId, paddock }: StreamContext,
  ) {
    if (!enabled) return;
    const { sessionId, id: eventId } = event;
    if (sessionId === null || eventId === undefined) return;
    const kind = kindOf(event);
    if (kind === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const age = now - Date.parse(event.occurredAt);
    const question = event.type === "session.question.asked";
    if (!(age <= (question ? QUESTION_STALE_AFTER_MS : STALE_AFTER_MS))) return;
    if (!(yield* hasDevices(userId))) return;
    const followUpsPending =
      !question &&
      (yield* Queue.sendsMore(userId, sessionId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ));

    const snapshot = yield* readSnapshot(paddock, sessionId);
    if (snapshot === undefined || snapshot.deleted) return;
    const eventThread = snapshot.threads.find((candidate) => candidate.id === event.threadId);
    const background =
      isBackgroundEnd(event) ||
      (event.type === "session.turn.ended" &&
        eventThread !== undefined &&
        eventThread.kind !== "main");
    const completion = background || kind === "turn.completed";
    const lastTurn = snapshot.summary.lastTurn;
    if (!question) {
      if (snapshot.summary.running) return;
      if (!background && completion && lastTurn?.id !== event.turnId) return;
      const taskEnd = event.type === "session.task.ended" || event.type === "session.task.killed";
      const task = taskEnd
        ? snapshot.tasks.find((candidate) => candidate.id === event.data.taskId)
        : undefined;
      if (taskEnd && task?.kind !== "other") return;
      const threadEnd =
        event.type === "session.thread.ended" || event.type === "session.thread.killed";
      if (threadEnd && eventThread?.kind === "main") return;
      if (
        completion &&
        (followUpsPending || snapshot.summary.queued > 0 || holdsCompletion(snapshot))
      ) {
        return;
      }
      const ended = lastTurn === null ? undefined : stampTime(lastTurn.endedAt);
      if (background) {
        if (lastTurn === null || lastTurn.state !== "completed") return;
        if (ended === undefined || !(Date.parse(event.recordedAt) >= ended)) return;
        const itemStarted = stampTime((task ?? eventThread)?.startedAt ?? null);
        if (itemStarted === undefined || !(itemStarted < ended)) return;
      } else if (settledSinceLastTurn(snapshot)) {
        return;
      }
      if (completion && snoozedPast(snapshot, ended ?? Date.parse(event.occurredAt))) return;
    }
    if (
      question &&
      age > STALE_AFTER_MS &&
      !snapshot.summary.pendingQuestions.some((pending) => pending.id === eventId)
    ) {
      return;
    }

    const turnKey = background ? lastTurn?.id : event.turnId;
    yield* push({
      userId,
      deliveryId: !completion || turnKey == null ? eventId : `turn:${turnKey}`,
      snapshot,
      kind: background ? "turn.completed" : kind,
      alert:
        event.type === "session.question.asked"
          ? { kind: "question", detail: event.data.questions[0]?.prompt ?? null }
          : event.type === "session.turn.ended" && kind === "turn.failed" && !background
            ? { kind: "failed", detail: turnFailureLabel(event.data.reason) }
            : { kind: "completed", detail: resultText(snapshot, turnKey ?? null) },
    });
  });

  const held = Effect.fn("Push.held")(
    function* (paddock: Paddock, userId: string, sessionId: string) {
      if (!enabled || !(yield* hasDevices(userId))) return;
      const snapshot = yield* readSnapshot(paddock, sessionId);
      if (snapshot === undefined || snapshot.deleted) return;
      const lastTurn = snapshot.summary.lastTurn;
      const endedAt = lastTurn?.endedAt?.recordedAt ?? lastTurn?.endedAt?.occurredAt;
      const ended = endedAt == null ? undefined : Date.parse(endedAt);
      if (lastTurn?.state !== "completed" || endedAt == null || ended === undefined) return;
      if (snapshot.summary.running || snapshot.summary.queued > 0 || holdsCompletion(snapshot)) {
        return;
      }
      if (settledSinceLastTurn(snapshot) || snoozedPast(snapshot, ended)) return;
      const queuedBeforeEnd = yield* sql`
      SELECT 1 FROM queued_messages
      WHERE user_id = ${userId} AND session_id = ${sessionId}
        AND created_at < ${endedAt}::timestamptz
      LIMIT 1
    `;
      if (queuedBeforeEnd.length === 0) return;
      yield* push({
        userId,
        deliveryId: `turn:${lastTurn.id}`,
        snapshot,
        kind: "turn.completed",
        alert: { kind: "completed", detail: resultText(snapshot, lastTurn.id) },
      });
    },
    (effect, _paddock, userId, sessionId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("push after a held queue failed", {
            userId,
            sessionId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
  );

  return { handle, held };
});

export const make = Effect.map(makePushes, ({ handle }) =>
  handler({
    name: "push",
    types: ["session.turn.ended", "session.question.asked", ...BACKGROUND_ENDS],
    handle,
  }),
);

export const layerQueueHolds = Layer.effect(Queue.QueueHolds)(
  Effect.map(makePushes, ({ held }) => Queue.QueueHolds.of({ held })),
);
