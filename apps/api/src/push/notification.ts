import * as Schema from "effect/Schema";

import type { PushData } from "../contract/push.ts";

export interface Notification {
  readonly title: string;
  readonly body: string;
  readonly data: PushData;
}

/** `sent`: accepted. `unregistered`: the token is dead; drop the device. `rejected`: never retry. */
export type SendOutcome = "sent" | "unregistered" | "rejected";

/** A failure worth retrying later: network, timeout, 429 or 5xx. */
export class PushUnavailable extends Schema.TaggedError<PushUnavailable>()("PushUnavailable", {
  service: Schema.Literals(["apns", "fcm"]),
  status: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
}) {}

/** A configured push credential that cannot sign; the server does not start with it. */
export class PushKeyInvalid extends Schema.TaggedError<PushKeyInvalid>()("PushKeyInvalid", {
  message: Schema.String,
}) {}

export const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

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

/** An APNs alert push. Expo hands the `body` key to the app as the notification's data. */
export const apnsPayload = (notification: Notification) => ({
  aps: {
    alert: { title: notification.title, body: notification.body },
    sound: "default",
    "thread-id": notification.data.sessionId,
  },
  body: notification.data,
});

/** An FCM v1 message with a system notification and the thread in `data`. */
export const fcmMessage = (token: string, appId: string, notification: Notification) => ({
  token,
  notification: { title: notification.title, body: notification.body },
  data: { ...notification.data },
  android: {
    priority: "HIGH",
    ttl: "3600s",
    restricted_package_name: appId,
    notification: { tag: notification.data.sessionId },
  },
});
