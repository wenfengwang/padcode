import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { makePaddockAdapterV2, PADDOCK_PROVIDER } from "@t3tools/provider-paddock/server";
import {
  deriveAgentId,
  deriveMessageId,
  toSandboxVirtualPath,
} from "@t3tools/provider-paddock/sandbox";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provide(layerTestDatabase));
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingestor-git-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerEmptyInstances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
  getInstance: () => Effect.undefined,
});
const layerTest = Layer.mergeAll(
  NodeServices.layer,
  layerTestStores,
  layerTestEventSink,
  IdAllocator.layer,
  ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEmptyInstances,
        layerTestStores,
        layerTestEventSink,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        layerGit,
      ),
    ),
  ),
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

function threadCreatedEvent(
  now: DateTime.Utc,
): Effect.Effect<
  OrchestrationV2DomainEvent,
  IdAllocator.IdAllocatorV2Error,
  IdAllocator.IdAllocatorV2
> {
  return Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectId = yield* idAllocator.allocate.project({
      fixtureName: "provider-event-ingestor",
    });
    const threadId = yield* idAllocator.allocate.thread({
      fixtureName: "provider-event-ingestor",
      projectId,
    });
    const providerThreadId = idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    });
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId,
      title: "Provider event ingestor",
      providerInstanceId: modelSelection.instanceId,
      modelSelection: modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      branchPullRequest: null,
      activeOrderKey: null,
      activeProviderThreadId: providerThreadId,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    return {
      id: yield* idAllocator.allocate.event({ threadId }),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    };
  });
}

it.layer(layerTest)("ProviderEventIngestorV2 with Paddock", (it) => {
  it.effect("places a Paddock steer where the turn read it", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadEvent = yield* threadCreatedEvent(now);
      const threadId = threadEvent.threadId;
      yield* eventSink.write({ events: [threadEvent] });
      const providerSessionId = yield* idAllocator.allocate.providerSession({
        providerInstanceId: modelSelection.instanceId,
        threadId,
      });

      const agentId = deriveAgentId("https://example.com/repo.git");
      const session = {
        id: "ses_steer",
        agentId,
        config: { model: "claude-sonnet", permissionMode: "bypass" },
      };
      const frames: Array<unknown> = [];
      let wake: (() => void) | undefined;
      let seq = 10;
      const deliver = (type: string, data: unknown) => {
        frames.push({
          type: "event",
          event: {
            id: `evt_${++seq}`,
            seq,
            type,
            sessionId: session.id,
            threadId: "main",
            turnId: "trn_1",
            occurredAt: now,
            data,
          },
        });
        wake?.();
      };
      const client = {
        sessions: {
          create: async () => session,
          send: async (_agent: string, request: { message: { id: string } }) => ({
            messageId: request.message.id,
            sessionId: session.id,
            sessionCreated: false,
            seq: 1_000,
          }),
        },
        agents: {
          events: async () => ({ data: [{ seq: 10 }], nextCursor: null }),
          stream: () => ({
            [Symbol.asyncIterator]() {
              return this;
            },
            next: async () => {
              while (frames.length === 0) await new Promise<void>((resolve) => (wake = resolve));
              return { value: frames.shift(), done: false };
            },
            close: () => undefined,
          }),
        },
      };
      const runtimePolicy = {
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: toSandboxVirtualPath(agentId, "/workspace/repo"),
      } as const;
      const paddockSelection = { instanceId: modelSelection.instanceId, model: "claude-sonnet" };
      const adapter = yield* makePaddockAdapterV2({
        instanceId: modelSelection.instanceId,
        settings: { enabled: true, harness: "claude-code" },
        modelCatalog: Effect.succeed([
          {
            slug: "claude-sonnet",
            name: "Claude Sonnet",
            isCustom: false,
            isDefault: true,
            capabilities: null,
          },
        ]),
        client: () => client as never,
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId,
        modelSelection: paddockSelection,
        runtimePolicy,
      });
      const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(emitted, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: paddockSelection,
        runtimePolicy,
      });
      const runId = RunId.make("run:paddock-steer");
      const labels = new Map<TurnItemId, string>();
      const ingestUntil = (done: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
        Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(emitted);
            if (event.type === "turn_item.updated") {
              const item = event.turnItem;
              labels.set(
                item.id,
                item.type === "command_execution"
                  ? `$ ${item.input}`
                  : item.type === "assistant_message"
                    ? `text: ${item.text}`
                    : item.type,
              );
            }
            if (event.type === "turn_item.updated" || event.type === "steer.updated")
              yield* ingestor.ingestNormalized({
                providerSessionId,
                providerInstanceId: modelSelection.instanceId,
                threadId,
                event,
              });
            if (done(event)) return event;
          }
        });
      const isCommand =
        (command: string, status: string) => (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.input === command &&
          event.turnItem.status === status;
      const toolCall = (id: string, command: string) =>
        deliver("message.created", {
          message: {
            id,
            kind: "assistant.tool_call",
            content: { tool: "shell", rawName: "Bash", input: { command } },
            replyTo: null,
          },
        });
      const toolResult = (callId: string) =>
        deliver("message.created", {
          message: {
            id: `${callId}_result`,
            kind: "assistant.tool_result",
            content: { tool: "shell", output: "ok\n", isError: false },
            replyTo: callId,
          },
        });

      yield* runtime.startTurn({
        appThread: { id: threadId },
        threadId,
        runId,
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt:paddock-steer"),
        rootNodeId: NodeId.make("node:paddock-steer"),
        providerThread,
        message: {
          messageId: MessageId.make("message:paddock-prompt"),
          text: "check the files",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
        modelSelection: paddockSelection,
        runtimePolicy,
      } as never);
      deliver("session.turn.started", { origin: "user", triggers: [] });
      toolCall("msg_c1", "ls");
      toolResult("msg_c1");
      const started = yield* ingestUntil(isCommand("ls", "completed"));
      assert.equal(started.type, "turn_item.updated");

      const messageId = MessageId.make("message:paddock-steer");
      const steer: OrchestrationV2TurnItem = {
        id: idAllocator.derive.userTurnItem({ messageId }),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "pending",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId,
        inputIntent: "steer",
        text: "also check b",
        attachments: [],
      };
      labels.set(steer.id, "steer");
      yield* ingestor.ingestNormalized({
        providerSessionId,
        providerInstanceId: modelSelection.instanceId,
        threadId,
        event: { type: "turn_item.updated", driver: PADDOCK_PROVIDER, turnItem: steer },
      });
      const providerTurnId = (started as { turnItem: OrchestrationV2TurnItem }).turnItem
        .providerTurnId!;
      yield* runtime.steerTurn({
        threadId,
        runId,
        providerThread,
        providerTurnId,
        message: {
          messageId,
          text: steer.text,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      toolCall("msg_c2", "pwd");
      toolResult("msg_c2");
      deliver("message.accepted", { messageId: deriveMessageId(messageId, 0) });
      toolCall("msg_c3", "ls b");
      toolResult("msg_c3");
      deliver("message.created", {
        message: { id: "msg_t", kind: "assistant.text", content: { text: "Done." }, replyTo: null },
      });
      deliver("session.turn.ended", {
        outcome: "completed",
        reason: null,
        error: null,
        summary: null,
      });
      yield* ingestUntil((event) => event.type === "turn.terminal");

      const rows = yield* Effect.forEach(Array.from(labels.keys()), (itemId) =>
        projectionStore.getTurnItem({ threadId, itemId }),
      );
      const timeline = rows
        .flatMap((row) => (row ? [row] : []))
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .map((row) => labels.get(row.id));
      assert.deepEqual(timeline, ["$ ls", "$ pwd", "steer", "$ ls b", "text: Done."]);
      assert.equal(
        (yield* projectionStore.getTurnItem({ threadId, itemId: steer.id }))?.status,
        "completed",
      );
    }).pipe(
      Effect.provide(TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer))),
      Effect.scoped,
    ),
  );
});
