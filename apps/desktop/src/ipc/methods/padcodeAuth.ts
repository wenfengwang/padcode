import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopPadcodeAuth from "../../app/DesktopPadcodeAuth.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getPadcodeAccessToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PADCODE_AUTH_GET_TOKEN_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.padcodeAuth.getToken")(function* () {
    return yield* (yield* DesktopPadcodeAuth.DesktopPadcodeAuth).getAccessToken;
  }),
});

export const signInToPadcode = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PADCODE_AUTH_SIGN_IN_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.padcodeAuth.signIn")(function* () {
    return yield* (yield* DesktopPadcodeAuth.DesktopPadcodeAuth).signIn;
  }),
});

export const signOutOfPadcode = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PADCODE_AUTH_SIGN_OUT_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.padcodeAuth.signOut")(function* () {
    yield* (yield* DesktopPadcodeAuth.DesktopPadcodeAuth).signOut;
  }),
});
