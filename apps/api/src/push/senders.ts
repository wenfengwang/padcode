import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { ApiConfig } from "../config.ts";
import { type ApnsOrigins, type ApnsSender, makeApns } from "./apns.ts";
import { type FcmEndpoints, type FcmSender, makeFcm } from "./fcm.ts";

export interface PushEndpointsShape {
  readonly apns: ApnsOrigins;
  readonly fcm: FcmEndpoints;
}

export class PushEndpoints extends Context.Service<PushEndpoints, PushEndpointsShape>()(
  "@t3tools/padcode-api/push/senders/PushEndpoints",
) {}

export const layerEndpoints = Layer.succeed(PushEndpoints)({
  apns: {
    production: "https://api.push.apple.com",
    sandbox: "https://api.sandbox.push.apple.com",
  },
  fcm: { token: "https://oauth2.googleapis.com/token", api: "https://fcm.googleapis.com" },
});

/** The configured push services; a platform without configuration gets no pushes. */
export interface PushSendersShape {
  readonly apns: Option.Option<ApnsSender>;
  readonly fcm: Option.Option<FcmSender>;
}

export class PushSenders extends Context.Service<PushSenders, PushSendersShape>()(
  "@t3tools/padcode-api/push/senders/PushSenders",
) {}

export const layer = Layer.effect(PushSenders)(
  Effect.gen(function* () {
    const config = yield* ApiConfig;
    const endpoints = yield* PushEndpoints;
    const apns = Option.isSome(config.apns)
      ? Option.some(yield* makeApns(config.apns.value, endpoints.apns))
      : Option.none();
    const fcm = Option.isSome(config.fcm)
      ? Option.some(yield* makeFcm(config.fcm.value, endpoints.fcm))
      : Option.none();
    if (Option.isNone(apns) && Option.isNone(fcm)) {
      yield* Effect.logInfo("push disabled: neither APNs nor FCM is configured");
    }
    return { apns, fcm };
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
