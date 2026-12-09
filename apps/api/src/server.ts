import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as ApiConfig from "./config.ts";
import * as Db from "./db.ts";
import { layerRoutes } from "./http.ts";

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ApiConfig.ApiConfig;
    return NodeHttpServer.layer(NodeHttp.createServer, { host: config.host, port: config.port });
  }),
);

export const layer = HttpRouter.serve(layerRoutes).pipe(
  Layer.provide(Db.layer),
  Layer.provide(layerHttpServer),
  Layer.provide(ApiConfig.layer),
);
