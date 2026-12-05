import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { readPaddockHistory } from "@t3tools/provider-paddock/history";
import { paddockApi } from "@t3tools/provider-paddock/sandbox";
import { fromPermissionMode } from "@t3tools/provider-paddock/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { PadcodeSeedError, type SeedPaddock } from "./padcodeSeed.ts";
import * as RoutingFileSystem from "./RoutingFileSystem.ts";

/**
 * The services padcode-seed writes through: the project service and the event sink over this
 * home's database, as `t3 project add` runs them offline, with sandbox paths routed to Paddock.
 */
export const layerPadcodeSeed = Layer.mergeAll(
  RuntimeLayer.layerProjectService,
  RuntimeLayer.layerEventSink,
  ProjectionStore.layer,
  IdAllocator.layer,
).pipe(
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(RepositoryIdentityResolver.layer),
  Layer.provideMerge(
    ProjectFaviconResolver.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(T3ProjectFileLoader.layer),
    ),
  ),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(
    ServerSettings.layer.pipe(
      Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layer)),
    ),
  ),
  // Built after acquireServerOwnership, like the offline project commands.
  Layer.provideMerge(SqlitePersistence.layerConfig),
  Layer.provide(RoutingFileSystem.layer.pipe(Layer.provide(NodeServices.layer))),
);

const attempt = <A>(detail: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new PadcodeSeedError({ detail, cause }) });

/** Reads sessions and their conversations with the server's Paddock client. */
export const paddockSeedSource: SeedPaddock = {
  getSession: (sessionId) =>
    attempt(`cannot read the Paddock session ${sessionId}`, () =>
      paddockApi().sessions.get(sessionId),
    ).pipe(
      Effect.map((session) => {
        const config = (session.config ?? {}) as { model?: unknown; permissionMode?: unknown };
        return {
          id: session.id,
          agentId: session.agentId,
          deleted: session.deleted,
          createdAt: session.createdAt,
          cwd: session.cwd,
          harness: session.harness,
          model: typeof config.model === "string" && config.model ? config.model : null,
          runtimeMode:
            typeof config.permissionMode === "string" && config.permissionMode
              ? fromPermissionMode(config.permissionMode)
              : null,
        };
      }),
    ),
  readHistory: (agentId, sessionId) =>
    attempt(`cannot read the history of the Paddock session ${sessionId}`, () =>
      readPaddockHistory(paddockApi(), agentId, sessionId),
    ),
};
