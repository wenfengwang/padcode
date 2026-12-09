import * as Schema from "effect/Schema";

const AppId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/),
  Schema.isMaxLength(255),
);

const Label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));

/**
 * `POST /push/devices` registers or refreshes a device; a known token moves to the caller.
 * iOS: APNs device token (hex), bundle id, APNs environment of the build. Android: FCM
 * registration token and package name.
 */
export const RegisterPushDevice = Schema.Union([
  Schema.Struct({
    platform: Schema.Literal("ios"),
    token: Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{64,200}$/)),
    appId: AppId,
    environment: Schema.Literals(["sandbox", "production"]),
    deviceName: Schema.optional(Schema.NullOr(Label)),
    appVersion: Schema.optional(Schema.NullOr(Label)),
  }),
  Schema.Struct({
    platform: Schema.Literal("android"),
    token: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_:.-]+$/), Schema.isMaxLength(4096)),
    appId: AppId,
    deviceName: Schema.optional(Schema.NullOr(Label)),
    appVersion: Schema.optional(Schema.NullOr(Label)),
  }),
]);
export type RegisterPushDevice = typeof RegisterPushDevice.Type;

/** A registered device as `GET /push/devices` and `POST /push/devices` return it; never its token. */
export const PushDevice = Schema.Struct({
  id: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  appId: Schema.String,
  environment: Schema.NullOr(Schema.Literals(["sandbox", "production"])),
  deviceName: Schema.NullOr(Schema.String),
  appVersion: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type PushDevice = typeof PushDevice.Type;

/**
 * What a notification is about. `turn.completed`, `turn.failed` and `turn.interrupted` end a turn
 * of the thread; `question` means the agent waits for an answer.
 */
export const PushKind = Schema.Literals([
  "turn.completed",
  "turn.failed",
  "turn.interrupted",
  "question",
]);
export type PushKind = typeof PushKind.Type;

/**
 * The data every push carries for opening the thread, in Expo's format: on iOS the `body` key of
 * the APNs payload, on Android FCM `data.body` as a JSON string (with `data.title`/`data.message`).
 * Either way the app reads it as `notification.request.content.data`.
 */
export interface PushData {
  readonly kind: PushKind;
  readonly agentId: string;
  readonly sessionId: string;
}
