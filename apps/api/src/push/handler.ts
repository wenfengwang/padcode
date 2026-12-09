import type { EventOf } from "@paddockai/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import type { PushKind } from "../contract/push.ts";
import { ApiError } from "../http.ts";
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
const DELIVERY_CONCURRENCY = 4;

type PushEvent = EventOf<"session.turn.ended" | "session.question.asked">;

interface DeviceRow {
  readonly device_id: string;
  readonly platform: "ios" | "android";
  readonly token: string;
  readonly app_id: string;
  readonly environment: "sandbox" | "production" | null;
}

const kindOf = (event: PushEvent): PushKind | undefined => {
  if (event.type === "session.question.asked") return "question";
  switch (event.data.outcome) {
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

  const send = (
    device: DeviceRow,
    notification: Notification,
  ): Effect.Effect<SendOutcome | undefined, PushUnavailable> => {
    if (device.platform === "ios") {
      if (Option.isNone(senders.apns) || device.environment === null) return Effect.undefined;
      const apns = senders.apns.value;
      if (!apns.bundleIds.includes(device.app_id)) return Effect.undefined;
      return apns.send(
        { token: device.token, topic: device.app_id, environment: device.environment },
        notification,
      );
    }
    if (Option.isNone(senders.fcm)) return Effect.undefined;
    return senders.fcm.value.send({ token: device.token, appId: device.app_id }, notification);
  };

  return handler({
    name: "push",
    types: ["session.turn.ended", "session.question.asked"],
    handle: Effect.fn("Push.handle")(function* (event, { userId, agentId, paddock }) {
      if (Option.isNone(senders.apns) && Option.isNone(senders.fcm)) return;
      const { sessionId, id: eventId } = event;
      if (sessionId === null || eventId === undefined) return;
      const kind = kindOf(event);
      if (kind === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      if (!(now - Date.parse(event.occurredAt) <= STALE_AFTER_MS)) return;

      const devices = yield* sql<DeviceRow>`
        SELECT device_id, platform, token, app_id, environment FROM push_devices d
        WHERE user_id = ${userId} AND NOT EXISTS (
          SELECT 1 FROM push_deliveries p
          WHERE p.event_id = ${eventId} AND p.device_id = d.device_id
        )
      `;
      if (devices.length === 0) return;

      const session = yield* call((signal) =>
        paddock.session(sessionId).get({ turns: 1 }, { signal }),
      ).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.undefined,
        ),
      );
      if (session === undefined || session.deleted) return;

      let body: string;
      if (event.type === "session.question.asked") {
        body = event.data.questions[0]?.prompt ?? "Waiting for your answer";
      } else {
        const thread = session.threads.find((candidate) => candidate.id === event.threadId);
        if (thread !== undefined && thread.kind !== "main") return;
        if (kind === "turn.failed") {
          const detail = event.data.error ?? event.data.reason;
          body = detail === null ? "Failed" : `Failed: ${detail}`;
        } else if (kind === "turn.interrupted") {
          body = "Interrupted";
        } else {
          const turn = session.turns.find((candidate) => candidate.id === event.turnId);
          const result = turn?.results.findLast((candidate) => nonEmpty(candidate.text));
          body = nonEmpty(result?.text) ?? "Finished";
        }
      }
      const notification: Notification = {
        title: truncate(nonEmpty(session.metadata.title) ?? "Padcode", MAX_TITLE),
        body: truncate(body, MAX_BODY),
        data: { kind, agentId, sessionId },
      };

      let retry = false;
      yield* Effect.forEach(
        devices,
        (device) =>
          send(device, notification).pipe(
            Effect.catchTags({
              PushUnavailable: (error) =>
                Effect.logWarning("push unavailable", {
                  service: error.service,
                  status: error.status,
                  reason: error.reason,
                }).pipe(
                  Effect.andThen(
                    Effect.sync((): SendOutcome | undefined => {
                      retry = true;
                      return undefined;
                    }),
                  ),
                ),
            }),
            Effect.flatMap((outcome) => {
              if (outcome === undefined) return Effect.void;
              if (outcome === "unregistered") {
                return sql`DELETE FROM push_devices WHERE device_id = ${device.device_id}`;
              }
              return sql`
                INSERT INTO push_deliveries (event_id, device_id, outcome)
                VALUES (${eventId}, ${device.device_id}, ${outcome})
                ON CONFLICT DO NOTHING
              `;
            }),
          ),
        { concurrency: DELIVERY_CONCURRENCY, discard: true },
      );
      yield* sql`DELETE FROM push_deliveries WHERE delivered_at < now() - interval '1 day'`;
      if (retry) {
        return yield* new ApiError({
          status: 503,
          code: "push_unavailable",
          message: "A push service did not take every notification",
        });
      }
    }),
  });
});
