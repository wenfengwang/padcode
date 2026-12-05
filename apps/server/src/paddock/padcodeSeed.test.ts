import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { PaddockHistoryMessage } from "@t3tools/provider-paddock/history";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  PadcodeSeedError,
  runPadcodeSeed,
  seededProjectId,
  seededThreadId,
  type PadcodeSeedFile,
  type SeedPaddock,
} from "./padcodeSeed.ts";

const AGENT = "agt_01m92216xkadh5jrmjgspjadzt";
const ROOT = `/sandboxes/${AGENT}/home/user/workspace`;
const LIVE = "ses_01m922gsryeat801s6mgp2pa5j";
const HISTORY = "ses_01m922hxgyeaytz6p1t3dgcewv";
const INSTANCE = ProviderInstanceId.make("paddock-claude");

const FILE: PadcodeSeedFile = {
  projects: [
    {
      agentId: AGENT,
      title: "Rehearsal workspace",
      sandboxPath: "/home/user/workspace",
      workspaceRoot: ROOT,
      threads: [
        { kind: "live", title: "Codeword", paddockSessionId: LIVE, migratedFrom: "ses_old" },
        {
          kind: "history",
          title: "Codeword (0.0 history)",
          paddockSessionId: HISTORY,
          migratedFrom: "ses_old",
        },
      ],
    },
  ],
};

const HISTORY_MESSAGES: Record<string, ReadonlyArray<PaddockHistoryMessage>> = {
  [LIVE]: [
    { id: "msg_1", role: "user", text: "codeword?", occurredAt: "2026-12-05T10:00:00.000Z" },
    { id: "msg_2", role: "assistant", text: "ORCHID-7731", occurredAt: "2026-12-05T10:00:05Z" },
  ],
  [HISTORY]: [
    { id: "msg_3", role: "user", text: "remember ORCHID-7731", occurredAt: "2026-11-01T09:00:00Z" },
    { id: "msg_4", role: "assistant", text: "Noted.", occurredAt: "2026-11-01T09:00:10Z" },
    { id: "msg_5", role: "user", text: "write notes.txt", occurredAt: "2026-11-01T09:01:00Z" },
  ],
};

const makePaddock = (agentOf: (sessionId: string) => string = () => AGENT) =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const paddock: SeedPaddock = {
      getSession: (id) =>
        Effect.succeed({
          id,
          agentId: agentOf(id),
          deleted: false,
          createdAt: "2026-12-05T09:00:00.000Z",
          model: "claude-opus",
          runtimeMode: "full-access" as const,
        }),
      readHistory: (_agentId, sessionId) =>
        Ref.update(reads, (n) => n + 1).pipe(Effect.as(HISTORY_MESSAGES[sessionId] ?? [])),
    };
    return { paddock, reads };
  });

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: () => Effect.succeed(null),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: () => Effect.succeed(null),
  }),
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layerProjectService,
  RuntimeLayer.layerEventSink,
  ProjectionStore.layer,
  IdAllocator.layer,
).pipe(
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(layerWorkspacePaths),
  Layer.provideMerge(layerMetadata),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "padcode-seed-test-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(layerTest)("padcode-seed", (it) => {
  it.effect("binds a thread per session with its history, and a re-run adds nothing", () =>
    Effect.gen(function* () {
      const { paddock, reads } = yield* makePaddock();
      const first = yield* runPadcodeSeed({ file: FILE, instanceId: INSTANCE, paddock });
      const projectId = seededProjectId(ROOT);
      assert.deepEqual(first, [
        `project ${projectId} created ${ROOT}`,
        `thread ${seededThreadId(LIVE)} (live ${LIVE}) created with 2 messages`,
        `thread ${seededThreadId(HISTORY)} (history ${HISTORY}) created with 3 messages`,
      ]);

      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const records = yield* projections.getThreadRecords(seededThreadId(HISTORY), [
        "messages",
        "providerThreads",
      ]);
      assert.strictEqual(records.thread.projectId, projectId);
      assert.strictEqual(records.thread.title, "Codeword (0.0 history)");
      assert.strictEqual(records.thread.historyOrigin, "v1_import");
      assert.strictEqual(records.thread.modelSelection.instanceId, INSTANCE);
      assert.deepEqual(
        records.messages.map((message) => [message.role, message.text, message.runId]),
        [
          ["user", "remember ORCHID-7731", null],
          ["assistant", "Noted.", null],
          ["user", "write notes.txt", null],
        ],
      );
      const [providerThread] = records.providerThreads;
      assert.strictEqual(records.providerThreads.length, 1);
      assert.strictEqual(records.thread.activeProviderThreadId, providerThread?.id);
      assert.strictEqual(providerThread?.nativeThreadRef?.driver, "paddock");
      assert.strictEqual(providerThread?.nativeThreadRef?.nativeId, HISTORY);
      assert.strictEqual(providerThread?.providerSessionId, null);

      const second = yield* runPadcodeSeed({ file: FILE, instanceId: INSTANCE, paddock });
      assert.deepEqual(second, [
        `project ${projectId} exists ${ROOT}`,
        `thread ${seededThreadId(LIVE)} (live ${LIVE}) exists`,
        `thread ${seededThreadId(HISTORY)} (history ${HISTORY}) exists`,
      ]);
      assert.strictEqual(yield* Ref.get(reads), 2);
      const again = yield* projections.getThreadRecords(seededThreadId(HISTORY), ["messages"]);
      assert.strictEqual(again.messages.length, 3);
      const snapshot = yield* (yield* ProjectService.ProjectService).snapshot;
      assert.strictEqual(
        snapshot.projects.filter((project) => project.workspaceRoot === ROOT).length,
        1,
      );
    }),
  );

  it.effect("refuses a session of another agent and a path outside the agent", () =>
    Effect.gen(function* () {
      const { paddock } = yield* makePaddock(() => "agt_01m9zzzzzzzzzzzzzzzzzzzzzz");
      const file: PadcodeSeedFile = {
        projects: [
          {
            ...FILE.projects[0]!,
            workspaceRoot: `/sandboxes/${AGENT}/srv/other`,
            threads: [
              { kind: "live", title: "x", paddockSessionId: "ses_01m9yyyyyyyyyyyyyyyyyyyyyy" },
            ],
          },
        ],
      };
      const wrongAgent = yield* runPadcodeSeed({ file, instanceId: INSTANCE, paddock }).pipe(
        Effect.flip,
      );
      assert.instanceOf(wrongAgent, PadcodeSeedError);
      assert.include(wrongAgent.message, "belongs to agent");

      const outside = yield* runPadcodeSeed({
        file: { projects: [{ ...FILE.projects[0]!, workspaceRoot: "/home/user/workspace" }] },
        instanceId: INSTANCE,
        paddock,
      }).pipe(Effect.flip);
      assert.include(outside.message, "is not a /sandboxes/");
    }),
  );
  it.effect("uses a project the owner already added at the same path", () =>
    Effect.gen(function* () {
      const { paddock } = yield* makePaddock();
      const root = `/sandboxes/${AGENT}/home/user/other`;
      const added = yield* (yield* ProjectService.ProjectService).create({
        commandId: CommandId.make("cmd-added-by-owner"),
        projectId: ProjectId.make("project-added-by-owner"),
        title: "other",
        workspaceRoot: root,
      });
      const report = yield* runPadcodeSeed({
        file: {
          projects: [
            {
              ...FILE.projects[0]!,
              workspaceRoot: root,
              threads: [
                {
                  kind: "live",
                  title: "Other",
                  paddockSessionId: "ses_01m9xxxxxxxxxxxxxxxxxxxxxx",
                },
              ],
            },
          ],
        },
        instanceId: INSTANCE,
        paddock,
      });
      assert.strictEqual(report[0], `project ${added.id} exists ${root}`);
      const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
        seededThreadId("ses_01m9xxxxxxxxxxxxxxxxxxxxxx"),
        [],
      );
      assert.strictEqual(records.thread.projectId, added.id);
    }),
  );
});
