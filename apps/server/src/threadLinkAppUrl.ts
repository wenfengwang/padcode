import { addThreadLinkAppUrl } from "@t3tools/shared/threadLinks";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "./config.ts";
import { runtimeOriginForConfig } from "./serverRuntimeState.ts";

const publicUrlConfig = Config.String("PADCODE_PUBLIC_URL").pipe(Config.option);

/** The app thread and prompt links open: the deploy's public URL, else the web app this server serves. */
export const threadLinkAppUrl = Effect.gen(function* () {
  const publicUrl = yield* publicUrlConfig.pipe(Effect.orElseSucceed(() => Option.none<string>()));
  if (Option.isSome(publicUrl)) return publicUrl.value;
  const config = yield* ServerConfig.ServerConfig;
  return config.devUrl?.origin ?? runtimeOriginForConfig(config, config.port);
});

export const layer = Layer.effectDiscard(Effect.map(threadLinkAppUrl, addThreadLinkAppUrl));
