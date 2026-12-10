import type { Paddock, PendingQuestion, Session, SessionLastTurn } from "@paddockai/server";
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
const RETRY = { times: 1, schedule: Schedule.spaced("1 second") };

type Send = (notification: Notification) => Effect.Effect<SendOutcome, PushUnavailable>;

interface DeviceRow {
  readonly device_id: string;
  readonly platform: "ios" | "android";
  readonly token: string;
  readonly app_id: string;
  readonly environment: "sandbox" | "production" | null;
  readonly version: string;
}

const turnKind = (turn: SessionLastTurn): PushKind | undefined => {
  switch (turn.state) {
    case "completed":
      return "turn.completed";
    case "failed":
      return "turn.failed";
    case "interrupted":
      return "turn.interrupted";
    default:
      return undefined;
  }
};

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

  const targetsFor = Effect.fn("Push.targets")(function* (userId: string, key: string) {
    const rows = yield* sql<DeviceRow>`
      SELECT device_id, platform, token, app_id, environment, updated_at::text AS version
      FROM push_devices d
      WHERE user_id = ${userId} AND NOT EXISTS (
        SELECT 1 FROM push_deliveries p
        WHERE p.event_id = ${key} AND p.device_id = d.device_id
      )
    `;
    return rows.flatMap((device) => {
      const send = senderFor(device);
      return send === undefined ? [] : [{ device, send }];
    });
  });

  const recent = (at: string | null | undefined) =>
    Effect.map(
      Clock.currentTimeMillis,
      (now) => typeof at === "string" && now - Date.parse(at) <= STALE_AFTER_MS,
    );

  const push = Effect.fn("Push.push")(function* (
    userId: string,
    key: string,
    session: Session,
    kind: PushKind,
    body: Effect.Effect<string | undefined, Error>,
  ) {
    const targets = yield* targetsFor(userId, key);
    if (targets.length === 0) return;
    const text = yield* body;
    if (text === undefined) return;
    const notification: Notification = {
      title: truncate(nonEmpty(session.metadata.title) ?? "Padcode", MAX_TITLE),
      body: truncate(text, MAX_BODY),
      data: { kind, agentId: session.agentId, sessionId: session.id },
    };
    yield* Effect.forEach(targets, ({ device, send }) => deliver(key, device, send, notification), {
      concurrency: "unbounded",
      discard: true,
    });
    yield* sql`DELETE FROM push_deliveries WHERE delivered_at < now() - interval '1 day'`;
  });

  const turnBody = (paddock: Paddock, session: Session, turn: SessionLastTurn, kind: PushKind) => {
    if (kind === "turn.failed") {
      return Effect.succeed(turn.reason === null ? "Failed" : `Failed: ${turn.reason}`);
    }
    if (kind === "turn.interrupted") return Effect.succeed("Interrupted");
    return call((signal) => paddock.session(session.id).getTurn(turn.id, { signal })).pipe(
      Effect.map((read) => {
        const result = read.results.findLast((candidate) => nonEmpty(candidate.text));
        return nonEmpty(result?.text) ?? "Finished";
      }),
      Effect.catchIf(
        (error) => error.status === 404,
        () => Effect.undefined,
      ),
    );
  };

  const questionBody = (question: PendingQuestion) =>
    Effect.succeed(question.questions[0]?.prompt ?? "Waiting for your answer");

  return handler({
    name: "push",
    types: [],
    session: Effect.fn("Push.session")(function* (session, { userId, paddock }) {
      if (Option.isNone(senders.apns) && Option.isNone(senders.fcm)) return;
      const { lastTurn, pendingQuestions, lastActivityAt } = session.summary;
      if (pendingQuestions.length > 0 && (yield* recent(lastActivityAt))) {
        for (const question of pendingQuestions) {
          yield* push(userId, question.id, session, "question", questionBody(question));
        }
      }
      if (lastTurn === null) return;
      const kind = turnKind(lastTurn);
      if (kind === undefined) return;
      const ended = lastTurn.endedAt?.recordedAt ?? lastTurn.endedAt?.occurredAt;
      if (!(yield* recent(ended))) return;
      yield* push(userId, lastTurn.id, session, kind, turnBody(paddock, session, lastTurn, kind));
    }),
  });
});
