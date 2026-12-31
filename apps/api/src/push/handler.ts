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
import type { ReadState as SessionReadState } from "../contract/readState.ts";
import {
  interruptedTurnContinues,
  paddockSessionName,
  type ThreadAlert,
  threadAlertCopy,
  turnFailureLabel,
} from "../contract/threadAlerts.ts";
import { PaddockCredentials } from "../credentials.ts";
import { call } from "../paddock.ts";
import * as ReadState from "../readState.ts";
import { sessionAccess } from "../servers.ts";
import * as Queue from "../queue/queue.ts";
import { handler, type StreamContext } from "../streams/handlers.ts";
import {
  MAX_BODY,
  MAX_TITLE,
  type Notification,
  PUSH_LIFETIME_SECONDS,
  type PushUnavailable,
  type SendOutcome,
  truncate,
} from "./notification.ts";
import { PushSenders } from "./senders.ts";

const MAIN_THREAD = "main";
const STALE_AFTER_MS = 5 * 60_000;
const QUESTION_STALE_AFTER_MS = 24 * 60 * 60_000;
const RETRY = { times: 1, schedule: Schedule.spaced("1 second") };
const VIEW_WAIT = Duration.seconds(10);
const DEFERRED_RETRY_SECONDS = 30;
const CLAIM_STALE_SECONDS = 60;
const SWEEP_EVERY = Duration.seconds(2);
const SWEEP_BATCH = 50;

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
    case "interrupted":
      return interruptedTurnContinues(event.data.reason) ? undefined : "turn.failed";
    default:
      return undefined;
  }
};

const listTime = (value: string | undefined) => {
  const time = value === undefined ? Number.NaN : Date.parse(value);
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

const settledSinceLastTurn = (
  readState: SessionReadState | undefined,
  snapshot: SessionSnapshot,
) => {
  const settled = listTime(readState?.settledAt);
  const lastTurn = snapshot.summary.lastTurn;
  const started = lastTurn === null ? undefined : stampTime(lastTurn.startedAt);
  return settled !== undefined && (started === undefined || settled >= started);
};

const snoozedPast = (readState: SessionReadState | undefined, completedAt: number) => {
  const snoozedUntil = listTime(readState?.snoozedUntil);
  return snoozedUntil !== undefined && snoozedUntil > completedAt;
};

const resultText = (snapshot: SessionSnapshot, turnId: string | null) =>
  nonEmpty(
    snapshot.turns
      .find((turn) => turn.id === turnId)
      ?.results.findLast((result) => nonEmpty(result.data.text))?.data.text,
  ) ?? null;

// An agent follows its template's new versions by itself, so nobody waits for such a turn.
const followsTemplate = (snapshot: SessionSnapshot, turnId: string | null | undefined) =>
  snapshot.externalId === "template" &&
  snapshot.turns.find((turn) => turn.id === turnId)?.origin === "system";

const makePushes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const access = yield* Effect.context<SqlClient.SqlClient | PaddockCredentials>();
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

  const sendIfCurrent = Effect.fn("Push.sendIfCurrent")(function* (
    userId: string,
    device: DeviceRow,
    send: Send,
    notification: Notification,
    recordedAt: string,
  ) {
    const { agentId, sessionId } = notification.data;
    const target = yield* sessionAccess(userId, sessionId, agentId).pipe(
      Effect.provide(access),
      Effect.catchIf(
        (error) => error._tag === "ApiError" && error.status === 404,
        () => Effect.undefined,
      ),
    );
    if (!target) return;
    // Fence the final send, including a provider retry, against device moves and removal.
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const devices = yield* sql`
          SELECT 1 FROM push_devices d, servers s
          WHERE d.user_id = ${userId} AND d.device_id = ${device.device_id} AND d.updated_at::text = ${device.version}
            AND s.agent_id = ${agentId} AND s.owner_id = ${target.owner.userId}
          FOR SHARE
        `;
        if (devices.length === 0) return;
        if (target.role === "member") {
          const joined = yield* sql`
            SELECT 1 FROM server_members WHERE user_id = ${userId} AND agent_id = ${agentId}
              AND date_trunc('milliseconds', joined_at) <= ${recordedAt}::timestamptz FOR SHARE
          `;
          if (joined.length === 0) return;
        }
        return yield* send(notification);
      }),
    );
  });

  const deliver = (
    userId: string,
    deliveryId: string,
    device: DeviceRow,
    send: Send,
    notification: Notification,
    recordedAt: string,
  ) =>
    sendIfCurrent(userId, device, send, notification, recordedAt).pipe(
      Effect.retry({ ...RETRY, while: (error) => error._tag === "PushUnavailable" }),
      Effect.tapError(() => release(deliveryId, device.device_id)),
      Effect.tap((outcome) =>
        outcome === undefined
          ? release(deliveryId, device.device_id)
          : sql`
          UPDATE push_deliveries SET outcome = ${outcome}
          WHERE event_id = ${deliveryId} AND device_id = ${device.device_id}
        `,
      ),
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
          : Effect.void,
      ),
      Effect.as(true),
      Effect.catchTags({
        PushUnavailable: (error) =>
          Effect.logWarning("push unavailable", {
            service: error.service,
            status: error.status,
            reason: error.reason,
          }).pipe(Effect.as(false)),
      }),
    );

  const release = (deliveryId: string, deviceId: string) => sql`
    DELETE FROM push_deliveries WHERE event_id = ${deliveryId} AND device_id = ${deviceId}
  `;

  const hasDevices = (userId: string) =>
    sql`SELECT 1 FROM push_devices WHERE user_id = ${userId} LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
    );

  const readStateOf = (userId: string, sessionId: string) =>
    ReadState.read(userId, [sessionId]).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.map((readStates) => readStates.get(sessionId)),
    );

  const readOrMissing = <A>(read: (signal: AbortSignal) => Promise<A>) =>
    call(read).pipe(
      Effect.catchIf(
        (error) => error.status === 404,
        () => Effect.undefined,
      ),
      Effect.timeout(VIEW_WAIT),
    );

  const readSnapshot = (paddock: Paddock, sessionId: string) =>
    readOrMissing((signal) => paddock.session(sessionId).view({ turns: 1 }, { signal }));

  // A snapshot holds its newest page and the open work: a child thread or task that ended and
  // started before that page is read by id.
  const readThread = (paddock: Paddock, snapshot: SessionSnapshot, threadId: string) => {
    const held = snapshot.threads.find((thread) => thread.id === threadId);
    return held !== undefined
      ? Effect.succeed(held)
      : readOrMissing((signal) => paddock.session(snapshot.id).getThread(threadId, { signal }));
  };

  const readTask = (paddock: Paddock, snapshot: SessionSnapshot, taskId: string) => {
    const held = snapshot.tasks.find((task) => task.id === taskId);
    return held !== undefined
      ? Effect.succeed(held)
      : readOrMissing((signal) => paddock.session(snapshot.id).getTask(taskId, { signal }));
  };

  const push = Effect.fn("Push.push")(function* (input: {
    readonly userId: string;
    readonly deliveryId: string;
    readonly recordedAt: string;
    readonly snapshot: SessionSnapshot;
    readonly alert: Omit<ThreadAlert, "threadTitle">;
    readonly kind: PushKind;
  }) {
    const claimed = yield* sql<DeviceRow>`
      WITH claimed AS (
        INSERT INTO push_deliveries (event_id, device_id, outcome)
        SELECT ${input.deliveryId}, device_id, 'sending' FROM push_devices
        WHERE user_id = ${input.userId}
        ON CONFLICT (event_id, device_id) DO UPDATE SET delivered_at = now()
        WHERE push_deliveries.outcome = 'sending'
          AND push_deliveries.delivered_at < now() - ${CLAIM_STALE_SECONDS} * interval '1 second'
        RETURNING device_id
      )
      SELECT d.device_id, d.platform, d.token, d.app_id, d.environment,
        d.updated_at::text AS version
      FROM push_devices d JOIN claimed USING (device_id)
    `;
    const targets: Array<{ readonly device: DeviceRow; readonly send: Send }> = [];
    for (const device of claimed) {
      const send = senderFor(device);
      if (send === undefined) yield* release(input.deliveryId, device.device_id);
      else targets.push({ device, send });
    }
    const copy = threadAlertCopy({
      ...input.alert,
      threadTitle:
        nonEmpty(input.snapshot.metadata.title) ?? paddockSessionName(input.snapshot.externalId),
    });
    const notification: Notification = {
      title: truncate(copy.title, MAX_TITLE),
      body: truncate(copy.body, MAX_BODY),
      data: { kind: input.kind, agentId: input.snapshot.agentId, sessionId: input.snapshot.id },
    };
    const settled = yield* Effect.forEach(
      targets,
      ({ device, send }) =>
        deliver(input.userId, input.deliveryId, device, send, notification, input.recordedAt),
      { concurrency: "unbounded" },
    );
    yield* sql`DELETE FROM push_deliveries WHERE delivered_at < now() - interval '1 day'`;
    const sending = yield* sql`
      SELECT 1 FROM push_deliveries p JOIN push_devices d USING (device_id)
      WHERE p.event_id = ${input.deliveryId} AND d.user_id = ${input.userId}
        AND p.outcome = 'sending'
      LIMIT 1
    `;
    return settled.every(Boolean) && sending.length === 0;
  });

  const defer = (
    userId: string,
    sessionId: string,
    turnId: string | null,
    recordedAt: string | null,
  ) => sql`
    UPDATE queue_sessions SET deferred_turn = ${turnId}, deferred_retry_at = NULL,
      deferred_at = ${recordedAt}::timestamptz
    WHERE user_id = ${userId} AND session_id = ${sessionId}
      AND deferred_turn IS DISTINCT FROM ${turnId}
  `;

  const handle = Effect.fn("Push.handle")(function* (
    event: PushEvent,
    { userId, agentId, paddock }: StreamContext,
  ) {
    if (!enabled) return;
    const { sessionId, id: eventId } = event;
    if (sessionId === null || eventId === undefined || event.agentId !== agentId) return;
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
    if (
      snapshot === undefined ||
      snapshot.deleted ||
      snapshot.agentId !== agentId ||
      snapshot.id !== sessionId
    )
      return;
    const background =
      isBackgroundEnd(event) ||
      (event.type === "session.turn.ended" && event.threadId !== MAIN_THREAD);
    const completion = background || kind === "turn.completed";
    const lastTurn = snapshot.summary.lastTurn;
    const turnKey = background ? lastTurn?.id : event.turnId;
    const mainTurnEnd = event.type === "session.turn.ended" && !background;
    if (!question) {
      if (snapshot.summary.running) return;
      if (mainTurnEnd && lastTurn?.id !== event.turnId) return;
      if (followsTemplate(snapshot, turnKey)) return;
      const taskEnd = event.type === "session.task.ended" || event.type === "session.task.killed";
      const task = taskEnd ? yield* readTask(paddock, snapshot, event.data.taskId) : undefined;
      if (taskEnd && task?.kind !== "other") return;
      const threadEnd =
        event.type === "session.thread.ended" || event.type === "session.thread.killed";
      if (threadEnd && event.threadId === MAIN_THREAD) return;
      if (completion && followUpsPending) {
        if (turnKey != null) yield* defer(userId, sessionId, turnKey, event.recordedAt);
        return;
      }
      if (mainTurnEnd) yield* defer(userId, sessionId, null, null);
      if (completion && (snapshot.summary.queued > 0 || holdsCompletion(snapshot))) return;
      const ended = lastTurn === null ? undefined : stampTime(lastTurn.endedAt);
      const readState = yield* readStateOf(userId, sessionId);
      if (background) {
        if (lastTurn === null || lastTurn.state !== "completed") return;
        if (ended === undefined || !(Date.parse(event.recordedAt) >= ended)) return;
        const item =
          task ??
          (event.threadId === null
            ? undefined
            : yield* readThread(paddock, snapshot, event.threadId));
        const itemStarted = stampTime(item?.startedAt ?? null);
        if (itemStarted === undefined || !(itemStarted < ended)) return;
      } else if (settledSinceLastTurn(readState, snapshot)) {
        return;
      }
      if (completion && snoozedPast(readState, ended ?? Date.parse(event.occurredAt))) return;
    }
    if (
      question &&
      age > STALE_AFTER_MS &&
      !snapshot.summary.pendingQuestions.some((pending) => pending.id === eventId)
    ) {
      return;
    }

    yield* push({
      userId,
      recordedAt: event.recordedAt,
      deliveryId: !completion || turnKey == null ? eventId : `turn:${turnKey}`,
      snapshot,
      kind: background ? "turn.completed" : kind,
      alert:
        event.type === "session.question.asked"
          ? { kind: "question", detail: event.data.questions[0]?.prompt ?? null }
          : mainTurnEnd && kind === "turn.failed"
            ? { kind: "failed", detail: turnFailureLabel(event.data.reason) }
            : { kind: "completed", detail: resultText(snapshot, turnKey ?? null) },
    });
  });

  const releaseOne = Effect.fn("Push.releaseOne")(function* (
    userId: string,
    sessionId: string,
    turnId: string,
    recordedAt: string,
  ) {
    if (!(yield* hasDevices(userId))) return true;
    const target = yield* sessionAccess(userId, sessionId).pipe(
      Effect.provide(access),
      Effect.catchIf(
        (error) => error._tag === "ApiError" && error.status === 404,
        () => Effect.undefined,
      ),
    );
    if (!target) return true;
    const snapshot = yield* readSnapshot(target.owner.paddock, sessionId);
    if (
      !snapshot ||
      snapshot.deleted ||
      snapshot.agentId !== target.agent.id ||
      snapshot.id !== sessionId
    )
      return true;
    const lastTurn = snapshot.summary.lastTurn;
    if (lastTurn?.id !== turnId || lastTurn.state !== "completed") return true;
    if (snapshot.summary.running || snapshot.summary.queued > 0 || holdsCompletion(snapshot)) {
      return true;
    }
    const ended = stampTime(lastTurn.endedAt);
    const readState = yield* readStateOf(userId, sessionId);
    if (
      settledSinceLastTurn(readState, snapshot) ||
      (ended !== undefined && snoozedPast(readState, ended))
    ) {
      return true;
    }
    const stillHeld = yield* sql`
      SELECT 1 FROM queue_sessions
      WHERE user_id = ${userId} AND session_id = ${sessionId} AND held
        AND deferred_turn = ${turnId}
    `;
    if (stillHeld.length === 0) return false;
    return yield* push({
      userId,
      recordedAt,
      deliveryId: `turn:${turnId}`,
      snapshot,
      kind: "turn.completed",
      alert: { kind: "completed", detail: resultText(snapshot, turnId) },
    });
  });

  const releaseHeld = Effect.fn("Push.releaseHeld")(function* () {
    if (!enabled) return;
    yield* sql`
      UPDATE queue_sessions
      SET deferred_turn = NULL, deferred_retry_at = NULL, deferred_at = NULL
      WHERE deferred_turn IS NOT NULL
        AND deferred_at < now() - ${PUSH_LIFETIME_SECONDS} * interval '1 second'
    `;
    const due = yield* sql<{ readonly user_id: string; readonly session_id: string }>`
      SELECT q.user_id, q.session_id FROM queue_sessions q
      JOIN users u USING (user_id)
      WHERE q.held AND q.deferred_turn IS NOT NULL AND u.signed_out_at IS NULL
        AND (q.deferred_retry_at IS NULL OR q.deferred_retry_at <= now())
      ORDER BY q.deferred_retry_at NULLS FIRST
      LIMIT ${SWEEP_BATCH}
    `;
    yield* Effect.forEach(
      due,
      (row) =>
        Effect.gen(function* () {
          const [leased] = yield* sql<{
            readonly deferred_turn: string;
            readonly deferred_at: string;
          }>`
            UPDATE queue_sessions
            SET deferred_retry_at = now() + ${DEFERRED_RETRY_SECONDS} * interval '1 second'
            WHERE user_id = ${row.user_id} AND session_id = ${row.session_id}
              AND held AND deferred_turn IS NOT NULL
              AND (deferred_retry_at IS NULL OR deferred_retry_at <= now())
            RETURNING deferred_turn, deferred_at::text
          `;
          if (leased === undefined) return;
          const done = yield* releaseOne(
            row.user_id,
            row.session_id,
            leased.deferred_turn,
            leased.deferred_at,
          );
          if (!done) return;
          yield* sql`
            UPDATE queue_sessions
            SET deferred_turn = NULL, deferred_retry_at = NULL, deferred_at = NULL
            WHERE user_id = ${row.user_id} AND session_id = ${row.session_id}
              AND deferred_turn = ${leased.deferred_turn}
          `;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("held-back completion not pushed yet", {
              userId: row.user_id,
              sessionId: row.session_id,
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      { concurrency: 8, discard: true },
    );
  });

  return { handle, releaseHeld };
});

export const make = Effect.map(makePushes, ({ handle }) =>
  handler({
    name: "push",
    types: ["session.turn.ended", "session.question.asked", ...BACKGROUND_ENDS],
    handle,
  }),
);

export const releaseHeldCompletions = Effect.flatMap(makePushes, ({ releaseHeld }) =>
  releaseHeld(),
);

export const layerHeldCompletions = Layer.effectDiscard(
  releaseHeldCompletions.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("held completion scan failed", { cause: Cause.pretty(cause) }),
    ),
    Effect.delay(SWEEP_EVERY),
    Effect.forever,
    Effect.forkScoped,
  ),
);
