import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { PaddockHistoryMessage } from "@t3tools/provider-paddock/history";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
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
  PadcodeSeedFile,
  runPadcodeSeed,
  seededProjectId,
  seededThreadEvents,
  seededThreadId,
  type SeedPaddock,
  type SeedPaddockSession,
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
    { id: "msg_4", role: "reasoning", text: "Store it.", occurredAt: "2026-11-01T09:00:05Z" },
    { id: "msg_5", role: "reasoning", text: " ", occurredAt: "2026-11-01T09:00:06Z" },
    { id: "msg_6", role: "assistant", text: "Noted.", occurredAt: "2026-11-01T09:00:10Z" },
    { id: "msg_7", role: "user", text: "write notes.txt", occurredAt: "2026-11-01T09:01:00Z" },
  ],
};

const sessionId = (n: number) => `ses_01m9${String(n).padStart(22, "0")}`;

/** A Paddock double: every session belongs to AGENT at its workspace unless overridden. */
const makePaddock = (overrides: Record<string, Partial<SeedPaddockSession>> = {}) =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0);
    const paddock: SeedPaddock = {
      getSession: (id) =>
        Effect.succeed({
          id,
          agentId: AGENT,
          deleted: false,
          createdAt: "2026-12-05T09:00:00.000Z",
          cwd: "/home/user/workspace",
          harness: "claude-code",
          model: id === HISTORY ? null : "claude-opus",
          runtimeMode: id === HISTORY ? null : ("auto" as const),
          ...overrides[id],
        }),
      readHistory: (_agentId, id) =>
        Ref.update(reads, (n) => n + 1).pipe(Effect.as(HISTORY_MESSAGES[id] ?? [])),
    };
    return { paddock, reads };
  });

const seed = (file: PadcodeSeedFile, paddock: SeedPaddock) =>
  runPadcodeSeed({ file, instanceId: INSTANCE, harness: "claude-code", paddock });

const entry = (
  root: string,
  threads: ReadonlyArray<{
    readonly kind: "live" | "history";
    readonly title: string;
    readonly paddockSessionId: string;
  }>,
) => ({
  agentId: AGENT,
  title: "t",
  sandboxPath: root.slice(`/sandboxes/${AGENT}`.length),
  workspaceRoot: root,
  threads,
});

const projectAt = (root: string) =>
  Effect.gen(function* () {
    const snapshot = yield* (yield* ProjectService.ProjectService).snapshot;
    return snapshot.projects.filter((project) => project.workspaceRoot === root);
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
  it.effect(
    "binds the live thread, leaves the history thread unbound, and a re-run adds nothing",
    () =>
      Effect.gen(function* () {
        const { paddock, reads } = yield* makePaddock();
        const first = yield* seed(FILE, paddock);
        const projectId = seededProjectId(ROOT);
        assert.deepEqual(first, {
          incomplete: 0,
          report: [
            `project ${projectId} created ${ROOT}`,
            `thread ${seededThreadId(LIVE)} (live ${LIVE}) created with 2 messages`,
            `thread ${seededThreadId(HISTORY)} (history ${HISTORY}) created with 4 messages`,
          ],
        });

        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const live = yield* projections.getThreadRecords(seededThreadId(LIVE), [
          "messages",
          "providerThreads",
        ]);
        assert.strictEqual(live.thread.historyOrigin, "v1_import");
        const [bound] = live.providerThreads;
        assert.strictEqual(live.providerThreads.length, 1);
        assert.strictEqual(live.thread.activeProviderThreadId, bound?.id);
        assert.strictEqual(bound?.nativeThreadRef?.nativeId, LIVE);
        assert.strictEqual(bound?.providerSessionId, null);

        const history = yield* projections.getThreadRecords(seededThreadId(HISTORY), [
          "messages",
          "providerThreads",
          "turnItems",
        ]);
        assert.strictEqual(history.thread.projectId, projectId);
        assert.strictEqual(history.thread.title, "Codeword (0.0 history)");
        assert.strictEqual(history.thread.historyOrigin, "v1_import");
        // Never sent into the history session: a send starts a new one with this history as context.
        assert.strictEqual(history.thread.activeProviderThreadId, null);
        assert.strictEqual(history.providerThreads.length, 0);
        // The history session has no config; its thread takes the live session's.
        assert.deepEqual(history.thread.modelSelection, {
          instanceId: INSTANCE,
          model: "claude-opus",
        });
        assert.strictEqual(history.thread.runtimeMode, "auto");
        assert.deepEqual(
          history.messages.map((message) => [message.role, message.text, message.runId]),
          [
            ["user", "remember ORCHID-7731", null],
            ["assistant", "Noted.", null],
            ["user", "write notes.txt", null],
          ],
        );
        assert.deepEqual(
          history.turnItems.filter((item) => item.type === "reasoning").map((item) => item.text),
          ["Store it."],
        );

        const second = yield* seed(FILE, paddock);
        assert.deepEqual(second, {
          incomplete: 0,
          report: [
            `project ${projectId} exists ${ROOT}`,
            `thread ${seededThreadId(LIVE)} (live ${LIVE}) exists`,
            `thread ${seededThreadId(HISTORY)} (history ${HISTORY}) exists`,
          ],
        });
        assert.strictEqual(yield* Ref.get(reads), 2);
        assert.strictEqual((yield* projectAt(ROOT)).length, 1);
      }),
  );

  it.effect("reads Go's null lists as empty", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(PadcodeSeedFile));
      const { paddock } = yield* makePaddock();
      assert.deepEqual(yield* seed(yield* decode('{"projects":null}'), paddock), {
        incomplete: 0,
        report: [],
      });
      const root = `/sandboxes/${AGENT}/home/user/empty`;
      const file = yield* decode(
        `{"projects":[{"agentId":"${AGENT}","title":"t","sandboxPath":"/home/user/empty","workspaceRoot":"${root}","threads":null}]}`,
      );
      const result = yield* seed(file, paddock);
      assert.deepEqual(result.report, [`project ${seededProjectId(root)} created ${root}`]);
    }),
  );

  it.effect("checks an entry fully before writing it, and runs the next entries", () =>
    Effect.gen(function* () {
      const bad = (n: number) => `/sandboxes/${AGENT}/srv/bad${n}`;
      const good = `/sandboxes/${AGENT}/srv/good`;
      const { paddock } = yield* makePaddock({
        [sessionId(1)]: { agentId: "agt_01m9zzzzzzzzzzzzzzzzzzzzzz" },
        [sessionId(2)]: { deleted: true },
        [sessionId(3)]: { cwd: "/somewhere/else" },
        [sessionId(4)]: { harness: "codex", cwd: "/srv/bad4" },
        [sessionId(8)]: { cwd: "/srv/bad1" },
        [sessionId(5)]: { cwd: "/srv/good" },
      });
      const live = (n: number) => ({
        kind: "live" as const,
        title: `t${n}`,
        paddockSessionId: sessionId(n),
      });
      const result = yield* seed(
        {
          projects: [
            // The second session fails, so the first is not written either.
            { ...entry(bad(1), [live(8), live(1)]) },
            { ...entry(bad(2), [live(2)]) },
            { ...entry(bad(3), [live(3)]) },
            { ...entry(bad(4), [live(4)]) },
            { ...entry(bad(5), [{ ...live(5), paddockSessionId: "ses_nope" }]) },
            { ...entry(bad(6), []), sandboxPath: "/srv/other" },
            { ...entry("/home/user/workspace", []) },
            { ...entry(good, [live(5)]) },
          ],
        },
        paddock,
      );
      assert.strictEqual(result.incomplete, 7);
      const failed = result.report.filter((line) => line.startsWith("FAILED "));
      assert.strictEqual(failed.length, 7);
      assert.include(failed[0], "belongs to agent");
      assert.include(failed[1], "is deleted");
      assert.include(failed[2], "cwd /somewhere/else");
      assert.include(failed[3], "runs codex");
      assert.include(failed[4], "is not a Paddock session id");
      assert.include(failed[5], "sandboxPath /srv/other");
      assert.include(failed[6], "is not a /sandboxes/");
      for (let n = 1; n <= 6; n++) assert.strictEqual((yield* projectAt(bad(n))).length, 0);
      assert.include(result.report.at(-1), `(live ${sessionId(5)}) created with 0 messages`);
    }),
  );

  it.effect("skips a session another thread is bound to and reports it", () =>
    Effect.gen(function* () {
      const { paddock } = yield* makePaddock({ [sessionId(6)]: { cwd: "/srv/bound" } });
      const root = `/sandboxes/${AGENT}/srv/bound`;
      const other = yield* seed({ projects: [entry(root, [])] }, paddock);
      assert.strictEqual(other.incomplete, 0);
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const { events } = seededThreadEvents({
        threadId: ThreadId.make("thread-bound-by-hand"),
        projectId: seededProjectId(root),
        title: "bound by hand",
        instanceId: INSTANCE,
        model: "claude-sonnet",
        runtimeMode: "auto",
        createdAt: "2026-12-05T09:00:00.000Z",
        bind: {
          providerThreadId: idAllocator.derive.providerThread({
            driver: ProviderDriverKind.make("paddock"),
            providerInstanceId: INSTANCE,
            nativeThreadId: sessionId(6),
          }),
          sessionId: sessionId(6),
        },
        history: [],
      });
      yield* (yield* EventSink.EventSinkV2).write({ events });
      const result = yield* seed(
        { projects: [entry(root, [{ kind: "live", title: "x", paddockSessionId: sessionId(6) }])] },
        paddock,
      );
      assert.strictEqual(result.incomplete, 1);
      assert.match(result.report.at(-1) ?? "", /^SKIPPED thread .* another thread is bound/);
    }),
  );

  it.effect("uses a project the owner already added at the same path", () =>
    Effect.gen(function* () {
      const { paddock } = yield* makePaddock({ [sessionId(7)]: { cwd: "/home/user/other" } });
      const root = `/sandboxes/${AGENT}/home/user/other`;
      const added = yield* (yield* ProjectService.ProjectService).create({
        commandId: CommandId.make("cmd-added-by-owner"),
        projectId: ProjectId.make("project-added-by-owner"),
        title: "other",
        workspaceRoot: root,
      });
      const result = yield* seed(
        {
          projects: [
            entry(root, [{ kind: "live", title: "Other", paddockSessionId: sessionId(7) }]),
          ],
        },
        paddock,
      );
      assert.strictEqual(result.report[0], `project ${added.id} exists ${root}`);
      const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
        seededThreadId(sessionId(7)),
        [],
      );
      assert.strictEqual(records.thread.projectId, added.id);
    }),
  );
});
