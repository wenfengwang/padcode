// @effect-diagnostics globalRandom:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { Paddock, StreamFrame } from "@paddockai/server";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { deriveAgentId, deriveMessageId, toSandboxVirtualPath } from "../sandbox.ts";
import { makePaddockAdapterV2, PADDOCK_PROVIDER } from "./adapter.ts";

const FIXED_TIME = "2026-01-01T00:00:00.000Z";
const AGENT = deriveAgentId("https://example.com/repo.git");
const CWD = toSandboxVirtualPath(AGENT, "/workspace/repo");
const INSTANCE = ProviderInstanceId.make("paddock-claude");
const THREAD = ThreadId.make("thread-1");

/** A Paddock client double: records calls, and the test pushes stream frames. */
function makeFakePaddock() {
  const calls: Array<{ op: string; args: unknown }> = [];
  const queued = new Map<string, number>();
  let seq = 10;
  let push: ((frame: StreamFrame) => void) | undefined;
  const backlog: Array<StreamFrame> = [];
  const history: Array<unknown> = [];
  const session = {
    id: "ses_01aaaaaaaaaaaaaaaaaaaaaaaa",
    agentId: AGENT,
    key: THREAD,
    harness: "claude-code",
    cwd: "/workspace/repo",
    metadata: {},
    createdAt: FIXED_TIME,
    deleted: false,
    running: false,
    pendingQuestions: [],
    config: { model: "claude-sonnet" },
    live: null as unknown,
  };
  const client = {
    sessions: {
      create: async (agentId: string, request: unknown) => {
        calls.push({ op: "sessions.create", args: { agentId, request } });
        return session;
      },
      get: async (id: string) => {
        calls.push({ op: "sessions.get", args: { id } });
        return session;
      },
      send: async (agentId: string, request: { message: { id: string } }) => {
        calls.push({ op: "sessions.send", args: { agentId, request } });
        const id = request.message.id;
        if (!queued.has(id)) queued.set(id, ++seq);
        return {
          messageId: id,
          sessionId: session.id,
          sessionCreated: false,
          seq: queued.get(id)!,
        };
      },
      stop: async (sessionId: string) => {
        calls.push({ op: "sessions.stop", args: { sessionId } });
        return { messageId: "msg_stop", sessionId, sessionCreated: false, seq: ++seq };
      },
      answer: async (sessionId: string, questionId: string, request: unknown) => {
        calls.push({ op: "sessions.answer", args: { sessionId, questionId, request } });
        return {};
      },
      updateConfig: async (sessionId: string, request: unknown) => {
        calls.push({ op: "sessions.updateConfig", args: { sessionId, request } });
        return session;
      },
    },
    agents: {
      events: async (_agentId: string, options: { types?: ReadonlyArray<string> }) =>
        options.types?.includes("message.created")
          ? { data: history, nextCursor: null }
          : { data: [{ seq: 10 }], nextCursor: null },
      stream: (agentId: string, options: { after?: number }) => {
        calls.push({ op: "agents.stream", args: { agentId, after: options.after } });
        push = undefined;
        const iterator: AsyncIterableIterator<StreamFrame> & { close: () => void } = {
          [Symbol.asyncIterator]() {
            return this;
          },
          next: () =>
            new Promise<IteratorResult<StreamFrame>>((resolve) => {
              const frame = backlog.shift();
              if (frame) return resolve({ value: frame, done: false });
              push = (next) => {
                push = undefined;
                resolve({ value: next, done: false });
              };
            }),
          close: () => undefined,
        };
        return iterator;
      },
    },
    files: { write: async () => ({}) },
  };
  const deliver = (frame: StreamFrame) => {
    if (push) push(frame);
    else backlog.push(frame);
  };
  const drained = () => backlog.length === 0 && push !== undefined;
  return { client: client as unknown as Paddock, calls, deliver, drained, session, history };
}

const event = (type: string, data: unknown, extra: Record<string, unknown> = {}) =>
  ({
    type: "event",
    event: {
      id: `evt_${type}_${Math.random()}`,
      seq: 100,
      type,
      v: 1,
      agentId: AGENT,
      sessionId: "ses_01aaaaaaaaaaaaaaaaaaaaaaaa",
      threadId: null,
      turnId: "trn_1",
      actor: { type: "system", id: null, name: null },
      cause: null,
      occurredAt: FIXED_TIME,
      recordedAt: FIXED_TIME,
      data,
      ...extra,
    },
  }) as unknown as StreamFrame;

const live = (type: string, data: unknown) => {
  const frame = event(type, data) as unknown as { event: Record<string, unknown> };
  return {
    type: "live",
    event: { ...frame.event, id: undefined, seq: undefined },
  } as unknown as StreamFrame;
};

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: CWD,
} as const;

const modelSelection = { instanceId: INSTANCE, model: "claude-sonnet" } as never;

const turnInput = (
  providerThread: OrchestrationV2ProviderThread,
  ordinal = 1,
): ProviderAdapter.ProviderAdapterV2TurnInput =>
  ({
    appThread: { id: THREAD } as never,
    threadId: THREAD,
    runId: RunId.make(`run-${ordinal}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt-${ordinal}`),
    rootNodeId: NodeId.make(`root-${ordinal}`),
    providerThread,
    message: {
      messageId: MessageId.make(`message-${ordinal}`),
      text: "run ls",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy,
  }) as never;

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const makeAdapter = (fake: ReturnType<typeof makeFakePaddock>) =>
  makePaddockAdapterV2({
    instanceId: INSTANCE,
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
    client: () => fake.client,
  });

/** A provider thread bound to an existing Paddock session, as padcode-seed writes it. */
const boundThread = (sessionId: string): OrchestrationV2ProviderThread => {
  const at = DateTime.makeUnsafe(FIXED_TIME);
  return {
    id: ProviderThreadId.make("provider-thread-bound"),
    driver: PADDOCK_PROVIDER,
    providerInstanceId: INSTANCE,
    providerSessionId: null,
    appThreadId: THREAD,
    ownerNodeId: null,
    nativeThreadRef: { driver: PADDOCK_PROVIDER, nativeId: sessionId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    createdAt: at,
    updatedAt: at,
  };
};

const openRuntime = Effect.fnUntraced(function* (fake: ReturnType<typeof makeFakePaddock>) {
  const adapter = yield* makeAdapter(fake);
  const runtime = yield* adapter.openSession({
    threadId: THREAD,
    providerSessionId: ProviderSessionId.make("provider-session-1"),
    modelSelection,
    runtimePolicy,
  });
  const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
  const collector = yield* runtime.events.pipe(
    Stream.runForEach((value) => Effect.sync(() => void collected.push(value))),
    Effect.forkScoped,
  );
  const thread = yield* runtime.ensureThread({ threadId: THREAD, modelSelection, runtimePolicy });
  return { runtime, collected, collector, thread };
});

const waitFor = (predicate: () => boolean) =>
  Effect.promise(() => expect.poll(predicate, { timeout: 2_000, interval: 10 }).toBe(true));

describe("PaddockAdapterV2", () => {
  it.effect("creates the session by thread key and maps a turn", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      const create = fake.calls.find((call) => call.op === "sessions.create")?.args as {
        request: { key: string; cwd: string; harness: string };
      };
      expect(create.request).toMatchObject({
        key: THREAD,
        cwd: "/workspace/repo",
        harness: "claude-code",
      });
      expect(thread.nativeThreadRef?.nativeId).toBe(fake.session.id);

      yield* runtime.startTurn(turnInput(thread));
      const sent = fake.calls.find((call) => call.op === "sessions.send")?.args as {
        request: { message: { id: string; text: string } };
      };
      expect(sent.request.message.id).toBe(deriveMessageId("message-1", 0));
      expect(sent.request.message.text).toBe("run ls");

      fake.deliver(event("session.turn.started", { origin: "user", triggers: [] }));
      fake.deliver(event("message.accepted", { messageId: sent.request.message.id }));
      fake.deliver(
        live("message.partial", { messageId: "msg_a", kind: "assistant.text", text: "Look" }),
      );
      fake.deliver(
        event("message.created", {
          message: {
            id: "msg_call",
            kind: "assistant.tool_call",
            content: { tool: "shell", rawName: "Bash", input: { command: "ls" } },
            replyTo: null,
          },
        }),
      );
      fake.deliver(live("message.progress", { callId: "msg_call", text: "a\n" }));
      fake.deliver(live("message.progress", { callId: "msg_call", text: "a\nb\n" }));
      fake.deliver(
        event("message.created", {
          message: {
            id: "msg_res",
            kind: "assistant.tool_result",
            content: { tool: "shell", output: "a\nb\n", isError: false },
            replyTo: "msg_call",
          },
        }),
      );
      fake.deliver(
        event("message.created", {
          message: {
            id: "msg_text",
            kind: "assistant.text",
            content: { text: "Looked." },
            replyTo: null,
          },
        }),
      );
      fake.deliver(
        event("message.created", {
          message: {
            id: "msg_plan",
            kind: "assistant.plan",
            content: {
              items: [
                { text: "one", status: "completed" },
                { text: "two", status: "in_progress" },
              ],
            },
            replyTo: null,
          },
        }),
      );
      fake.deliver(
        event("session.turn.ended", {
          outcome: "completed",
          reason: null,
          error: null,
          summary: {
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 0 },
          },
        }),
      );
      yield* waitFor(() => collected.some((value) => value.type === "turn.terminal"));

      const terminal = collected.find((value) => value.type === "turn.terminal");
      expect(terminal).toMatchObject({ status: "completed", runOrdinal: 1 });
      const deltas = collected.filter((value) => value.type === "command_output.delta");
      expect(deltas.map((value) => (value as { chunk: string }).chunk)).toEqual(["a\n", "b\n"]);
      const command = collected
        .filter((value) => value.type === "turn_item.updated")
        .map(
          (value) =>
            (value as { turnItem: { type: string; status: string; output?: string } }).turnItem,
        )
        .filter((item) => item.type === "command_execution");
      expect(command.at(-1)).toMatchObject({ status: "completed", output: "a\nb\n" });
      const messages = collected
        .filter((value) => value.type === "message.updated")
        .map(
          (value) =>
            (value as { message: { id: string; text: string; streaming: boolean } }).message,
        );
      expect(messages[0]).toMatchObject({ text: "Look", streaming: true });
      // The stored message replaces the streamed one in the same row.
      expect(messages.at(-1)).toMatchObject({
        id: messages[0]!.id,
        text: "Looked.",
        streaming: false,
      });
      const plan = collected.find((value) => value.type === "plan.updated") as unknown as {
        plan: { steps: Array<{ status: string }> };
      };
      expect(plan.plan.steps.map((step) => step.status)).toEqual(["completed", "running"]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends a retried turn with the same message id", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, thread, collector, collected } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(event("session.turn.started", { origin: "user", triggers: [] }));
      fake.deliver(
        event("session.turn.ended", {
          outcome: "stopped",
          reason: null,
          error: null,
          summary: null,
        }),
      );
      yield* waitFor(() => collected.some((value) => value.type === "turn.terminal"));
      yield* runtime.startTurn(turnInput(thread));
      const ids = fake.calls
        .filter((call) => call.op === "sessions.send")
        .map((call) => (call.args as { request: { message: { id: string } } }).request.message.id);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(1);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("asks and answers a question", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, thread, collector } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(event("session.turn.started", { origin: "user", triggers: [] }));
      fake.deliver(
        event(
          "session.question.asked",
          {
            questions: [
              {
                id: "q1",
                header: "Color",
                prompt: "Pick a color",
                options: [
                  { id: "red", label: "Red", description: null },
                  { id: "blue", label: "Blue", description: "Calm" },
                ],
                multiSelect: false,
                freeText: true,
                default: null,
              },
            ],
          },
          { id: "evt_question" },
        ),
      );
      yield* waitFor(() => collected.some((value) => value.type === "runtime_request.updated"));
      const request = collected.find(
        (value) => value.type === "runtime_request.updated",
      ) as unknown as {
        runtimeRequest: { id: never; kind: string; status: string };
      };
      expect(request.runtimeRequest).toMatchObject({ kind: "user_input", status: "pending" });
      const item = collected
        .filter((value) => value.type === "turn_item.updated")
        .map(
          (value) =>
            (
              value as {
                turnItem: {
                  type: string;
                  questions?: Array<{ options: Array<{ value?: string }> }>;
                };
              }
            ).turnItem,
        )
        .find((turnItem) => turnItem.type === "user_input_request");
      expect(item?.questions?.[0]?.options.map((option) => option.value)).toEqual(["red", "blue"]);

      yield* runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        answers: { q1: "blue" },
      });
      const answer = fake.calls.find((call) => call.op === "sessions.answer")?.args;
      expect(answer).toMatchObject({
        questionId: "evt_question",
        request: { answers: { q1: { optionIds: ["blue"], text: null } } },
      });
      fake.deliver(
        event("session.question.answered", { questionId: "evt_question", by: "user", answers: {} }),
      );
      yield* waitFor(() =>
        collected.some(
          (value) =>
            value.type === "runtime_request.updated" &&
            (value as { runtimeRequest: { status: string } }).runtimeRequest.status === "resolved",
        ),
      );
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("dismisses a question", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, thread, collector } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(event("session.turn.started", { origin: "user", triggers: [] }));
      fake.deliver(
        event(
          "session.question.asked",
          {
            questions: [
              {
                id: "q1",
                header: "Color",
                prompt: "Pick a color",
                options: [{ id: "red", label: "Red", description: null }],
                multiSelect: false,
                freeText: true,
                default: null,
              },
            ],
          },
          { id: "evt_question" },
        ),
      );
      yield* waitFor(() => collected.some((value) => value.type === "runtime_request.updated"));
      const request = collected.find(
        (value) => value.type === "runtime_request.updated",
      ) as unknown as {
        runtimeRequest: {
          id: never;
          responseCapability: { type: string; supportsDismiss?: boolean };
        };
      };
      // T3 offers dismiss only on a live question whose provider can close it.
      expect(request.runtimeRequest.responseCapability).toMatchObject({
        type: "live",
        supportsDismiss: true,
      });

      yield* runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        decision: "cancel",
      });
      const answer = fake.calls.find((call) => call.op === "sessions.answer")?.args;
      expect(answer).toEqual({
        sessionId: expect.any(String),
        questionId: "evt_question",
        request: { dismiss: true },
      });
      fake.deliver(
        event("session.question.answered", {
          questionId: "evt_question",
          by: "dismissed",
          answers: {},
        }),
      );
      yield* waitFor(() =>
        collected.some(
          (value) =>
            value.type === "runtime_request.updated" &&
            (value as { runtimeRequest: { status: string } }).runtimeRequest.status === "cancelled",
        ),
      );
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("continues the Paddock session a thread is bound to", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const adapter = yield* makeAdapter(fake);
      const bound = boundThread(fake.session.id);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const thread = yield* runtime.resumeThread({
        providerThread: bound,
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
        importedNativeSession: true,
      });
      expect(thread.id).toBe(bound.id);
      expect(thread.nativeThreadRef?.nativeId).toBe(fake.session.id);
      expect(fake.calls.some((call) => call.op === "sessions.create")).toBe(false);
      expect(fake.calls).toContainEqual({ op: "sessions.get", args: { id: fake.session.id } });

      fake.history.push(
        {
          type: "message.queued",
          turnId: null,
          occurredAt: FIXED_TIME,
          data: { message: { id: "msg_u", kind: "user.text", content: { text: "codeword?" } } },
        },
        {
          type: "message.created",
          turnId: "trn_0",
          occurredAt: FIXED_TIME,
          data: {
            message: { id: "msg_res", kind: "assistant.result", content: { text: "ORCHID" } },
          },
        },
      );
      const snapshot = yield* runtime.readThreadSnapshot({ providerThread: thread });
      expect(snapshot.messages.map((message) => [message.role, message.text])).toEqual([
        ["user", "codeword?"],
        ["assistant", "ORCHID"],
      ]);

      yield* runtime.startTurn(turnInput(thread));
      const sent = fake.calls.find((call) => call.op === "sessions.send")?.args as {
        agentId: string;
        request: { session: { id: string } };
      };
      expect(sent).toMatchObject({ agentId: AGENT, request: { session: { id: fake.session.id } } });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses a bound session of another agent", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      (fake.session as { agentId: string }).agentId = deriveAgentId("other");
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const result = yield* runtime
        .resumeThread({ providerThread: boundThread(fake.session.id), threadId: THREAD })
        .pipe(Effect.flip);
      expect(String((result as { cause?: unknown }).cause)).toContain("belongs to agent");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a turn the harness started by itself as a continuation run", () => {
    const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
    const continuations = Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: (request) => Effect.sync(() => void offers.push(request)),
      take: Effect.never,
    });
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      fake.session.live = {
        threads: [],
        tasks: [
          {
            id: "task_1",
            threadId: "main",
            kind: "shell",
            command: "sleep 30",
            description: "Wait for the build",
            state: "completed",
            exitCode: 0,
            startedAt: FIXED_TIME,
            endedAt: FIXED_TIME,
          },
        ],
      };
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      const wake = { turnId: "trn_wake", threadId: "main" };
      const started = event(
        "session.turn.started",
        { origin: "harness", triggers: [{ kind: "task", id: "task_1", outcome: "completed" }] },
        { ...wake, seq: 120 },
      );
      const reply = event(
        "message.created",
        {
          message: {
            id: "msg_wake",
            kind: "assistant.text",
            content: { text: "The build finished." },
            replyTo: null,
          },
        },
        { ...wake, seq: 121 },
      );
      const ended = event(
        "session.turn.ended",
        { outcome: "completed", reason: null, error: null, summary: null },
        { ...wake, seq: 122 },
      );
      fake.deliver(started);
      fake.deliver(reply);
      fake.deliver(ended);
      yield* waitFor(() => offers.length === 1 && fake.drained());
      expect(offers[0]).toMatchObject({
        threadId: THREAD,
        providerThreadId: thread.id,
        driver: PADDOCK_PROVIDER,
        detail: null,
        notification: {
          outcome: "completed",
          summary: 'Command "Wait for the build" finished (exit 0)',
        },
      });
      expect(yield* runtime.hasPendingBackgroundWork!).toBe(true);
      expect(collected.some((value) => value.type === "message.updated")).toBe(false);

      yield* runtime.startTurn({
        ...turnInput(thread, 2),
        message: {
          messageId: offers[0]!.messageId!,
          text: "Background task completed.",
          attachments: [],
          createdBy: "agent",
          creationSource: "provider",
        },
      } as never);
      yield* waitFor(() =>
        fake.calls.some(
          (call) => call.op === "agents.stream" && (call.args as { after: number }).after === 119,
        ),
      );
      fake.deliver(started);
      fake.deliver(reply);
      fake.deliver(ended);
      yield* waitFor(() => collected.some((value) => value.type === "turn.terminal"));

      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "completed",
        runOrdinal: 2,
      });
      const message = collected.find((value) => value.type === "message.updated") as unknown as {
        message: { text: string; runId: string };
      };
      expect(message.message).toMatchObject({ text: "The build finished.", runId: "run-2" });
      expect(fake.calls.some((call) => call.op === "sessions.send")).toBe(false);
      expect(offers).toHaveLength(1);
      expect(yield* runtime.hasPendingBackgroundWork!).toBe(false);
      (fake.session.live as { tasks: Array<{ state: string }> }).tasks[0]!.state = "running";
      expect(yield* runtime.hasPendingBackgroundWork!).toBe(true);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, continuations)));
  });

  it.effect("lets go of a wake whose continuation is a replay of an earlier one", () => {
    const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
    const continuations = Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: (request) => Effect.sync(() => void offers.push(request)),
      take: Effect.never,
    });
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collector } = yield* openRuntime(fake);
      fake.deliver(
        event(
          "session.turn.started",
          { origin: "harness", triggers: [] },
          { turnId: "trn_wake", threadId: "main", seq: 120 },
        ),
      );
      yield* waitFor(() => offers.length === 1);
      const dispatchIfCurrent = offers[0]!.dispatchIfCurrent!;
      expect(yield* dispatchIfCurrent(Effect.succeed({ sequence: 1 }))).toEqual(
        Option.some({ sequence: 1 }),
      );
      expect(yield* runtime.hasPendingBackgroundWork!).toBe(true);
      yield* dispatchIfCurrent(Effect.succeed({ sequence: 1, replayed: true }));
      expect(yield* runtime.hasPendingBackgroundWork!).toBe(false);
      expect(yield* dispatchIfCurrent(Effect.succeed({ sequence: 1 }))).toEqual(Option.none());
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, continuations)));
  });

  it.effect("ends a continuation run with no harness turn to show", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn({
        ...turnInput(thread, 2),
        message: {
          messageId: MessageId.make("message-wake"),
          text: "Background task completed.",
          attachments: [],
          createdBy: "agent",
          creationSource: "provider",
        },
      } as never);
      yield* waitFor(() => collected.some((value) => value.type === "turn.terminal"));
      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "completed",
      });
      expect(fake.calls.some((call) => call.op === "sessions.send")).toBe(false);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
