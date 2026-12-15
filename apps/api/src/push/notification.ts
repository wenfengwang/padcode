import * as Schema from "effect/Schema";

import type { PushData } from "../contract/push.ts";

export interface Notification {
  readonly title: string;
  readonly body: string;
  readonly data: PushData;
}

export type SendOutcome = "sent" | "unregistered" | "rejected";

export class PushUnavailable extends Schema.TaggedError<PushUnavailable>()("PushUnavailable", {
  service: Schema.Literals(["apns", "fcm"]),
  status: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
}) {}

export class PushKeyInvalid extends Schema.TaggedError<PushKeyInvalid>()("PushKeyInvalid", {
  message: Schema.String,
}) {}

export const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const PUSH_LIFETIME_SECONDS = 60 * 60;

export const MAX_TITLE = 120;
export const MAX_BODY = 240;

export const truncate = (value: string, max: number): string => {
  const text = value.replace(/\s+/g, " ").trim();
  const characters = Array.from(text);
  if (characters.length <= max) return text;
  return `${characters
    .slice(0, max - 1)
    .join("")
    .trimEnd()}…`;
};

export const apnsPayload = (notification: Notification) => ({
  aps: {
    alert: { title: notification.title, body: notification.body },
    sound: "default",
    "thread-id": notification.data.sessionId,
  },
  body: notification.data,
});

export const fcmMessage = (token: string, appId: string, notification: Notification) => ({
  token,
  data: {
    title: notification.title,
    message: notification.body,
    body: encodeJson(notification.data),
  },
  android: {
    priority: "HIGH",
    ttl: `${PUSH_LIFETIME_SECONDS}s`,
    collapse_key: notification.data.sessionId,
    restricted_package_name: appId,
  },
});
