import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { makePaddockAdapterV2, PADDOCK_PROVIDER } from "@t3tools/provider-paddock/server";
import { setPaddockApiForTesting } from "@t3tools/provider-paddock/sandbox";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { makeRoutingFileSystem } from "../paddock/RoutingFileSystem.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as MissedTurnCatchUp from "./MissedTurnCatchUp.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const AGENT = "agt_01kdvdna00f1qs06g1g9zrkzhn";
const WORKSPACE = `/sandboxes/${AGENT}/workspace/repo`;
const SESSION = "ses_01aaaaaaaaaaaaaaaaaaaaaaaa";
const instanceId = ProviderInstanceId.make("paddock");
const modelSelection = { instanceId, model: "claude-sonnet-5-5" };
const threadId = ThreadId.make("thread:missed-turn-catch-up-sandbox");
const projectId = ProjectId.make("project:missed-turn-catch-up-sandbox");
const providerThreadId = ProviderThreadId.make("provider-thread:missed-turn-catch-up-sandbox");
const providerSessionId = ProviderSessionId.make("provider-session:missed-turn-catch-up-sandbox");

const makePaddock = () => {
  const sandboxCalls: Array<string> = [];
  const streams: Array<string> = [];
  const closedStreams: Array<string> = [];
  const sends: Array<string> = [];
  const waiting: Array<(frame: IteratorResult<unknown>) => void> = [];
  const pending: Array<unknown> = [];
  const deliver = (frame: unknown) => {
    const next = waiting.shift();
    if (next) next({ done: false, value: frame });
    else pending.push(frame);
  };
  const sandboxApi = (name: string) =>
    new Proxy(
      {},
      {
        get: (_target, method) => () => {
          sandboxCalls.push(`${name}.${String(method)}`);
          return Promise.reject(new Error(`${name}.${String(method)} wakes the sandbox`));
        },
      },
    );
  const client = {
    sessions: {
      get: async () => ({
        id: SESSION,
        agentId: AGENT,
        key: threadId,
        harness: "claude-code",
        cwd: "/workspace/repo",
        metadata: {},
        createdAt: "2026-12-07T00:00:00.000Z",
        deleted: false,
        running: false,
        pendingQuestions: [],
        config: { model: "claude-sonnet-5-5" },
        live: null,
      }),
      send: async () => {
        sends.push(SESSION);
        throw new Error("a harness turn needs no send");
      },
    },
    agents: {
      get: async () => ({ id: AGENT, sandbox: "sleeping" }),
      events: async () => ({ data: [], nextCursor: null }),
      stream: (agentId: string, options: { readonly session: string }) => {
        streams.push(`${agentId}/${options.session}`);
        return {
          [Symbol.asyncIterator]: () => ({
            next: () =>
              pending.length > 0
                ? Promise.resolve({ done: false, value: pending.shift() })
                : new Promise<IteratorResult<unknown>>((resolve) => waiting.push(resolve)),
            return: async () => ({ done: true as const, value: undefined }),
          }),
          close: () => {
            closedStreams.push(`${agentId}/${options.session}`);
          },
        };
      },
    },
    inbox: { schedules: async () => ({ data: [], nextCursor: null }) },
    files: sandboxApi("files"),
    sandbox: sandboxApi("sandbox"),
  };
  return { client, sandboxCalls, streams, closedStreams, sends, deliver };
};

const thread = (now: DateTime.Utc): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId,
  title: "Missed turn catch-up in a sandbox",
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  branchPullRequest: null,
  activeOrderKey: null,
  activeProviderThreadId: providerThreadId,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const providerThread = (now: DateTime.Utc): OrchestrationV2ProviderThread => ({
  id: providerThreadId,
  driver: PADDOCK_PROVIDER,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver: PADDOCK_PROVIDER, nativeId: SESSION, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
});

const project = {
  projectId,
  title: "Sandbox project",
  workspaceRoot: WORKSPACE,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  hasCustomTitle: false,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
  deletedAt: null,
};

const harness = () => {
  const paddock = makePaddock();
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const gitCalls: Array<string> = [];
  const layerFileSystem = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, makeRoutingFileSystem),
  ).pipe(Layer.provide(NodeServices.layer));
  const layerGit = Layer.mock(GitVcsDriver.GitVcsDriver)(
    new Proxy(
      {},
      {
        get: (_target, method) => () => {
          gitCalls.push(String(method));
          return Effect.die(`git ${String(method)} runs in the sandbox`);
        },
      },
    ) as never,
  );
  const layerProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: () => Effect.succeedSome(project as never),
  });
  const layerInstances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance: () => Effect.undefined,
  });
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(layerDatabase),
    Layer.provide(NodeCrypto.layer),
  );
  const layerEventSink = EventSink.layer.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDatabase)),
  );
  const layerRegistry = Layer.unwrap(
    makePaddockAdapterV2({
      instanceId,
      settings: { enabled: true, harness: "claude-code" },
      modelCatalog: Effect.succeed([
        {
          slug: "claude-sonnet-5-5",
          name: "claude-sonnet-5-5",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ]),
      client: () => paddock.client as never,
    }).pipe(Effect.map(ProviderAdapterRegistry.layerSingle)),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        layerFileSystem,
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (request) => Effect.sync(() => void offers.push(request)),
          take: Effect.never,
        }),
      ),
    ),
  );
  const layerSessions = ProviderSessionManager.layerWithOptions({ configureMcp: false }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerRegistry,
        layerFileSystem,
        layerStores,
        layerEventSink,
        IdAllocator.layer,
        McpProviderSessions.layer,
        Layer.mock(McpSessionRegistry.McpSessionRegistry)({}),
        CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSink, layerStores))),
        ProviderEventIngestor.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerInstances,
              layerEventSink,
              IdAllocator.layer,
              layerStores,
              ThreadCommandExecutor.layer,
              layerGit,
            ),
          ),
        ),
        ProviderInstallationGate.layer,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  const layerPolicy = RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjects,
        layerInstances,
        ServerSettings.layerTest(),
        WorkspaceFolders.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              TaskFolderStore.layer.pipe(
                Layer.provide(layerDatabase),
                Layer.provide(NodeServices.layer),
              ),
              layerGit,
              layerProjects,
              layerFileSystem,
            ),
          ),
          Layer.provide(NodeServices.layer),
          Layer.orDie,
        ),
      ),
    ),
  );
  const layerOrchestrator = Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      return Orchestrator.OrchestratorV2.of({
        getThreadRecords: () =>
          Effect.succeed({
            thread: thread(now),
            runs: [],
            providerThreads: [providerThread(now)],
            providerSessions: [],
          } as unknown as OrchestrationV2ThreadProjection),
      } as never);
    }),
  );
  const layer = MissedTurnCatchUp.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSessions,
        layerRegistry,
        layerPolicy,
        layerOrchestrator,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
        }),
      ),
    ),
  );
  return { paddock, gitCalls, offers, layer };
};

const withPaddock = <A, E, R>(
  paddock: ReturnType<typeof makePaddock>,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => setPaddockApiForTesting(paddock.client as never)),
    () => effect,
    () => Effect.sync(() => setPaddockApiForTesting(undefined)),
  );

it.effect("a server start resumes a Paddock thread without touching its sandbox", () => {
  const { paddock, gitCalls, layer } = harness();
  return withPaddock(
    paddock,
    Effect.gen(function* () {
      const catchUp = yield* MissedTurnCatchUp.MissedTurnCatchUp;
      yield* catchUp.resumeAtServerStart;
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));
      expect(paddock.streams).toEqual([`${AGENT}/${SESSION}`]);
      expect(paddock.sandboxCalls).toEqual([]);
      expect(gitCalls).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );
});

it.effect("a send resumes a Paddock thread without touching its sandbox", () => {
  const { paddock, gitCalls, layer } = harness();
  return withPaddock(
    paddock,
    Effect.gen(function* () {
      const catchUp = yield* MissedTurnCatchUp.MissedTurnCatchUp;
      yield* catchUp.beforeSend({
        type: "message.dispatch",
        commandId: CommandId.make("command:missed-turn-catch-up-sandbox"),
        threadId,
        messageId: MessageId.make("message:missed-turn-catch-up-sandbox"),
        text: "What happened while I was away?",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));
      expect(paddock.streams).toEqual([`${AGENT}/${SESSION}`]);
      expect(paddock.sandboxCalls).toEqual([]);
      expect(gitCalls).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );
});

const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));
const waitUntil = (check: () => boolean) =>
  Effect.yieldNow.pipe(Effect.repeat({ until: check, times: 1000 }));

const resumeAndIdle = Effect.fn(function* (paddock: ReturnType<typeof makePaddock>) {
  const catchUp = yield* MissedTurnCatchUp.MissedTurnCatchUp;
  yield* catchUp.resumeAtServerStart;
  yield* waitUntil(() => paddock.streams.length === 1);
  expect(paddock.streams).toEqual([`${AGENT}/${SESSION}`]);
  yield* TestClock.adjust("10 minutes");
  yield* settle;
});

it.effect(
  "a resumed Paddock thread with nothing running stays attached and offers a harness turn that starts 10 minutes later without a send",
  () => {
    const { paddock, offers, layer } = harness();
    return withPaddock(
      paddock,
      Effect.gen(function* () {
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        yield* resumeAndIdle(paddock);
        expect(paddock.closedStreams).toEqual([]);
        const attached = yield* sessions.get(providerSessionId);
        expect(Option.getOrThrow(attached).runsProviderStartedTurnsRemotely).toBe(true);

        paddock.deliver({
          type: "event",
          event: {
            id: "evt_harness_turn",
            seq: 1,
            type: "session.turn.started",
            v: 1,
            agentId: AGENT,
            sessionId: SESSION,
            threadId: "main",
            turnId: "trn_cron",
            actor: { type: "system", id: null, name: null },
            cause: null,
            occurredAt: "2026-12-07T00:10:00.000Z",
            recordedAt: "2026-12-07T00:10:00.000Z",
            data: { origin: "harness", triggers: [] },
          },
        });
        yield* waitUntil(() => offers.length > 0);
        expect(offers.map((offer) => offer.threadId)).toEqual([threadId]);
        expect(paddock.sends).toEqual([]);
        expect(paddock.streams).toEqual([`${AGENT}/${SESSION}`]);
      }).pipe(Effect.provide(layer)),
    );
  },
);

it.effect("an attached Paddock thread is released when its session is deleted", () => {
  const { paddock, layer } = harness();
  return withPaddock(
    paddock,
    Effect.gen(function* () {
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      yield* resumeAndIdle(paddock);
      expect(Option.isSome(yield* sessions.get(providerSessionId))).toBe(true);

      paddock.deliver({ type: "end", reason: "deleted" });
      yield* waitUntil(() => paddock.closedStreams.length > 0);
      yield* settle;
      expect(Option.isNone(yield* sessions.get(providerSessionId))).toBe(true);
      expect(paddock.closedStreams).toEqual([`${AGENT}/${SESSION}`]);
    }).pipe(Effect.provide(layer)),
  );
});
