import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as AgentFiles from "./agentFiles.ts";
import * as AutoSettle from "./autoSettle.ts";
import * as AuthRoutes from "./authRoutes.ts";
import * as ApiConfig from "./config.ts";
import * as Credentials from "./credentials.ts";
import * as Db from "./db.ts";
import * as Events from "./events.ts";
import * as GitHubApi from "./github/api.ts";
import * as GitHubMedia from "./github/media.ts";
import * as GitHubRoutes from "./github/routes.ts";
import * as GitHubTracker from "./github/tracker.ts";
import * as Http from "./http.ts";
import * as PaddockRoutes from "./paddockRoutes.ts";
import * as Push from "./push/handler.ts";
import * as PushRoutes from "./push/routes.ts";
import * as PushSenders from "./push/senders.ts";
import * as QueueDispatch from "./queue/queue.ts";
import * as QueueRoutes from "./queue/routes.ts";
import * as ReadStateRoutes from "./readStateRoutes.ts";
import * as ScheduledTaskRoutes from "./scheduledTasks/routes.ts";
import * as ScheduledTasks from "./scheduledTasks/runner.ts";
import * as SearchRoutes from "./search/routes.ts";
import * as SettingsRoutes from "./settingsRoutes.ts";
import * as Shares from "./shares.ts";
import * as Streams from "./streams/consumer.ts";
import * as UsagePrices from "./usagePrices.ts";
import * as Voice from "./voice/routes.ts";

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ApiConfig.ApiConfig;
    return NodeHttpServer.layer(NodeHttp.createServer, { host: config.host, port: config.port });
  }),
);

export const layerRoutes = Layer.mergeAll(
  AuthRoutes.layer,
  PaddockRoutes.layer,
  AgentFiles.layer,
  Voice.layer,
  SettingsRoutes.layer,
  ReadStateRoutes.layer,
  Events.layerRoutes,
  GitHubRoutes.layer,
  GitHubMedia.layer,
  PushRoutes.layer,
  SearchRoutes.layer,
  Shares.layer,
  QueueRoutes.layer,
  ScheduledTaskRoutes.layer,
  UsagePrices.layerRoutes,
).pipe(
  Layer.provide(GitHubApi.layer),
  Layer.provide(UsagePrices.layer),
  Layer.provideMerge(Http.layerRoutes),
);

export const layer = HttpRouter.serve(layerRoutes).pipe(
  Layer.merge(GitHubTracker.layer.pipe(Layer.provide(GitHubApi.layer))),
  Layer.merge(Streams.layer),
  Layer.merge(QueueDispatch.layerDispatcher),
  Layer.merge(Push.layerHeldCompletions),
  Layer.merge(AutoSettle.layerSweeper),
  Layer.merge(ScheduledTasks.layerRunner),
  Layer.provide(PushSenders.layer),
  Layer.provide(PushSenders.layerEndpoints),
  Layer.provide(layerHttpServer),
  Layer.provide(Credentials.layer),
  Layer.provide(Db.layer),
  Layer.provide(ApiConfig.layer),
);
