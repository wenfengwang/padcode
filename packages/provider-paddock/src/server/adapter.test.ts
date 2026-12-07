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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { deriveMessageId, toSandboxVirtualPath } from "../sandbox.ts";
import { makePaddockAdapterV2, PADDOCK_PROVIDER } from "./adapter.ts";

const FIXED_TIME = "2026-01-01T00:00:00.000Z";
const AGENT = "agt_01kdvdna00ez2s2shpna0s9f01";
const CWD = toSandboxVirtualPath(AGENT, "/workspace/repo");
const INSTANCE = ProviderInstanceId.make("paddock-claude");
const THREAD = ThreadId.make("thread-1");

/** A Paddock client double: records calls, and the test pushes stream frames. */
function makeFakePaddock(options: { readonly queuedBeforeReceipt?: boolean } = {}) {
  const calls: Array<{ op: string; args: unknown }> = [];
  const queued = new Map<string, number>();
  const bodies = new Map<string, string>();
  let seq = 10;
  let push:
    | {
        readonly owner: object;
        readonly resolve: (frame: StreamFrame) => void;
        readonly reject: (error: Error) => void;
      }
    | undefined;
  let broken: Error | undefined;
  const backlog: Array<StreamFrame> = [];
  const stored: Array<StreamFrame> = [];
  const latestLive = new Map<string, StreamFrame>();
  const history: Array<unknown> = [];
  const idle: Array<() => void> = [];
  const takenKeys = new Set<string>();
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
    config: { model: "claude-sonnet-5-5" } as Record<string, unknown>,
    live: null as unknown,
  };
  const agent = { id: AGENT, sandbox: "awake" as "sleeping" | "awake" | "lost" };
  const schedules: Array<{ router: string | null; session: Record<string, unknown> | null }> = [];
  const client = {
    inbox: {
      schedules: (agentId: string) => {
        calls.push({ op: "inbox.schedules", args: { agentId } });
        return Promise.resolve({ data: schedules, nextCursor: null });
      },
    },
    sessions: {
      create: async (agentId: string, request: unknown) => {
        calls.push({ op: "sessions.create", args: { agentId, request } });
        const { key, harness, config } = request as {
          key: string;
          harness: string;
          config: object;
        };
        if (takenKeys.has(key))
          throw Object.assign(new Error("session key exists"), {
            code: "session_key_exists",
            details: { sessionId: session.id },
          });
        session.harness = harness;
        Object.assign(session.config, config);
        return session;
      },
      get: async (id: string) => {
        calls.push({ op: "sessions.get", args: { id } });
        return session;
      },
      send: async (
        agentId: string,
        request: { message: { id: string; text: string; metadata?: unknown } },
      ) => {
        calls.push({ op: "sessions.send", args: { agentId, request } });
        const id = request.message.id;
        const body = JSON.stringify([request.message.text, request.message.metadata]);
        if (bodies.has(id) && bodies.get(id) !== body)
          throw Object.assign(new Error("message id exists"), { code: "message_id_exists" });
        bodies.set(id, body);
        if (!queued.has(id) && options.queuedBeforeReceipt) {
          deliver(
            event(
              "message.queued",
              { message: { id, metadata: request.message.metadata } },
              { turnId: null },
            ),
          );
          queued.set(id, seq);
          await settled();
        }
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
      stopThread: async (sessionId: string, threadId: string) => {
        calls.push({ op: "sessions.stopThread", args: { sessionId, threadId } });
        return { messageId: "msg_stop", sessionId, sessionCreated: false, seq: ++seq };
      },
      stopTask: async (sessionId: string, taskId: string) => {
        calls.push({ op: "sessions.stopTask", args: { sessionId, taskId } });
        return { messageId: "msg_stop", sessionId, sessionCreated: false, seq: ++seq };
      },
      answer: async (sessionId: string, questionId: string, request: unknown) => {
        calls.push({ op: "sessions.answer", args: { sessionId, questionId, request } });
        return {};
      },
      updateConfig: async (sessionId: string, request: unknown) => {
        calls.push({ op: "sessions.updateConfig", args: { sessionId, request } });
        Object.assign(session.config, (request as { changes: object }).changes);
        return session;
      },
    },
    agents: {
      get: async (agentId: string) => {
        calls.push({ op: "agents.get", args: { agentId } });
        return agent;
      },
      events: async (
        _agentId: string,
        options: { types?: ReadonlyArray<string>; before?: number | "head"; limit?: number },
      ) => {
        if (options.types?.includes("message.created")) return { data: history, nextCursor: null };
        if (!options.types) return { data: [{ seq }], nextCursor: null };
        const matches = stored
          .flatMap((frame) => (frame.type === "event" ? [frame.event] : []))
          .filter(
            (logged) =>
              options.types!.includes(logged.type) &&
              (options.before === undefined ||
                options.before === "head" ||
                (logged.seq ?? 0) < options.before),
          );
        const data = matches.slice(-(options.limit ?? 200));
        return {
          data,
          nextCursor: data.length < matches.length ? String(data[0]!.seq) : null,
        };
      },
      stream: (agentId: string, { after }: { after?: number }) => {
        calls.push({ op: "agents.stream", args: { agentId, after } });
        push = undefined;
        backlog.splice(
          0,
          backlog.length,
          ...latestLive.values(),
          ...stored.filter(
            (frame) => frame.type === "event" && (frame.event.seq ?? 0) > (after ?? 0),
          ),
        );
        const owner = {};
        const iterator: AsyncIterableIterator<StreamFrame> & { close: () => void } = {
          [Symbol.asyncIterator]() {
            return this;
          },
          next: () =>
            new Promise<IteratorResult<StreamFrame>>((resolve, reject) => {
              const frame = backlog.shift();
              if (frame) return resolve({ value: frame, done: false });
              if (broken) {
                reject(broken);
                broken = undefined;
                return;
              }
              push = {
                owner,
                resolve: (next) => {
                  push = undefined;
                  resolve({ value: next, done: false });
                },
                reject: (error) => {
                  push = undefined;
                  reject(error);
                },
              };
              idle.splice(0).forEach((wake) => wake());
            }),
          close: () => {
            if (push?.owner === owner) push = undefined;
          },
        };
        return iterator;
      },
    },
    files: { write: async () => ({}) },
  };
  const send = (frame: StreamFrame) => {
    if (push) push.resolve(frame);
    else backlog.push(frame);
  };
  const deliverOne = (frame: StreamFrame) => {
    if (frame.type === "live") {
      const data = frame.event.data as { messageId?: string; callId?: string };
      const key = data.messageId ?? data.callId ?? String(latestLive.size);
      latestLive.delete(key);
      latestLive.set(key, frame);
      return send(frame);
    }
    if (frame.type !== "event") return send(frame);
    const at = frame.event.seq ?? ++seq;
    seq = Math.max(seq, at);
    const numbered = { ...frame, event: { ...frame.event, seq: at } } as StreamFrame;
    stored.push(numbered);
    send(numbered);
  };
  const deliver = (...frames: ReadonlyArray<StreamFrame>) => frames.forEach(deliverOne);
  const drained = () => backlog.length === 0 && push !== undefined;
  const settled = () =>
    drained() ? Promise.resolve() : new Promise<void>((resolve) => idle.push(resolve));
  const reconnect = () => {
    for (const frame of latestLive.values()) send(frame);
  };
  const fail = (error: Error) => {
    if (push) push.reject(error);
    else broken = error;
  };
  return {
    client: client as unknown as Paddock,
    calls,
    deliver,
    drained,
    settled,
    reconnect,
    fail,
    session,
    agent,
    schedules,
    history,
    takenKeys,
  };
}

const event = (type: string, data: unknown, extra: Record<string, unknown> = {}) =>
  ({
    type: "event",
    event: {
      id: `evt_${type}_${Math.random()}`,
      type,
      v: 1,
      agentId: AGENT,
      sessionId: "ses_01aaaaaaaaaaaaaaaaaaaaaaaa",
      threadId: "main",
      turnId: "trn_1",
      actor: { type: "system", id: null, name: null },
      cause: null,
      occurredAt: FIXED_TIME,
      recordedAt: FIXED_TIME,
      data,
      ...extra,
    },
  }) as unknown as StreamFrame;

const live = (type: string, data: unknown, extra: Record<string, unknown> = {}) => {
  const frame = event(type, data, extra) as unknown as { event: Record<string, unknown> };
  return {
    type: "live",
    event: { ...frame.event, id: undefined, seq: undefined },
  } as unknown as StreamFrame;
};

const capturedOffers = () => {
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const layer = Layer.merge(
    testLayer,
    Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: (request) => Effect.sync(() => void offers.push(request)),
      take: Effect.never,
    }),
  );
  return { offers, layer };
};

const harnessTurn = (turnId: string, origin = "harness") =>
  event("session.turn.started", { origin, triggers: [] }, { turnId });

const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: CWD,
} as const;

const modelSelection = { instanceId: INSTANCE, model: "claude-sonnet-5-5" } as never;

const turnInput = (
  providerThread: OrchestrationV2ProviderThread,
  ordinal = 1,
): ProviderAdapter.ProviderAdapterV2TurnInput =>
  ({
    appThread: {
      id: THREAD,
      title: "Fix the build",
      modelSelection,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD },
    } as never,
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

const makeAdapter = (fake: ReturnType<typeof makeFakePaddock>, harness = "claude-code") =>
  makePaddockAdapterV2({
    instanceId: INSTANCE,
    settings: { enabled: true, harness },
    modelCatalog: Effect.succeed([
      {
        slug: "claude-sonnet-5-5",
        name: "claude-sonnet-5-5",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ]),
    client: () => fake.client,
  });

/** A provider thread bound to an existing Paddock session. */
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
  yield* Effect.promise(fake.settled);
  return { runtime, collected, collector, thread };
});

const waitFor = (predicate: () => boolean) =>
  Effect.promise(() => expect.poll(predicate, { timeout: 2_000, interval: 10 }).toBe(true));

const settleForks = Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));

const created = (
  id: string,
  kind: string,
  content: unknown,
  replyTo: string | null = null,
  extra: Record<string, unknown> = {},
) => event("message.created", { message: { id, kind, content, replyTo } }, extra);

const toolCall = (id: string, command: string, extra: Record<string, unknown> = {}) =>
  created(
    id,
    "assistant.tool_call",
    { tool: "shell", rawName: "Bash", input: { command } },
    null,
    extra,
  );

const toolResult = (
  id: string,
  callId: string,
  output: string,
  extra: Record<string, unknown> = {},
) => created(id, "assistant.tool_result", { tool: "shell", output, isError: false }, callId, extra);

const textPartial = (messageId: string, text: string, extra: Record<string, unknown> = {}) =>
  live("message.partial", { messageId, kind: "assistant.text", text }, extra);

const turnEnd = (extra: Record<string, unknown> = {}) =>
  event(
    "session.turn.ended",
    { outcome: "completed", reason: null, error: null, summary: null },
    extra,
  );

const turnEnded = turnEnd();

const userTurn = (ordinal: number, extra: Record<string, unknown> = {}) => [
  event("session.turn.started", { origin: "user", triggers: [] }, extra),
  event("message.accepted", { messageId: deriveMessageId(`message-${ordinal}`, 0) }, extra),
];

const terminals = (collected: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
  collected.filter((value) => value.type === "turn.terminal").length;

const steer = (
  { runtime, thread, collected }: Effect.Success<ReturnType<typeof openRuntime>>,
  ordinal: number,
) => {
  const providerTurn = collected.findLast(
    (
      value,
    ): value is Extract<
      ProviderAdapter.ProviderAdapterV2Event,
      { type: "provider_turn.updated" }
    > => value.type === "provider_turn.updated",
  );
  return runtime.steerTurn({
    threadId: THREAD,
    runId: RunId.make(`run-${ordinal}`),
    providerThread: thread,
    providerTurnId: providerTurn!.providerTurn.id,
    message: {
      messageId: MessageId.make("message-steer"),
      text: "also check b",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    } as never,
  });
};

const previousTurn = Effect.fnUntraced(function* (
  fake: ReturnType<typeof makeFakePaddock>,
  opened: Effect.Success<ReturnType<typeof openRuntime>>,
) {
  yield* opened.runtime.startTurn(turnInput(opened.thread));
  fake.deliver(...userTurn(1));
  fake.deliver(textPartial("msg_prev", "Earlier"));
  fake.deliver(created("msg_prev", "assistant.result", { text: "Earlier reply." }));
  fake.deliver(turnEnded);
  yield* waitFor(() => terminals(opened.collected) === 1);
  return opened.collected.length;
});

const timeline = (collected: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) => {
  const order: Array<string> = [];
  const labels = new Map<string, string>();
  for (const value of collected) {
    if (value.type === "turn_item.updated") {
      const item = value.turnItem;
      if (!order.includes(item.id)) order.push(item.id);
      if (item.type === "command_execution") labels.set(item.id, `$ ${item.input}`);
      else if (item.type === "assistant_message") labels.set(item.id, `text: ${item.text}`);
      else labels.set(item.id, item.type);
    } else if (value.type === "steer.updated") {
      const id = `steer:${value.messageId}`;
      labels.set(id, "steer");
      if (!order.includes(id)) order.push(id);
      else if (value.status === "completed" && value.atPromptStart) {
        order.splice(order.indexOf(id), 1);
        order.push(id);
      }
    }
  }
  return order.map((id) => labels.get(id));
};

const threadStarted = (threadId: string, data: Record<string, unknown>) =>
  event(
    "session.thread.started",
    {
      harnessSessionId: null,
      parentThreadId: "main",
      spawnedBy: null,
      agentType: null,
      description: null,
      prompt: null,
      background: true,
      ...data,
    },
    { threadId, turnId: null },
  );

const childTurn = (threadId: string, turnId: string) => ({
  started: event("session.turn.started", { origin: "user", triggers: [] }, { threadId, turnId }),
  ended: (outcome = "completed") =>
    event(
      "session.turn.ended",
      { outcome, reason: null, error: null, summary: null },
      { threadId, turnId },
    ),
});

const replayed = (frame: StreamFrame) =>
  ({
    ...frame,
    event: { ...(frame as unknown as { event: object }).event, seq: 1 },
  }) as unknown as StreamFrame;

type AdapterEvent = ProviderAdapter.ProviderAdapterV2Event;

const ofType = <T extends AdapterEvent["type"]>(
  collected: ReadonlyArray<AdapterEvent>,
  type: T,
): Array<Extract<AdapterEvent, { type: T }>> =>
  collected.filter((value): value is Extract<AdapterEvent, { type: T }> => value.type === type);

const subagents = (collected: ReadonlyArray<AdapterEvent>) =>
  ofType(collected, "subagent.updated").map((value) => value.subagent);

const roster = (collected: ReadonlyArray<AdapterEvent>) =>
  ofType(collected, "provider_thread.updated").at(-1)?.providerThread.pendingBackgroundTasks;

describe("PaddockAdapterV2", () => {
  it.effect("creates the session by thread key and maps a turn", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      const create = fake.calls.find((call) => call.op === "sessions.create")?.args as {
        request: { key: string; cwd: string; harness: string };
      };
      expect(create.request).toMatchObject({
        key: `${THREAD}:claude-code`,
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
        live("message.partial", { messageId: "msg_text", kind: "assistant.text", text: "Look" }),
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
          threadId: null,
          turnId: null,
          occurredAt: FIXED_TIME,
          data: { message: { id: "msg_u", kind: "user.text", content: { text: "codeword?" } } },
        },
        {
          type: "message.created",
          threadId: "main",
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

  it.effect("places a steer where the turn read it", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const opened = yield* openRuntime(fake);
      const { runtime, collected, collector, thread } = opened;
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(...userTurn(1));
      fake.deliver(toolCall("msg_c1", "ls"));
      fake.deliver(toolResult("msg_r1", "msg_c1", "a\n"));
      yield* waitFor(() => timeline(collected).length === 1);
      yield* steer(opened, 1);
      fake.deliver(toolCall("msg_c2", "pwd"));
      fake.deliver(toolResult("msg_r2", "msg_c2", "/w\n"));
      fake.deliver(event("message.accepted", { messageId: deriveMessageId("message-steer", 0) }));
      fake.deliver(toolCall("msg_c3", "ls b"));
      fake.deliver(toolResult("msg_r3", "msg_c3", "b\n"));
      fake.deliver(created("msg_t", "assistant.text", { text: "Done." }));
      fake.deliver(turnEnded);
      yield* waitFor(() => collected.some((value) => value.type === "turn.terminal"));

      const steers = collected.filter((value) => value.type === "steer.updated");
      expect(steers.at(-1)).toMatchObject({ status: "completed", atPromptStart: true });
      expect(timeline(collected)).toEqual(["$ ls", "$ pwd", "steer", "$ ls b", "text: Done."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("marks each answer of a steered turn as a final answer", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const opened = yield* openRuntime(fake);
      const { runtime, collected, collector, thread } = opened;
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(...userTurn(1));
      fake.deliver(created("msg_n", "assistant.text", { text: "Looking." }));
      fake.deliver(toolCall("msg_c1", "ls"));
      fake.deliver(toolResult("msg_r1", "msg_c1", "a\n"));
      yield* waitFor(() => timeline(collected).length === 2);
      yield* steer(opened, 1);
      fake.deliver(textPartial("msg_a", "Fir"));
      fake.deliver(created("msg_a", "assistant.result", { text: "First answer." }));
      fake.deliver(event("message.accepted", { messageId: deriveMessageId("message-steer", 0) }));
      fake.deliver(toolCall("msg_c2", "ls b"));
      fake.deliver(toolResult("msg_r2", "msg_c2", "b\n"));
      fake.deliver(created("msg_b", "assistant.result", { text: "Second answer." }));
      fake.deliver(turnEnded);
      yield* waitFor(() => terminals(collected) === 1);

      const replies = new Map<string, string>();
      for (const { turnItem } of ofType(collected, "turn_item.updated"))
        if (turnItem.type === "assistant_message")
          replies.set(turnItem.id, `${turnItem.text} ${turnItem.phase ?? "-"}`);
      expect([...replies.values()]).toEqual([
        "Looking. -",
        "First answer. final_answer",
        "Second answer. final_answer",
      ]);
      expect(timeline(collected)).toEqual([
        "text: Looking.",
        "$ ls",
        "text: First answer.",
        "steer",
        "$ ls b",
        "text: Second answer.",
      ]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ignores the session's other threads", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      const subagent = { threadId: "agent_bg", turnId: "trn_sub" };
      const subagentCall = (id: string) =>
        event(
          "message.created",
          {
            message: {
              id,
              kind: "assistant.tool_call",
              content: { tool: "shell", rawName: "Bash", input: { command: id } },
              replyTo: null,
            },
          },
          subagent,
        );
      fake.deliver(event("session.turn.started", { triggers: [] }, subagent));
      fake.deliver(subagentCall("msg_sub_call1"));
      fake.deliver(...userTurn(1));
      fake.deliver(subagentCall("msg_sub_call2"));
      fake.deliver(textPartial("msg_sub_p", "Subagent says", subagent));
      fake.deliver(toolCall("msg_c1", "rm -rf x"));
      fake.deliver(toolResult("msg_r1", "msg_c1", "ok\n"));
      fake.deliver(textPartial("msg_p", "Main"));
      fake.deliver(created("msg_p", "assistant.text", { text: "Main reply." }));
      fake.deliver(turnEnded);
      yield* waitFor(() => collected.some((value) => value.type === "turn.terminal"));

      expect(timeline(collected)).toEqual(["$ rm -rf x", "text: Main reply."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the reply last when a steer follows a resubscribe", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock({ queuedBeforeReceipt: true });
      const opened = yield* openRuntime(fake);
      const { runtime, collected, collector, thread } = opened;
      const from = yield* previousTurn(fake, opened);
      const turn = { turnId: "trn_2" };
      yield* runtime.startTurn(turnInput(thread, 2));
      fake.deliver(...userTurn(2, turn));
      fake.deliver(created("msg_r1", "assistant.reason", { text: "Look first." }, null, turn));
      fake.deliver(toolCall("msg_c1", "ls", turn));
      fake.deliver(toolResult("msg_x1", "msg_c1", "a\n", turn));
      fake.deliver(toolCall("msg_c2", "cat a", turn));
      fake.deliver(toolResult("msg_x2", "msg_c2", "x\n", turn));
      yield* waitFor(() => timeline(collected.slice(from)).includes("$ cat a"));
      yield* steer(opened, 2);
      fake.deliver(toolCall("msg_c3", "pwd", turn));
      fake.deliver(toolResult("msg_x3", "msg_c3", "/w\n", turn));
      fake.deliver(
        event("message.accepted", { messageId: deriveMessageId("message-steer", 0) }, turn),
      );
      fake.deliver(toolCall("msg_c4", "ls b", turn));
      fake.deliver(toolResult("msg_x4", "msg_c4", "b\n", turn));
      fake.deliver(textPartial("msg_p", "Fin", turn));
      fake.deliver(created("msg_p", "assistant.result", { text: "Final." }, null, turn));
      fake.deliver(turnEnd(turn));
      yield* waitFor(() => terminals(collected) === 2);

      expect(timeline(collected.slice(from))).toEqual([
        "reasoning",
        "$ ls",
        "$ cat a",
        "$ pwd",
        "steer",
        "$ ls b",
        "text: Final.",
      ]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the reply last while a subagent runs", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock({ queuedBeforeReceipt: true });
      const opened = yield* openRuntime(fake);
      const { runtime, collected, collector, thread } = opened;
      const from = yield* previousTurn(fake, opened);
      const turn = { turnId: "trn_2" };
      const subagent = { threadId: "a672829f710540374", turnId: "trn_sub" };
      yield* runtime.startTurn(turnInput(thread, 2));
      fake.deliver(event("session.turn.started", { triggers: [] }, subagent));
      fake.deliver(created("msg_s1", "assistant.reason", { text: "Sub" }, null, subagent));
      fake.deliver(...userTurn(2, turn));
      fake.deliver(toolCall("msg_c1", "rm -rf x", turn));
      fake.deliver(toolCall("msg_s2", "grep -r y", subagent));
      fake.deliver(toolResult("msg_x1", "msg_c1", "rm: x: No such file or directory\n", turn));
      fake.deliver(textPartial("msg_s3", "Subagent says", subagent));
      fake.deliver(toolCall("msg_c2", "echo hi", turn));
      fake.deliver(toolResult("msg_x2", "msg_c2", "hi\n", turn));
      fake.deliver(toolResult("msg_s4", "msg_s2", "y\n", subagent));
      fake.deliver(textPartial("msg_p", "Do", turn));
      fake.deliver(created("msg_p", "assistant.result", { text: "Done." }, null, turn));
      fake.deliver(turnEnd(turn));
      yield* waitFor(() => terminals(collected) === 2);

      expect(timeline(collected.slice(from))).toEqual(["$ rm -rf x", "$ echo hi", "text: Done."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps two text streams of a turn apart", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(...userTurn(1));
      fake.deliver(textPartial("msg_a", "Fir"));
      fake.deliver(created("msg_a", "assistant.text", { text: "First." }));
      fake.deliver(toolCall("msg_c1", "ls"));
      fake.deliver(toolResult("msg_r1", "msg_c1", "a\n"));
      fake.reconnect();
      fake.deliver(textPartial("msg_b", "Sec"));
      fake.deliver(created("msg_b", "assistant.result", { text: "Second." }));
      fake.deliver(turnEnded);
      yield* waitFor(() => terminals(collected) === 1);

      expect(timeline(collected)).toEqual(["text: First.", "$ ls", "text: Second."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a wake turn's tools above its reply", () => {
    const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
    const continuations = Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: (request) => Effect.sync(() => void offers.push(request)),
      take: Effect.never,
    });
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      const wake = { turnId: "trn_wake" };
      fake.deliver(
        event("session.turn.started", { origin: "harness", triggers: [] }, wake),
        toolCall("msg_c1", "ls", wake),
        toolResult("msg_r1", "msg_c1", "a\n", wake),
        textPartial("msg_p", "The build", wake),
      );
      yield* waitFor(() => offers.length === 1 && fake.drained());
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
      yield* waitFor(() => timeline(collected).includes("$ ls"));
      fake.deliver(
        created("msg_p", "assistant.result", { text: "The build finished." }, null, wake),
        turnEnd(wake),
      );
      yield* waitFor(() => terminals(collected) === 1);

      expect(timeline(collected)).toEqual(["$ ls", "text: The build finished."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, continuations)));
  });

  it.effect("continues a reply cut off by a retry in its row", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        toolCall("msg_c1", "ls"),
        toolResult("msg_r1", "msg_c1", "a\n"),
        textPartial("msg_cut", "Hel"),
        event("session.error.raised", {
          type: "overloaded",
          message: "Overloaded",
          retrying: true,
        }),
        textPartial("msg_retry", "Hello"),
        created("msg_retry", "assistant.result", { text: "Hello there." }),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);

      expect(timeline(collected)).toEqual(["$ ls", "text: Hello there.", "system_notice"]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses a bound session of another agent", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      (fake.session as { agentId: string }).agentId = "agt_01kdvdna00ez2s2shpna0s9f02";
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

  it.effect("fails a resume whose Paddock read never answers", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      fake.client.sessions.get = () => new Promise(() => {});
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const resuming = yield* runtime
        .resumeThread({ providerThread: boundThread(fake.session.id), threadId: THREAD })
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(30));
      const error = yield* Fiber.join(resuming);
      expect(String((error as { cause?: unknown }).cause)).toContain(
        "read the Paddock session: no answer within 30s",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("registers again after a resume that failed partway", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const events = fake.client.agents.events;
      fake.client.agents.events = () => new Promise(() => {});
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const resume = runtime.resumeThread({
        providerThread: boundThread(fake.session.id),
        threadId: THREAD,
      });
      const failing = yield* resume.pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(30));
      yield* Fiber.join(failing);
      fake.client.agents.events = events;
      yield* resume;
      yield* settleForks;
      expect(fake.calls.filter((call) => call.op === "agents.stream")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses a bound session of another harness", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const adapter = yield* makeAdapter(fake, "codex");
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
      expect(String((result as { cause?: unknown }).cause)).toContain(
        "runs claude-code, not codex. Pick a claude-code model for this thread or start a new thread.",
      );
      expect(fake.calls.some((call) => call.op === "sessions.create")).toBe(false);
      expect(fake.calls.some((call) => call.op === "sessions.send")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("binds a session of the instance's own harness", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      fake.session.harness = "codex";
      const adapter = yield* makeAdapter(fake, "codex");
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const thread = yield* runtime.ensureThread({
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
      });
      expect(thread.nativeThreadRef?.nativeId).toBe(fake.session.id);
      expect(fake.calls.some((call) => call.op === "sessions.create")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("adopts the session a retry finds under its key", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      fake.takenKeys.add(`${THREAD}:claude-code`);
      const { thread } = yield* openRuntime(fake);
      expect(thread.nativeThreadRef?.nativeId).toBe(fake.session.id);
      expect(fake.calls.map((call) => call.op)).toEqual(
        expect.arrayContaining(["sessions.create", "sessions.get"]),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keys each harness's session apart on the shared agent", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      fake.takenKeys.add(`${THREAD}:claude-code`);
      const adapter = yield* makeAdapter(fake, "codex");
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
      });
      const thread = yield* runtime.ensureThread({
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
      });
      const create = fake.calls.find((call) => call.op === "sessions.create")?.args as {
        request: { key: string; harness: string };
      };
      expect(create.request).toMatchObject({ key: `${THREAD}:codex`, harness: "codex" });
      expect(fake.calls.some((call) => call.op === "sessions.get")).toBe(false);
      expect(thread.nativeThreadRef?.nativeId).toBe(fake.session.id);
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

  it.effect("closes streamed text the turn never stored when it is interrupted", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(...userTurn(1), textPartial("msg_p", "Hal"));
      yield* waitFor(() => timeline(collected).includes("text: Hal"));
      fake.deliver(
        event("session.turn.ended", {
          outcome: "interrupted",
          reason: "stopped",
          error: null,
          summary: null,
        }),
      );
      yield* waitFor(() => terminals(collected) === 1);

      const rows = collected.flatMap((value) =>
        value.type === "turn_item.updated" && value.turnItem.type === "assistant_message"
          ? [value.turnItem]
          : [],
      );
      expect(rows.at(-1)).toMatchObject({ text: "Hal", status: "interrupted" });
      const threads = collected.filter((value) => value.type === "provider_thread.updated");
      expect(threads.at(-1)).toMatchObject({
        providerThread: { nativeConversationHeadRef: { nativeId: "trn_1" } },
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails a turn with the message of the error that ended it", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        event(
          "session.error.raised",
          { type: "overloaded", message: "Overloaded", retrying: false },
          { id: "evt_err" },
        ),
        event("session.turn.ended", {
          outcome: "failed",
          reason: "error",
          error: "evt_err",
          summary: null,
        }),
      );
      yield* waitFor(() => terminals(collected) === 1);

      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "failed",
        failure: { message: "Overloaded" },
      });
      expect(timeline(collected)).toEqual(["error"]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a subagent's error and a main error without a turn in the running run", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        event(
          "session.error.raised",
          { type: "api_error", message: "Boom", retrying: false },
          { threadId: "agent_bg", turnId: "trn_sub" },
        ),
        event(
          "session.error.raised",
          { type: "api_error", message: "Hook failed", retrying: false },
          { turnId: null },
        ),
        created("msg_t", "assistant.result", { text: "Done." }),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);

      const notices = collected.flatMap((value) =>
        value.type === "turn_item.updated" && value.turnItem.type === "system_notice"
          ? [value.turnItem.message]
          : [],
      );
      expect(notices).toEqual(["Subagent: Boom", "Hook failed"]);
      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "completed",
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a subagent's question in the running run and keeps it open after the turn", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        event(
          "session.question.asked",
          {
            questions: [
              {
                id: "q1",
                header: "Scope",
                prompt: "Which package?",
                options: [{ id: "web", label: "web", description: null }],
                multiSelect: false,
                freeText: true,
                default: null,
              },
            ],
          },
          { id: "evt_sub_question", threadId: "agent_bg", turnId: "trn_sub" },
        ),
        created("msg_t", "assistant.result", { text: "Started the reviewer." }),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);

      const requests = collected.flatMap((value) =>
        value.type === "runtime_request.updated" ? [value.runtimeRequest] : [],
      );
      const question = collected.flatMap((value) =>
        value.type === "turn_item.updated" && value.turnItem.type === "user_input_request"
          ? [value.turnItem]
          : [],
      );
      const providerTurnId = collected.flatMap((value) =>
        value.type === "provider_turn.updated" ? [value.providerTurn.id] : [],
      )[0];
      expect(question[0]).toMatchObject({ runId: turnInput(thread).runId, providerTurnId });
      expect(requests.map((request) => request.status)).toEqual(["pending"]);
      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        retainedRuntimeRequestIds: [requests[0]!.id],
      });

      fake.deliver(
        event("session.question.answered", {
          questionId: "evt_sub_question",
          by: "user",
          answers: {},
        }),
      );
      yield* waitFor(() =>
        collected.some(
          (value) =>
            value.type === "runtime_request.updated" && value.runtimeRequest.status === "resolved",
        ),
      );
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a retry without a turn from before the run's turn out of the run", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        event(
          "session.error.raised",
          { type: "unknown", message: "unknown", retrying: true },
          { turnId: null },
        ),
        ...userTurn(1),
        created("msg_t", "assistant.result", { text: "Done." }),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);

      expect(timeline(collected)).toEqual(["text: Done."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a main error without a turn between runs as the session's error", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        created("msg_t", "assistant.result", { text: "Done." }),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);
      fake.deliver(
        event(
          "session.error.raised",
          { type: "api_error", message: "Hook failed", retrying: false },
          { turnId: null },
        ),
      );
      yield* waitFor(() =>
        collected.some(
          (value) =>
            value.type === "provider_session.updated" &&
            value.providerSession.lastError === "Hook failed",
        ),
      );
      expect(
        collected.findLast((value) => value.type === "provider_session.updated"),
      ).toMatchObject({ providerSession: { status: "ready", lastError: "Hook failed" } });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("leaves a steer the turn refused pending for a run of its own", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock({ queuedBeforeReceipt: true });
      const opened = yield* openRuntime(fake);
      const { runtime, collected, collector, thread } = opened;
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(...userTurn(1));
      yield* waitFor(() => fake.drained());
      yield* steer(opened, 1);
      fake.deliver(
        event(
          "session.error.raised",
          { type: "api_error", message: "Boom", retrying: false },
          { threadId: "agent_bg", turnId: "trn_sub" },
        ),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);

      const turn = { turnId: "trn_2" };
      yield* runtime.startTurn({
        ...turnInput(thread, 2),
        message: {
          messageId: MessageId.make("message-steer"),
          text: "also check b",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      } as never);
      fake.deliver(
        event("session.turn.started", { origin: "user", triggers: [] }, turn),
        event("message.accepted", { messageId: deriveMessageId("message-steer", 0) }, turn),
        created("msg_b", "assistant.result", { text: "Checked b." }, null, turn),
        turnEnd(turn),
      );
      yield* waitFor(() => terminals(collected) === 2);

      expect(
        collected.filter((value) => value.type === "steer.updated" && value.status !== "pending"),
      ).toEqual([]);
      const message = collected.findLast(
        (value) => value.type === "message.updated",
      ) as unknown as {
        message: { text: string; runId: string };
      };
      expect(message.message).toMatchObject({ text: "Checked b.", runId: "run-2" });
      expect(collected.findLast((value) => value.type === "turn.terminal")).toMatchObject({
        status: "completed",
        runOrdinal: 2,
      });
      expect(
        collected.filter(
          (value) => value.type === "turn_item.updated" && value.turnItem.type === "system_notice",
        ),
      ).toHaveLength(1);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a harness turn from its start when the run's message lands in it", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      const held = { turnId: "trn_h" };
      fake.deliver(
        harnessTurn("trn_h"),
        created("msg_e", "assistant.text", { text: "Early." }, null, held),
      );
      yield* waitFor(() => offers.length === 1 && fake.drained());
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        event("message.accepted", { messageId: deriveMessageId("message-1", 0) }, held),
        created("msg_l", "assistant.result", { text: "Late." }, null, held),
        turnEnd(held),
      );
      yield* waitFor(() => terminals(collected) === 1);

      expect(timeline(collected)).toEqual(["text: Early.", "text: Late."]);
      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "completed",
        runOrdinal: 1,
      });
      expect(yield* runtime.hasPendingBackgroundWork!).toBe(false);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("offers a second harness turn once the first one is let go", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { collector } = yield* openRuntime(fake);
      fake.deliver(harnessTurn("trn_h1"));
      yield* waitFor(() => offers.length === 1 && fake.drained());
      fake.deliver(turnEnd({ turnId: "trn_h1" }), harnessTurn("trn_h2"));
      yield* waitFor(() => fake.drained());
      expect(offers).toHaveLength(1);
      yield* offers[0]!.clearIfCurrent!();
      yield* waitFor(() => offers.length === 2);
      expect(offers[1]!.messageId).not.toBe(offers[0]!.messageId);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("offers a turn Paddock started after an interruption as a system notice", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { collector } = yield* openRuntime(fake);
      fake.deliver(
        event(
          "message.queued",
          {
            message: {
              id: "msg_sys",
              kind: "system",
              content: { text: "The sandbox was recreated.", reason: "recreated" },
            },
          },
          { turnId: null },
        ),
        harnessTurn("trn_s", "system"),
      );
      yield* waitFor(() => offers.length === 1);
      expect(offers[0]!.notification).toEqual({
        source: { kind: "system" },
        outcome: "updated",
        summary: "Paddock recreated the sandbox",
        detail: "The sandbox was recreated.",
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("offers the harness turns that ran while the thread was not loaded", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      fake.deliver(
        ...userTurn(1),
        turnEnded,
        harnessTurn("trn_h"),
        created("msg_h", "assistant.result", { text: "The build finished." }, null, {
          turnId: "trn_h",
        }),
        turnEnd({ turnId: "trn_h" }),
      );
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const bound = {
        ...boundThread(fake.session.id),
        nativeConversationHeadRef: {
          driver: PADDOCK_PROVIDER,
          nativeId: "trn_1",
          strength: "strong",
        },
      } as OrchestrationV2ProviderThread;
      yield* runtime.resumeThread({
        providerThread: bound,
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
        importedNativeSession: true,
      });
      yield* waitFor(() => offers.length === 1);
      expect(yield* runtime.hasPendingBackgroundWork!).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect(
    "shows a harness turn on a resumed thread with no background work without a send",
    () => {
      const { offers, layer } = capturedOffers();
      return Effect.gen(function* () {
        const fake = makeFakePaddock();
        fake.deliver(...userTurn(1), turnEnded);
        const adapter = yield* makeAdapter(fake);
        const runtime = yield* adapter.openSession({
          threadId: THREAD,
          providerSessionId: ProviderSessionId.make("provider-session-1"),
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: fake.session.id,
        });
        yield* runtime.resumeThread({
          providerThread: {
            ...boundThread(fake.session.id),
            nativeConversationHeadRef: {
              driver: PADDOCK_PROVIDER,
              nativeId: "trn_1",
              strength: "strong",
            },
          } as OrchestrationV2ProviderThread,
          threadId: THREAD,
          modelSelection,
          runtimePolicy,
        });
        yield* Effect.promise(fake.settled);
        expect(yield* runtime.startsTurnsOnItsOwn!).toBe(false);
        fake.schedules.push({ router: null, session: { id: "ses_other" } });
        expect(yield* runtime.startsTurnsOnItsOwn!).toBe(false);
        fake.schedules.push({ router: null, session: { key: fake.session.key } });
        expect(yield* runtime.startsTurnsOnItsOwn!).toBe(true);
        expect(yield* runtime.hasPendingBackgroundWork!).toBe(false);

        fake.deliver(harnessTurn("trn_cron"));
        yield* waitFor(() => offers.length === 1);
        expect(offers[0]).toMatchObject({ threadId: THREAD, driver: PADDOCK_PROVIDER });
        expect(fake.calls.some((call) => call.op === "sessions.send")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );

  it.effect("reports the missed turns caught up only after each one has run", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      fake.deliver(
        ...userTurn(1),
        turnEnded,
        harnessTurn("trn_h1"),
        created("msg_h1", "assistant.result", { text: "The build finished." }, null, {
          turnId: "trn_h1",
        }),
        turnEnd({ turnId: "trn_h1" }),
        harnessTurn("trn_h2"),
        created("msg_h2", "assistant.result", { text: "The tests passed." }, null, {
          turnId: "trn_h2",
        }),
        turnEnd({ turnId: "trn_h2" }),
      );
      const adapter = yield* makeAdapter(fake);
      expect(adapter.catchesUpMissedTurns).toBe(true);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const collector = yield* runtime.events.pipe(
        Stream.runForEach((value) => Effect.sync(() => void collected.push(value))),
        Effect.forkScoped,
      );
      const thread = yield* runtime.resumeThread({
        providerThread: {
          ...boundThread(fake.session.id),
          nativeConversationHeadRef: {
            driver: PADDOCK_PROVIDER,
            nativeId: "trn_1",
            strength: "strong",
          },
        } as OrchestrationV2ProviderThread,
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
      });
      let caughtUp = false;
      yield* runtime.missedTurnsCaughtUp!.pipe(
        Effect.andThen(Effect.sync(() => void (caughtUp = true))),
        Effect.forkScoped,
      );
      const runWake = Effect.fnUntraced(function* (index: number) {
        yield* waitFor(() => offers.length === index + 1);
        expect(caughtUp).toBe(false);
        yield* runtime.startTurn({
          ...turnInput(thread, index + 2),
          message: {
            messageId: offers[index]!.messageId!,
            text: "Background task completed.",
            attachments: [],
            createdBy: "agent",
            creationSource: "provider",
          },
        } as never);
        yield* waitFor(() => terminals(collected) === index + 1);
      });
      yield* runWake(0);
      yield* runWake(1);
      yield* waitFor(() => caughtUp);

      expect(timeline(collected)).toEqual(["text: The build finished.", "text: The tests passed."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("reports nothing to catch up when a resume finds no missed turn", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      fake.deliver(...userTurn(1), turnEnded);
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      yield* runtime.resumeThread({
        providerThread: {
          ...boundThread(fake.session.id),
          nativeConversationHeadRef: {
            driver: PADDOCK_PROVIDER,
            nativeId: "trn_1",
            strength: "strong",
          },
        } as OrchestrationV2ProviderThread,
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.missedTurnsCaughtUp!;
      expect(offers).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("continues a run cut short by a restart in the harness turn it was showing", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      fake.deliver(
        harnessTurn("trn_h"),
        created("msg_h", "assistant.result", { text: "The build finished." }, null, {
          turnId: "trn_h",
        }),
        turnEnd({ turnId: "trn_h" }),
      );
      yield* waitFor(() => offers.length === 1 && fake.drained());
      yield* runtime.startTurn({
        ...turnInput(thread, 2),
        restartContinuationOfRunId: RunId.make("run-1"),
      } as never);
      yield* waitFor(() => terminals(collected) === 1);

      expect(fake.calls.some((call) => call.op === "sessions.send")).toBe(false);
      expect(timeline(collected)).toEqual(["text: The build finished."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("continues a restarted run in the oldest turn no run showed", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      fake.deliver(
        harnessTurn("trn_h1"),
        created("msg_h1", "assistant.result", { text: "First." }, null, { turnId: "trn_h1" }),
        turnEnd({ turnId: "trn_h1" }),
        harnessTurn("trn_h2"),
        created("msg_h2", "assistant.text", { text: "Second." }, null, { turnId: "trn_h2" }),
      );
      yield* waitFor(() => offers.length === 1 && fake.drained());
      yield* offers[0]!.dispatchIfCurrent!(Effect.succeed({ sequence: 1, replayed: true }));
      yield* waitFor(() => offers.length === 2);
      yield* runtime.startTurn({
        ...turnInput(thread, 2),
        restartContinuationOfRunId: RunId.make("run-1"),
      } as never);
      yield* waitFor(() => terminals(collected) === 1);

      expect(fake.calls.some((call) => call.op === "sessions.send")).toBe(false);
      expect(timeline(collected)).toEqual(["text: First."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("ends a restarted run with nothing to continue without sending", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn({
        ...turnInput(thread, 2),
        restartContinuationOfRunId: RunId.make("run-1"),
      } as never);
      yield* waitFor(() => terminals(collected) === 1);

      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "completed",
      });
      expect(fake.calls.some((call) => call.op === "sessions.send")).toBe(false);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps replaying a harness turn when a user turn starts first", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      const held = { turnId: "trn_h" };
      const other = { turnId: "trn_u" };
      fake.deliver(
        harnessTurn("trn_h"),
        created("msg_e", "assistant.text", { text: "Early." }, null, held),
      );
      yield* waitFor(() => offers.length === 1 && fake.drained());
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        event("message.accepted", { messageId: deriveMessageId("message-1", 0) }, held),
        created("msg_l", "assistant.result", { text: "Late." }, null, held),
        turnEnd(held),
        event("session.turn.started", { origin: "user", triggers: [] }, other),
        created("msg_o", "assistant.result", { text: "Other." }, null, other),
        turnEnd(other),
      );
      yield* waitFor(() => terminals(collected) === 1 && fake.drained());

      expect(timeline(collected)).toEqual(["text: Early.", "text: Late."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("keeps the conversation head on the newest turn a run showed", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const wake = { turnId: "trn_h" };
      fake.deliver(
        ...userTurn(1),
        turnEnded,
        harnessTurn("trn_h"),
        created("msg_h", "assistant.result", { text: "The build finished." }, null, wake),
        turnEnd(wake),
      );
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      yield* runtime.events.pipe(
        Stream.runForEach((value) => Effect.sync(() => void collected.push(value))),
        Effect.forkScoped,
      );
      const thread = yield* runtime.resumeThread({
        providerThread: {
          ...boundThread(fake.session.id),
          nativeConversationHeadRef: {
            driver: PADDOCK_PROVIDER,
            nativeId: "trn_1",
            strength: "strong",
          },
        } as OrchestrationV2ProviderThread,
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
        importedNativeSession: true,
      });
      yield* waitFor(() => offers.length === 1);
      const user = { turnId: "trn_2" };
      yield* runtime.startTurn(turnInput(thread, 2));
      fake.deliver(
        ...userTurn(2, user),
        created("msg_2", "assistant.result", { text: "Hi." }, null, user),
        turnEnd(user),
      );
      yield* waitFor(() => terminals(collected) === 1);
      const latest = collected.findLast((value) => value.type === "provider_thread.updated");
      yield* runtime.startTurn({
        ...turnInput(latest!.providerThread, 3),
        message: {
          messageId: offers[0]!.messageId!,
          text: "Background task completed.",
          attachments: [],
          createdBy: "agent",
          creationSource: "provider",
        },
      } as never);
      yield* waitFor(() => terminals(collected) === 2);

      expect(timeline(collected)).toEqual(["text: Hi.", "text: The build finished."]);
      const heads = collected.flatMap((value) =>
        value.type === "provider_thread.updated"
          ? [value.providerThread.nativeConversationHeadRef?.nativeId]
          : [],
      );
      expect(heads.at(-1)).toBe("trn_2");
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("drops its offered harness turn when the session closes", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const fake = makeFakePaddock();
        yield* openRuntime(fake);
        fake.deliver(harnessTurn("trn_h"));
        yield* waitFor(() => offers.length === 1);
      }).pipe(Effect.scoped);

      expect(yield* offers[0]!.dispatchIfCurrent!(Effect.succeed(1))).toEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the conversation head before a harness turn whose offer failed", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { collected, collector } = yield* openRuntime(fake);
      fake.deliver(harnessTurn("trn_h1"), turnEnd({ turnId: "trn_h1" }), harnessTurn("trn_h2"));
      yield* waitFor(() => offers.length === 1 && fake.drained());
      yield* offers[0]!.clearIfCurrent!();
      yield* waitFor(() => offers.length === 2);

      const heads = collected.flatMap((value) =>
        value.type === "provider_thread.updated"
          ? [value.providerThread.nativeConversationHeadRef?.nativeId]
          : [],
      );
      expect(heads).not.toContain("trn_h1");
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("waits for its message when a user turn it took ends without it", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      const other = { turnId: "trn_s" };
      const own = { turnId: "trn_2" };
      fake.deliver(
        event("session.turn.started", { origin: "user", triggers: [] }, other),
        event("message.accepted", { messageId: "msg_left_over" }, other),
        created("msg_s", "assistant.result", { text: "Left over." }, null, other),
        turnEnd(other),
        ...userTurn(1, own),
        created("msg_1", "assistant.result", { text: "Own reply." }, null, own),
        turnEnd(own),
      );
      yield* waitFor(() => terminals(collected) === 1 && fake.drained());

      expect(timeline(collected)).toEqual(["text: Left over.", "text: Own reply."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends its run when its message is cancelled in a turn it took", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      const other = { turnId: "trn_s" };
      fake.deliver(
        event("session.turn.started", { origin: "user", triggers: [] }, other),
        event("message.accepted", { messageId: "msg_left_over" }, other),
        event(
          "message.cancelled",
          { messageId: deriveMessageId("message-1", 0) },
          { turnId: null },
        ),
        created("msg_s", "assistant.result", { text: "Left over." }, null, other),
        turnEnd(other),
      );
      yield* waitFor(() => terminals(collected) === 1);

      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "interrupted",
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails its run when the sandbox is lost before its message is taken", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        event(
          "agent.sandbox.lost",
          { message: "The sandbox is gone." },
          { sessionId: null, threadId: null, turnId: null },
        ),
      );
      yield* waitFor(() => terminals(collected) === 1);

      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "failed",
        failure: { message: "The sandbox is gone." },
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails its run when the session is deleted", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        event("session.lifecycle.deleted", {}, { threadId: null, turnId: null }),
        { type: "end", reason: "deleted" },
      );
      yield* waitFor(() => terminals(collected) === 1 && fake.drained());

      expect(collected.filter((value) => value.type === "turn.terminal")).toMatchObject([
        { status: "failed", failure: { message: "The Paddock session was deleted." } },
      ]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails its run when the stream ends", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(...userTurn(1), { type: "end", reason: "deleted" });
      yield* waitFor(() => terminals(collected) === 1);

      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "failed",
        failure: { message: "The Paddock stream ended: deleted" },
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails its run when the stream fails and streams again for the next run", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(...userTurn(1));
      yield* Effect.promise(fake.settled);
      fake.fail(new Error("forbidden"));
      yield* waitFor(() => terminals(collected) === 1);
      expect(collected.find((value) => value.type === "turn.terminal")).toMatchObject({
        status: "failed",
      });

      const streams = fake.calls.filter((call) => call.op === "agents.stream").length;
      yield* runtime.startTurn(turnInput(thread, 2));
      yield* waitFor(
        () => fake.calls.filter((call) => call.op === "agents.stream").length === streams + 1,
      );
      const own = { turnId: "trn_2" };
      fake.deliver(...userTurn(2, own), turnEnd(own));
      yield* waitFor(() => terminals(collected) === 2);
      expect(collected.findLast((value) => value.type === "turn.terminal")).toMatchObject({
        status: "completed",
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("continues a restarted run in the turn the session is running", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      const running = { turnId: "trn_r" };
      fake.deliver(
        event("session.turn.started", { origin: "user", triggers: [] }, running),
        created("msg_a", "assistant.text", { text: "Part one." }, null, running),
      );
      yield* waitFor(() => fake.drained());
      fake.session.running = true;
      yield* runtime.startTurn({
        ...turnInput(thread, 3),
        restartContinuationOfRunId: RunId.make("run-2"),
      } as never);
      fake.deliver(
        created("msg_b", "assistant.result", { text: "Part two." }, null, running),
        turnEnd(running),
      );
      yield* waitFor(() => terminals(collected) === 1 && fake.drained());

      expect(fake.calls.some((call) => call.op === "sessions.send")).toBe(false);
      expect(timeline(collected)).toEqual(["text: Part one.", "text: Part two."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("replays from its start a caught-up turn that took a resumed run's message", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const user = { turnId: "trn_2" };
      const messageId = deriveMessageId("message-2", 0);
      fake.deliver(
        ...userTurn(1),
        turnEnded,
        event("session.turn.started", { origin: "user", triggers: [] }, user),
        created("msg_x", "assistant.text", { text: "Before." }, null, user),
        event("message.queued", { message: { id: messageId } }, { turnId: null }),
        event("message.accepted", { messageId }, user),
        created("msg_y", "assistant.result", { text: "After." }, null, user),
        turnEnd(user),
      );
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      yield* runtime.events.pipe(
        Stream.runForEach((value) => Effect.sync(() => void collected.push(value))),
        Effect.forkScoped,
      );
      const thread = yield* runtime.resumeThread({
        providerThread: {
          ...boundThread(fake.session.id),
          nativeConversationHeadRef: {
            driver: PADDOCK_PROVIDER,
            nativeId: "trn_1",
            strength: "strong",
          },
        } as OrchestrationV2ProviderThread,
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
        importedNativeSession: true,
      });
      yield* runtime.startTurn({ ...turnInput(thread, 2), resume: true } as never);
      yield* waitFor(() => terminals(collected) === 1);

      expect(timeline(collected)).toEqual(["text: Before.", "text: After."]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a turn in one run when a refused steer's run replays it", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock({ queuedBeforeReceipt: true });
      const opened = yield* openRuntime(fake);
      const { runtime, collected, collector, thread } = opened;
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(...userTurn(1));
      yield* waitFor(() => fake.drained());
      yield* steer(opened, 1);
      fake.deliver(turnEnded);
      yield* waitFor(() => terminals(collected) === 1);

      const absorbing = { turnId: "trn_2" };
      fake.deliver(
        event("session.turn.started", { origin: "user", triggers: [] }, absorbing),
        event("message.accepted", { messageId: deriveMessageId("message-steer", 0) }, absorbing),
        created("msg_b", "assistant.text", { text: "Checked b." }, null, absorbing),
      );
      yield* waitFor(() => fake.drained());
      yield* runtime.startTurn(turnInput(thread, 2));
      fake.deliver(
        event("message.accepted", { messageId: deriveMessageId("message-2", 0) }, absorbing),
        created("msg_m", "assistant.result", { text: "Did both." }, null, absorbing),
        turnEnd(absorbing),
      );
      yield* waitFor(() => terminals(collected) === 2);
      const from = collected.length;
      yield* runtime.startTurn({
        ...turnInput(thread, 3),
        message: {
          messageId: MessageId.make("message-steer"),
          text: "also check b",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      } as never);
      yield* waitFor(() => terminals(collected) === 3);

      expect(collected.findLast((value) => value.type === "turn.terminal")).toMatchObject({
        status: "completed",
        runOrdinal: 3,
      });
      expect(timeline(collected.slice(from))).toEqual([]);
      expect(timeline(collected)).toEqual(["steer", "text: Checked b.", "text: Did both."]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("shows a background subagent as a child thread", () => {
    const { offers, layer } = capturedOffers();
    return Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      const sub = childTurn("agent_1", "trn_sub");
      fake.deliver(
        ...userTurn(1),
        created("msg_agent", "assistant.tool_call", {
          tool: "agent",
          rawName: "Agent",
          input: { prompt: "Look around" },
        }),
        threadStarted("agent_1", {
          kind: "subagent",
          spawnedBy: "msg_agent",
          agentType: "Explore",
          description: "Find the config",
          prompt: "Look around",
        }),
        sub.started,
        created("msg_s1", "assistant.result", { text: "Found it." }, null, {
          threadId: "agent_1",
          turnId: "trn_sub",
        }),
        created("msg_done", "assistant.result", { text: "Started an agent." }),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);

      const [child] = ofType(collected, "app_thread.created").map((value) => value.appThread);
      expect(child).toMatchObject({
        title: "Find the config",
        lineage: { parentThreadId: THREAD, relationshipToParent: "subagent" },
      });
      const running = subagents(collected).at(-1);
      expect(running).toMatchObject({
        threadId: THREAD,
        runId: "run-1",
        childThreadId: child!.id,
        providerThreadId: null,
        agentType: "Explore",
        prompt: "Look around",
        status: "running",
        nativeTaskRef: { nativeId: "agent_1" },
      });
      expect(child!.forkedFrom).toEqual({ type: "node", nodeId: running!.id });
      expect(roster(collected)).toEqual([
        {
          kind: "subagent",
          taskId: "agent_1",
          childThreadId: child!.id,
          description: "Find the config",
        },
      ]);
      const childMessages = ofType(collected, "message.updated")
        .map((value) => value.message)
        .filter((message) => message.threadId === child!.id)
        .map((message) => [message.role, message.text]);
      expect(childMessages).toEqual([
        ["user", "Look around"],
        ["assistant", "Found it."],
      ]);
      expect(
        timeline(
          collected.filter(
            (value) => value.type !== "turn_item.updated" || value.turnItem.threadId === THREAD,
          ),
        ),
      ).toEqual(["subagent", "text: Started an agent."]);

      fake.session.live = {
        threads: [
          {
            id: "agent_1",
            description: "Find the config",
            model: "claude-haiku-5-5",
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0 },
          },
        ],
        tasks: [],
      };
      fake.deliver(sub.ended());
      yield* waitFor(() => subagents(collected).at(-1)?.totalTokens === 115);
      expect(subagents(collected).at(-1)).toMatchObject({
        status: "completed",
        result: "Found it.",
        model: "claude-haiku-5-5",
      });
      expect(roster(collected)).toEqual([]);

      fake.deliver(
        event(
          "session.turn.started",
          {
            origin: "harness",
            triggers: [{ kind: "thread", id: "agent_1", outcome: "completed" }],
          },
          { turnId: "trn_wake" },
        ),
      );
      yield* waitFor(() => offers.length === 1);
      expect(offers[0]!.notification).toMatchObject({
        source: { kind: "subagent", childThreadId: child!.id },
        summary: expect.stringContaining("Find the config"),
      });

      yield* runtime.stopSubagent!({ providerThread: thread, nativeTaskId: "agent_1" });
      expect(fake.calls).toContainEqual({
        op: "sessions.stopThread",
        args: { sessionId: fake.session.id, threadId: "agent_1" },
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  describe("a background subagent that ends after its turn", () => {
    const ENDED_AT = "2026-01-01T00:05:00.000Z";

    const spawnInTurnOne = (fake: ReturnType<typeof makeFakePaddock>) =>
      fake.deliver(
        ...userTurn(1),
        created("msg_agent", "assistant.tool_call", {
          tool: "agent",
          rawName: "Agent",
          input: { prompt: "Look around" },
        }),
        threadStarted("agent_1", {
          kind: "subagent",
          spawnedBy: "msg_agent",
          description: "Find the config",
          prompt: "Look around",
        }),
        childTurn("agent_1", "trn_sub").started,
        created("msg_done", "assistant.result", { text: "Started an agent." }),
        turnEnded,
      );

    const childEnded = event(
      "session.turn.ended",
      { outcome: "completed", reason: null, error: null, summary: null },
      { threadId: "agent_1", turnId: "trn_sub", occurredAt: ENDED_AT },
    );

    const ended = (collected: ReadonlyArray<AdapterEvent>) =>
      ofType(collected, "native_subagent.ended");

    const subagentItems = (collected: ReadonlyArray<AdapterEvent>) =>
      ofType(collected, "turn_item.updated").flatMap(({ turnItem }) =>
        turnItem.type === "subagent" ? [turnItem] : [],
      );

    it.effect("ends it for the session when no run is live", () =>
      Effect.gen(function* () {
        const fake = makeFakePaddock();
        const { runtime, collected, collector, thread } = yield* openRuntime(fake);
        yield* runtime.startTurn(turnInput(thread));
        spawnInTurnOne(fake);
        yield* waitFor(() => terminals(collected) === 1);
        expect(ended(collected)).toEqual([]);

        fake.deliver(childEnded);
        yield* waitFor(() => ended(collected).length === 1);

        const [end] = ended(collected);
        expect(end).toMatchObject({
          threadId: THREAD,
          childThreadId: subagents(collected).at(-1)!.childThreadId,
          nativeTaskId: "agent_1",
          status: "completed",
        });
        expect(DateTime.formatIso(end!.completedAt)).toBe(ENDED_AT);
        expect(
          ofType(collected, "provider_thread.updated")
            .filter((value) => value.sessionScoped)
            .at(-1)?.providerThread.pendingBackgroundTasks,
        ).toEqual([]);
        yield* Fiber.interrupt(collector);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("settles its row in its own turn with its end time while a later run is live", () =>
      Effect.gen(function* () {
        const fake = makeFakePaddock();
        const { runtime, collected, collector, thread } = yield* openRuntime(fake);
        yield* runtime.startTurn(turnInput(thread));
        spawnInTurnOne(fake);
        yield* waitFor(() => terminals(collected) === 1);
        const [spawned] = subagentItems(collected);

        yield* runtime.startTurn(turnInput(thread, 2));
        fake.deliver(...userTurn(2, { turnId: "trn_2" }), childEnded);
        yield* waitFor(() => ended(collected).length === 1);

        const items = subagentItems(collected);
        expect(new Set(items.map((item) => [item.id, item.runId, item.ordinal].join()))).toEqual(
          new Set([[spawned!.id, "run-1", spawned!.ordinal].join()]),
        );
        const last = items.at(-1)!;
        expect(last.status).toBe("completed");
        expect(DateTime.formatIso(last.completedAt!)).toBe(ENDED_AT);
        expect(subagents(collected).at(-1)).toMatchObject({ runId: "run-1", status: "completed" });
        expect(DateTime.formatIso(ended(collected)[0]!.completedAt)).toBe(ENDED_AT);
        yield* Fiber.interrupt(collector);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("keeps it out of the later run a resumed stream replays it into", () =>
      Effect.gen(function* () {
        const fake = makeFakePaddock();
        const user = { turnId: "trn_2" };
        const messageId = deriveMessageId("message-2", 0);
        fake.deliver(
          ...userTurn(1),
          event("message.queued", { message: { id: messageId } }, { turnId: null }),
          created("msg_agent", "assistant.tool_call", {
            tool: "agent",
            rawName: "Agent",
            input: { prompt: "Look around" },
          }),
          threadStarted("agent_1", {
            kind: "subagent",
            spawnedBy: "msg_agent",
            description: "Find the config",
            prompt: "Look around",
          }),
          childTurn("agent_1", "trn_sub").started,
          turnEnded,
          event("session.turn.started", { origin: "user", triggers: [] }, user),
          event("message.accepted", { messageId }, user),
          created("msg_y", "assistant.result", { text: "After." }, null, user),
          turnEnd(user),
        );
        const adapter = yield* makeAdapter(fake);
        const runtime = yield* adapter.openSession({
          threadId: THREAD,
          providerSessionId: ProviderSessionId.make("provider-session-1"),
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: fake.session.id,
        });
        const collected: Array<AdapterEvent> = [];
        yield* runtime.events.pipe(
          Stream.runForEach((value) => Effect.sync(() => void collected.push(value))),
          Effect.forkScoped,
        );
        const thread = yield* runtime.resumeThread({
          providerThread: {
            ...boundThread(fake.session.id),
            nativeConversationHeadRef: {
              driver: PADDOCK_PROVIDER,
              nativeId: "trn_1",
              strength: "strong",
            },
          } as OrchestrationV2ProviderThread,
          threadId: THREAD,
          modelSelection,
          runtimePolicy,
          importedNativeSession: true,
        });
        yield* runtime.startTurn({ ...turnInput(thread, 2), resume: true } as never);
        yield* waitFor(() => terminals(collected) === 1);

        expect(subagentItems(collected)).toEqual([]);
        expect(subagents(collected)).toEqual([]);
        expect(timeline(collected)).toEqual(["text: After."]);
        expect(roster(collected)).toEqual([
          { kind: "subagent", taskId: "agent_1", description: "Find the config" },
        ]);

        fake.deliver(childEnded);
        yield* waitFor(() => ended(collected).length === 1 && roster(collected)?.length === 0);
        expect(ended(collected)[0]).toMatchObject({
          threadId: THREAD,
          nativeTaskId: "agent_1",
          status: "completed",
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("brings it back when it starts a new turn after it was settled", () =>
      Effect.gen(function* () {
        const fake = makeFakePaddock();
        const { runtime, collected, collector, thread } = yield* openRuntime(fake);
        yield* runtime.startTurn(turnInput(thread));
        spawnInTurnOne(fake);
        yield* waitFor(() => terminals(collected) === 1);
        const threadEnded = event(
          "session.thread.ended",
          { outcome: "completed" },
          { threadId: "agent_1", turnId: null },
        );
        fake.deliver(childEnded, threadEnded);
        yield* waitFor(() => ended(collected).length === 2 && roster(collected)?.length === 0);
        const childThreadId = subagents(collected).at(-1)!.childThreadId;
        const mark = subagents(collected).length;

        fake.deliver(
          replayed(childTurn("agent_1", "trn_sub").started),
          replayed(childEnded),
          replayed(threadEnded),
          childTurn("agent_1", "trn_sub_2").started,
        );
        yield* waitFor(() => subagents(collected).at(-1)?.status === "running");
        yield* waitFor(() => roster(collected)?.length === 1);
        expect(roster(collected)).toEqual([
          expect.objectContaining({ kind: "subagent", taskId: "agent_1", childThreadId }),
        ]);

        fake.deliver(childTurn("agent_1", "trn_sub_2").ended());
        yield* waitFor(() => ended(collected).length === 3 && roster(collected)?.length === 0);
        yield* TestClock.adjust("2 seconds");
        yield* Effect.promise(fake.settled);
        expect(ended(collected)).toHaveLength(3);
        expect(
          subagents(collected)
            .slice(mark)
            .map((value) => value.status),
        ).toEqual(["running", "completed"]);
        yield* Fiber.interrupt(collector);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });

  it.effect("shows a workflow with its agents and stops it", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      const agent = childTurn("wfa_1", "trn_a");
      fake.deliver(
        ...userTurn(1),
        threadStarted("wf_1", {
          kind: "workflow",
          spawnedBy: "msg_wf",
          agentType: "review",
          description: "Review the change",
        }),
        threadStarted("wfa_1", {
          kind: "workflow_agent",
          parentThreadId: "wf_1",
          description: "Check tests",
        }),
        agent.started,
        created("msg_a", "assistant.result", { text: "Tests pass." }, null, {
          threadId: "wfa_1",
          turnId: "trn_a",
        }),
        agent.ended(),
        event(
          "session.thread.ended",
          { outcome: "completed" },
          { threadId: "wfa_1", turnId: null },
        ),
      );
      const workflow = () =>
        subagents(collected).findLast((subagent) => subagent.workflow !== undefined);
      yield* waitFor(() => workflow()?.workflow?.agents[0]?.state === "completed");

      const [coordinator, member] = ofType(collected, "app_thread.created").map(
        (value) => value.appThread,
      );
      expect(member!.lineage.parentThreadId).toBe(coordinator!.id);
      expect(workflow()).toMatchObject({
        title: "Workflow · review",
        agentType: "review",
        status: "running",
        childThreadId: coordinator!.id,
        workflow: {
          name: "review",
          agents: [
            { index: 0, label: "Check tests", childThreadId: member!.id, state: "completed" },
          ],
        },
      });
      expect(
        subagents(collected).findLast((subagent) => subagent.childThreadId === member!.id),
      ).toMatchObject({ threadId: coordinator!.id, status: "completed", result: "Tests pass." });
      expect(roster(collected)).toEqual([
        {
          kind: "subagent",
          taskId: "wf_1",
          childThreadId: coordinator!.id,
          description: "Workflow · review",
        },
      ]);

      const long = childTurn("wfa_2", "trn_b");
      fake.deliver(
        threadStarted("wfa_2", {
          kind: "workflow_agent",
          parentThreadId: "wf_1",
          description: "Run the long suite",
        }),
        long.started,
      );
      yield* waitFor(() => workflow()?.workflow?.agents[1]?.state === "running");
      const longThread = ofType(collected, "app_thread.created").at(-1)!.appThread;

      yield* runtime.stopTask!({ providerThread: thread, taskId: "wf_1" });
      expect(fake.calls).toContainEqual({
        op: "sessions.stopThread",
        args: { sessionId: fake.session.id, threadId: "wf_1" },
      });
      fake.deliver(
        event("session.thread.ended", { outcome: "stopped" }, { threadId: "wf_1", turnId: null }),
      );
      yield* waitFor(() => workflow()?.status === "cancelled");
      yield* waitFor(
        () =>
          subagents(collected).findLast((subagent) => subagent.childThreadId === longThread.id)
            ?.status === "cancelled",
      );
      expect(
        subagents(collected).findLast((subagent) => subagent.childThreadId === member!.id)?.status,
      ).toBe("completed");
      yield* waitFor(() => roster(collected)?.length === 0);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps background shells and monitors on the thread", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        event(
          "session.task.started",
          {
            taskId: "bash_1",
            kind: "shell",
            command: "sleep 120",
            description: "Wait two minutes",
          },
          { occurredAt: "2026-01-01T00:00:05.000Z" },
        ),
        event("session.task.started", {
          taskId: "mon_1",
          kind: "monitor",
          command: "tail -f log",
          description: null,
        }),
        created("msg_done", "assistant.result", { text: "Started." }),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);

      const items = () =>
        ofType(collected, "turn_item.updated").filter(
          (value) => value.turnItem.type === "command_execution",
        );
      const shell = items().find((value) => value.turnItem.nativeItemRef?.nativeId === "bash_1");
      expect(shell).toMatchObject({
        sessionScoped: true,
        turnItem: {
          threadId: THREAD,
          runId: "run-1",
          nodeId: null,
          status: "running",
          title: "Wait two minutes",
          input: "sleep 120",
        },
      });
      expect(DateTime.formatIso(shell!.turnItem.startedAt!)).toBe("2026-01-01T00:00:05.000Z");
      expect(
        items().find((value) => value.turnItem.nativeItemRef?.nativeId === "mon_1")?.turnItem,
      ).toMatchObject({ monitor: true, input: "tail -f log" });
      expect(roster(collected)).toEqual([
        {
          kind: "command",
          taskId: "bash_1",
          itemId: shell!.turnItem.id,
          command: "sleep 120",
          description: "Wait two minutes",
          sourceThreadId: THREAD,
        },
        expect.objectContaining({ kind: "monitor", taskId: "mon_1", description: "tail -f log" }),
      ]);

      yield* runtime.stopTask!({ providerThread: thread, taskId: "bash_1" });
      expect(fake.calls).toContainEqual({
        op: "sessions.stopTask",
        args: { sessionId: fake.session.id, taskId: "bash_1" },
      });
      const before = collected.length;
      fake.deliver(
        event("session.task.ended", { taskId: "bash_1", outcome: "stopped", exitCode: null }),
        event("session.task.ended", { taskId: "mon_1", outcome: "failed", exitCode: 2 }),
      );
      yield* waitFor(() => roster(collected)?.length === 0);
      const ended = items()
        .slice(-2)
        .map((value) => value.turnItem);
      expect(ended[0]).toMatchObject({ status: "cancelled" });
      expect(ended[1]).toMatchObject({
        status: "failed",
        exitCode: 2,
        outputIndicatesFailure: true,
      });
      expect(
        ofType(collected.slice(before), "provider_thread.updated").some(
          (value) => value.sessionScoped === true,
        ),
      ).toBe(true);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("streams a background shell's output while it runs and keeps its final output", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        event("session.task.started", {
          taskId: "bash_1",
          kind: "shell",
          command: "make test",
          description: null,
        }),
        created("msg_done", "assistant.result", { text: "Started." }),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);
      const shell = () =>
        ofType(collected, "turn_item.updated")
          .map((value) => value.turnItem)
          .findLast((item) => item.nativeItemRef?.nativeId === "bash_1");
      const chunks = () =>
        ofType(collected, "command_output.delta")
          .filter((value) => value.itemId === shell()?.id && value.threadId === THREAD)
          .map((value) => value.chunk);
      const poll = (text: string, totalBytes: number, truncated = false) => {
        fake.session.live = {
          threads: [],
          tasks: [
            {
              id: "bash_1",
              threadId: "main",
              kind: "shell",
              command: "make test",
              description: null,
              state: "running",
              exitCode: null,
              startedAt: FIXED_TIME,
              endedAt: null,
              output: { text, totalBytes, truncated },
            },
          ],
        };
        return TestClock.adjust("2 seconds");
      };

      yield* poll("one\n", 4);
      yield* waitFor(() => chunks().join("") === "one\n");
      yield* poll("one\ntwo\n", 8);
      yield* waitFor(() => chunks().join("") === "one\ntwo\n");
      expect(shell()).not.toHaveProperty("outputTruncated");

      yield* poll("nine\n", 20_000, true);
      yield* waitFor(() => {
        const item = shell();
        return item?.type === "command_execution" && item.outputTruncated === true;
      });
      expect(chunks()).toEqual(["one\n", "two\n", "nine\n"]);

      fake.deliver(
        event("session.task.ended", {
          taskId: "bash_1",
          outcome: "failed",
          exitCode: 2,
          output: { text: "nine\nten\n", totalBytes: 20_004, truncated: true },
        }),
      );
      yield* waitFor(() => shell()?.status === "failed");
      expect(shell()).toMatchObject({
        exitCode: 2,
        output: "nine\nten\n",
        outputTruncated: true,
      });

      const reads = () => fake.calls.filter((call) => call.op === "sessions.get").length;
      const atEnd = reads();
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => reads() === atEnd + 1);
      yield* TestClock.adjust("10 seconds");
      expect(reads()).toBe(atEnd + 1);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const startBackgroundWork = Effect.fnUntraced(function* (
    fake: ReturnType<typeof makeFakePaddock>,
  ) {
    const opened = yield* openRuntime(fake);
    yield* opened.runtime.startTurn(turnInput(opened.thread));
    fake.deliver(
      ...userTurn(1),
      event("session.task.started", {
        taskId: "bash_1",
        kind: "shell",
        command: "make test",
        description: null,
      }),
      threadStarted("agent_1", {
        kind: "subagent",
        spawnedBy: "msg_agent",
        description: "Look around",
      }),
      childTurn("agent_1", "trn_a").started,
      created("msg_done", "assistant.result", { text: "Started." }),
      turnEnded,
    );
    yield* waitFor(() => terminals(opened.collected) === 1);
    yield* waitFor(() => roster(opened.collected)?.length === 2);
    const shell = () =>
      ofType(opened.collected, "turn_item.updated")
        .map((value) => value.turnItem)
        .findLast((item) => item.nativeItemRef?.nativeId === "bash_1");
    return { ...opened, shell };
  });

  it.effect("settles background work that Paddock's live view no longer runs", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { collected, collector, shell } = yield* startBackgroundWork(fake);

      const reads = () => fake.calls.filter((call) => call.op === "sessions.get").length;
      fake.session.live = { threads: [], tasks: [] };
      const before = reads();
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => reads() > before);
      yield* Effect.yieldNow;
      expect(roster(collected)).toHaveLength(2);
      expect(shell()).toMatchObject({ status: "running" });

      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => roster(collected)?.length === 0);
      expect(shell()).toMatchObject({ status: "cancelled" });
      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({ nativeTaskId: "agent_1", status: "cancelled" }),
      ]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps work that one poll misses but the next lists again", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { collected, collector, shell } = yield* startBackgroundWork(fake);

      const reads = () => fake.calls.filter((call) => call.op === "sessions.get").length;
      fake.session.live = { threads: [], tasks: [] };
      let before = reads();
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => reads() > before);
      fake.session.live = {
        threads: [{ id: "agent_1", kind: "subagent", parentThreadId: "main", state: "running" }],
        tasks: [
          {
            id: "bash_1",
            threadId: "main",
            kind: "shell",
            command: "make test",
            description: null,
            state: "running",
            exitCode: null,
            startedAt: FIXED_TIME,
            endedAt: null,
            output: null,
          },
        ],
      };
      before = reads();
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => reads() > before);
      fake.session.live = { threads: [], tasks: [] };
      before = reads();
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => reads() > before);
      yield* Effect.yieldNow;

      expect(roster(collected)).toHaveLength(2);
      expect(shell()).toMatchObject({ status: "running" });
      expect(ofType(collected, "native_subagent.ended")).toEqual([]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps an idle subagent's reported outcome when the sandbox sleeps", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { collected, collector } = yield* startBackgroundWork(fake);

      fake.deliver(childTurn("agent_1", "trn_a").ended("failed"));
      yield* waitFor(() => ofType(collected, "native_subagent.ended").length === 1);
      fake.agent.sandbox = "sleeping";
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => roster(collected)?.length === 0);
      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({ nativeTaskId: "agent_1", status: "failed" }),
      ]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("settles a workflow's agents with their own live outcome before the workflow", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        threadStarted("wf_1", {
          kind: "workflow",
          spawnedBy: "msg_wf",
          agentType: "review",
          description: "Review the change",
        }),
        threadStarted("wfa_1", {
          kind: "workflow_agent",
          parentThreadId: "wf_1",
          description: "Find the files",
        }),
        childTurn("wfa_1", "trn_a").started,
      );
      const workflow = () =>
        subagents(collected).findLast((subagent) => subagent.workflow !== undefined);
      yield* waitFor(() => workflow()?.workflow?.agents[0]?.state === "running");

      fake.session.live = {
        threads: [
          { id: "wf_1", kind: "workflow", state: "completed", endedAt: FIXED_TIME },
          {
            id: "wfa_1",
            kind: "workflow_agent",
            parentThreadId: "wf_1",
            state: "failed",
            endedAt: FIXED_TIME,
          },
        ],
        tasks: [],
      };
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => workflow()?.status === "completed");
      expect(workflow()?.workflow?.agents[0]).toMatchObject({ state: "failed" });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("settles background work once the sandbox is no longer awake", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { collected, collector, shell } = yield* startBackgroundWork(fake);

      fake.agent.sandbox = "sleeping";
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => roster(collected)?.length === 0);
      expect(shell()).toMatchObject({ status: "cancelled" });
      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({ nativeTaskId: "agent_1", status: "cancelled" }),
      ]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps background work running while the awake sandbox has no live view", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { collected, collector, shell } = yield* startBackgroundWork(fake);

      const reads = () => fake.calls.filter((call) => call.op === "agents.get").length;
      const before = reads();
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => reads() > before);
      expect(roster(collected)).toHaveLength(2);
      expect(shell()).toMatchObject({ status: "running" });
      expect(ofType(collected, "native_subagent.ended")).toEqual([]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a shell's live outcome when Paddock lists it as ended", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { collected, collector, shell } = yield* startBackgroundWork(fake);

      fake.session.live = {
        threads: [{ id: "agent_1", kind: "subagent", parentThreadId: "main", state: "running" }],
        tasks: [
          {
            id: "bash_1",
            threadId: "main",
            kind: "shell",
            command: "make test",
            description: null,
            state: "failed",
            exitCode: 2,
            startedAt: FIXED_TIME,
            endedAt: "2026-01-01T00:05:00.000Z",
            output: { text: "boom\n", totalBytes: 5, truncated: false },
          },
        ],
      };
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => roster(collected)?.length === 1);
      expect(shell()).toMatchObject({ status: "failed", exitCode: 2, output: "boom\n" });
      expect(DateTime.formatIso(shell()!.completedAt!)).toBe("2026-01-01T00:05:00.000Z");
      expect(roster(collected)).toEqual([expect.objectContaining({ taskId: "agent_1" })]);
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("points a subagent's shell at the thread that holds its item and output", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      const sub = childTurn("agent_1", "trn_sub");
      fake.deliver(
        ...userTurn(1),
        threadStarted("agent_1", {
          kind: "subagent",
          spawnedBy: "msg_agent",
          description: "Run the suite",
        }),
        sub.started,
        event(
          "session.task.started",
          { taskId: "bash_1", kind: "shell", command: "make test", description: null },
          { threadId: "agent_1", turnId: "trn_sub" },
        ),
        created("msg_done", "assistant.result", { text: "Started an agent." }),
        turnEnded,
      );
      yield* waitFor(() => terminals(collected) === 1);

      const child = ofType(collected, "app_thread.created").at(-1)!.appThread;
      const shell = ofType(collected, "turn_item.updated")
        .map((value) => value.turnItem)
        .findLast((item) => item.nativeItemRef?.nativeId === "bash_1")!;
      const task = roster(collected)?.find((entry) => entry.taskId === "bash_1");
      expect(child.id).not.toBe(THREAD);
      expect(task).toMatchObject({ kind: "command", itemId: shell.id, sourceThreadId: THREAD });
      expect(shell.threadId).toBe(task!.sourceThreadId);

      fake.session.live = {
        threads: [{ id: "agent_1", kind: "subagent", parentThreadId: "main", state: "running" }],
        tasks: [
          {
            id: "bash_1",
            threadId: "agent_1",
            kind: "shell",
            command: "make test",
            description: null,
            state: "running",
            exitCode: null,
            startedAt: FIXED_TIME,
            endedAt: null,
            output: { text: "ok\n", totalBytes: 3, truncated: false },
          },
        ],
      };
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => ofType(collected, "command_output.delta").length === 1);
      expect(ofType(collected, "command_output.delta")[0]).toMatchObject({
        threadId: task!.sourceThreadId,
        itemId: shell.id,
        chunk: "ok\n",
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a workflow's phases and each agent's phase, model, tokens and result", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const { runtime, collected, collector, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      const agent = childTurn("wfa_1", "trn_a");
      fake.deliver(
        ...userTurn(1),
        threadStarted("wf_1", {
          kind: "workflow",
          spawnedBy: "msg_wf",
          agentType: "review",
          description: "Review the change",
        }),
        threadStarted("wfa_1", {
          kind: "workflow_agent",
          parentThreadId: "wf_1",
          description: "Find the files",
        }),
        agent.started,
      );
      const workflow = () =>
        subagents(collected).findLast((subagent) => subagent.workflow !== undefined);
      yield* waitFor(() => workflow()?.workflow?.agents[0]?.state === "running");
      const member = ofType(collected, "app_thread.created").at(-1)!.appThread;
      const live = (agentFacts: Record<string, unknown>) => ({
        threads: [
          {
            id: "wf_1",
            kind: "workflow",
            state: "running",
            model: null,
            totalTokens: 300,
            phases: [
              { index: 1, title: "Find" },
              { index: 2, title: "Review" },
            ],
            phase: 1,
            result: null,
            error: null,
          },
          {
            id: "wfa_1",
            kind: "workflow_agent",
            parentThreadId: "wf_1",
            state: "running",
            model: "claude-haiku-5-5",
            totalTokens: 120,
            phases: null,
            phase: 1,
            result: null,
            error: null,
            ...agentFacts,
          },
        ],
        tasks: [],
      });

      fake.session.live = live({});
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => workflow()?.workflow?.agents[0]?.phaseTitle === "Find");
      expect(workflow()).toMatchObject({
        totalTokens: 300,
        workflow: {
          totalTokens: 300,
          phase: 1,
          phases: [
            { index: 1, title: "Find" },
            { index: 2, title: "Review" },
          ],
          agents: [
            {
              label: "Find the files",
              state: "running",
              phaseIndex: 1,
              phaseTitle: "Find",
              model: "claude-haiku-5-5",
              totalTokens: 120,
            },
          ],
        },
      });
      expect(
        subagents(collected).findLast((subagent) => subagent.childThreadId === member.id),
      ).toMatchObject({ model: "claude-haiku-5-5", totalTokens: 120 });

      fake.session.live = live({ totalTokens: 150, result: "Found 3 files." });
      fake.deliver(
        agent.ended(),
        event(
          "session.thread.ended",
          { outcome: "completed" },
          { threadId: "wfa_1", turnId: null },
        ),
      );
      yield* waitFor(() => workflow()?.workflow?.agents[0]?.result === "Found 3 files.");
      expect(workflow()?.workflow?.agents[0]).toMatchObject({
        state: "completed",
        totalTokens: 150,
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rebuilds the roster from the session's live work on attach", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const task = (id: string, state: string) => ({
        id,
        threadId: "main",
        kind: "shell",
        command: `sleep ${id}`,
        description: null,
        state,
        exitCode: state === "completed" ? 0 : null,
        startedAt: FIXED_TIME,
        endedAt: state === "completed" ? FIXED_TIME : null,
      });
      fake.session.live = {
        threads: [
          {
            id: "agent_9",
            kind: "subagent",
            parentThreadId: "main",
            description: "Still looking",
            state: "running",
          },
        ],
        tasks: [
          task("bash_8", "completed"),
          task("bash_9", "running"),
          task("bash_7", "completed"),
        ],
      };
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const collected: Array<AdapterEvent> = [];
      const collector = yield* runtime.events.pipe(
        Stream.runForEach((value) => Effect.sync(() => void collected.push(value))),
        Effect.forkScoped,
      );
      const thread = yield* runtime.resumeThread({
        providerThread: {
          ...boundThread(fake.session.id),
          pendingBackgroundTasks: [
            { kind: "command", taskId: "bash_8", runId: RunId.make("run-4") },
          ],
        },
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
      });
      yield* waitFor(() => collected.some((value) => value.type === "turn_item.updated"));

      const scoped = ofType(collected, "provider_thread.updated").filter(
        (value) => value.sessionScoped === true,
      );
      expect(scoped.at(-1)?.providerThread.pendingBackgroundTasks).toEqual([
        expect.objectContaining({ kind: "command", taskId: "bash_9", command: "sleep bash_9" }),
        { kind: "subagent", taskId: "agent_9", description: "Still looking" },
      ]);
      const items = ofType(collected, "turn_item.updated").map((value) => value.turnItem);
      expect(items.map((item) => [item.nativeItemRef?.nativeId, item.status, item.runId])).toEqual([
        ["bash_8", "completed", "run-4"],
        ["bash_9", "running", null],
      ]);

      yield* runtime.stopTask!({ providerThread: thread, taskId: "agent_9" });
      expect(fake.calls).toContainEqual({
        op: "sessions.stopThread",
        args: { sessionId: fake.session.id, threadId: "agent_9" },
      });
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const ENDED_AT = "2026-01-01T00:05:00.000Z";
  const liveAgent = (state: string, result: string | null = null) => ({
    id: "agent_1",
    kind: "subagent",
    parentThreadId: "main",
    description: "Look around",
    state,
    result,
    endedAt: state === "running" ? null : ENDED_AT,
  });

  const runBeforeRestart = (fake: ReturnType<typeof makeFakePaddock>) =>
    Effect.gen(function* () {
      const { runtime, collected, thread } = yield* openRuntime(fake);
      yield* runtime.startTurn(turnInput(thread));
      fake.deliver(
        ...userTurn(1),
        threadStarted("agent_1", {
          kind: "subagent",
          spawnedBy: "msg_spawn",
          description: "Look around",
        }),
        childTurn("agent_1", "trn_a").started,
      );
      yield* waitFor(() => subagents(collected).some((value) => value.status === "running"));
      return { record: subagents(collected).at(-1)!, roster: roster(collected)! };
    }).pipe(Effect.scoped);

  const attachAfterRestart = Effect.fnUntraced(function* (
    fake: ReturnType<typeof makeFakePaddock>,
    pendingBackgroundTasks: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
  ) {
    const adapter = yield* makeAdapter(fake);
    const runtime = yield* adapter.openSession({
      threadId: THREAD,
      providerSessionId: ProviderSessionId.make("provider-session-2"),
      modelSelection,
      runtimePolicy,
      initialNativeThreadId: fake.session.id,
    });
    const collected: Array<AdapterEvent> = [];
    yield* runtime.events.pipe(
      Stream.runForEach((value) => Effect.sync(() => void collected.push(value))),
      Effect.forkScoped,
    );
    const thread = yield* runtime.resumeThread({
      providerThread: { ...boundThread(fake.session.id), pendingBackgroundTasks },
      threadId: THREAD,
      modelSelection,
      runtimePolicy,
    });
    yield* Effect.promise(fake.settled);
    yield* waitFor(() =>
      ofType(collected, "provider_thread.updated").some((value) => value.sessionScoped === true),
    );
    return { runtime, thread, collected };
  });

  const nextTurn = { turnId: "trn_2" };
  const finishNextTurn = Effect.fnUntraced(function* (
    fake: ReturnType<typeof makeFakePaddock>,
    { runtime, thread, collected }: Effect.Success<ReturnType<typeof attachAfterRestart>>,
  ) {
    yield* runtime.startTurn(turnInput(thread, 2));
    fake.deliver(...userTurn(2, nextTurn), turnEnd(nextTurn));
    yield* waitFor(() => terminals(collected) === 1);
    return collected;
  });

  it.effect("settles a subagent that outlived a server restart with its real outcome", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      expect(before.roster).toEqual([
        expect.objectContaining({ kind: "subagent", taskId: "agent_1" }),
      ]);

      fake.session.live = { threads: [liveAgent("running")], tasks: [] };
      const { collected } = yield* attachAfterRestart(fake, before.roster);
      fake.session.live = { threads: [liveAgent("completed", "Found it.")], tasks: [] };
      fake.deliver(
        childTurn("agent_1", "trn_a").ended(),
        event(
          "session.thread.ended",
          { outcome: "completed" },
          { threadId: "agent_1", turnId: null },
        ),
      );
      yield* waitFor(() => ofType(collected, "native_subagent.ended").length > 0);
      yield* waitFor(() => roster(collected)?.length === 0);

      const ended = ofType(collected, "native_subagent.ended");
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({
        driver: PADDOCK_PROVIDER,
        threadId: THREAD,
        childThreadId: before.record.childThreadId,
        nativeTaskId: before.record.nativeTaskRef?.nativeId,
        status: "completed",
        result: "Found it.",
      });
      expect(DateTime.formatIso(ended[0]!.completedAt)).toBe(ENDED_AT);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("settles a listed subagent that ended while the server was down", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.deliver(childTurn("agent_1", "trn_a").ended("failed"));

      fake.session.live = { threads: [liveAgent("failed", "Gave up.")], tasks: [] };
      const collected = yield* finishNextTurn(fake, yield* attachAfterRestart(fake, before.roster));

      expect(ofType(collected, "native_subagent.ended")[0]).toMatchObject({
        childThreadId: before.record.childThreadId,
        nativeTaskId: "agent_1",
        status: "failed",
        result: "Gave up.",
      });
      expect(roster(collected)).toEqual([]);
      expect(ofType(collected, "background_work.lost")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const listedShell = {
    kind: "command" as const,
    taskId: "bash_3",
    command: "npm test",
    description: "Run the tests",
    runId: RunId.make("run-1"),
  };
  const shellStarted = event(
    "session.task.started",
    { taskId: "bash_3", kind: "shell", command: "npm test", description: "Run the tests" },
    { occurredAt: "2026-01-01T00:00:05.000Z" },
  );
  const shellItems = (collected: ReadonlyArray<AdapterEvent>) =>
    ofType(collected, "turn_item.updated")
      .map((value) => value.turnItem)
      .filter((item) => item.nativeItemRef?.nativeId === "bash_3");

  it.effect("keeps a subagent that outlived a restart running and reports nothing lost", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);

      fake.session.live = { threads: [liveAgent("running")], tasks: [] };
      const collected = yield* finishNextTurn(fake, yield* attachAfterRestart(fake, before.roster));

      expect(roster(collected)).toEqual([
        expect.objectContaining({
          kind: "subagent",
          taskId: "agent_1",
          childThreadId: before.record.childThreadId,
        }),
      ]);
      expect(ofType(collected, "native_subagent.ended")).toEqual([]);
      expect(ofType(collected, "background_work.lost")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports the listed work Paddock no longer runs and never saw end", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.deliver(shellStarted);

      fake.session.live = { threads: [], tasks: [] };
      const { runtime, thread, collected } = yield* attachAfterRestart(fake, [
        ...before.roster,
        listedShell,
      ]);
      yield* runtime.startTurn(turnInput(thread, 2));
      fake.deliver(...userTurn(2, nextTurn));
      yield* waitFor(() =>
        ofType(collected, "provider_turn.updated").some(
          (value) => value.providerTurn.status === "running",
        ),
      );
      expect(ofType(collected, "background_work.lost")).toEqual([]);

      fake.deliver(turnEnd(nextTurn));
      yield* waitFor(() => ofType(collected, "background_work.lost").length > 0);
      expect(collected.findIndex((value) => value.type === "background_work.lost")).toBeGreaterThan(
        collected.findIndex((value) => value.type === "turn.terminal"),
      );
      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({
          childThreadId: before.record.childThreadId,
          nativeTaskId: "agent_1",
          status: "cancelled",
        }),
      ]);
      const [shell] = shellItems(collected);
      expect(shell).toMatchObject({
        runId: "run-1",
        status: "cancelled",
        input: "npm test",
        title: "Run the tests",
      });
      expect(DateTime.formatIso(shell!.startedAt!)).toBe("2026-01-01T00:00:05.000Z");
      expect(roster(collected)).toEqual([]);
      expect(ofType(collected, "background_work.lost")).toEqual([
        {
          type: "background_work.lost",
          driver: PADDOCK_PROVIDER,
          threadId: THREAD,
          providerThreadId: ProviderThreadId.make("provider-thread-bound"),
          tasks: [...before.roster, listedShell],
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("settles listed work that ended by itself while detached without reporting it", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.deliver(
        shellStarted,
        childTurn("agent_1", "trn_a").ended(),
        event(
          "session.task.ended",
          { taskId: "bash_3", outcome: "failed", exitCode: 1, output: null },
          { occurredAt: ENDED_AT },
        ),
      );

      fake.session.live = { threads: [], tasks: [] };
      const collected = yield* finishNextTurn(
        fake,
        yield* attachAfterRestart(fake, [...before.roster, listedShell]),
      );

      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({ nativeTaskId: "agent_1", status: "completed" }),
      ]);
      const [shell] = shellItems(collected);
      expect(shell).toMatchObject({ status: "failed", exitCode: 1 });
      expect(DateTime.formatIso(shell!.completedAt!)).toBe(ENDED_AT);
      expect(roster(collected)).toEqual([]);
      expect(ofType(collected, "background_work.lost")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports listed work lost when the sandbox is not awake on attach", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.deliver(shellStarted);

      fake.session.live = null;
      fake.agent.sandbox = "sleeping";
      const collected = yield* finishNextTurn(
        fake,
        yield* attachAfterRestart(fake, [...before.roster, listedShell]),
      );
      yield* waitFor(() => ofType(collected, "background_work.lost").length > 0);

      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({ nativeTaskId: "agent_1", status: "cancelled" }),
      ]);
      expect(shellItems(collected)[0]).toMatchObject({ status: "cancelled" });
      expect(roster(collected)).toEqual([]);
      expect(ofType(collected, "background_work.lost")[0]?.tasks).toEqual([
        ...before.roster,
        listedShell,
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports nothing lost when Paddock cannot list the live work", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);

      fake.session.live = { threads: null, tasks: null };
      const collected = yield* finishNextTurn(
        fake,
        yield* attachAfterRestart(fake, [...before.roster, listedShell]),
      );

      expect(ofType(collected, "native_subagent.ended")).toEqual([]);
      expect(shellItems(collected)).toEqual([]);
      expect(ofType(collected, "background_work.lost")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("settles listed work from its logged end when Paddock cannot list it on attach", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.deliver(
        shellStarted,
        childTurn("agent_1", "trn_a").ended(),
        event(
          "session.thread.ended",
          { outcome: "completed" },
          { threadId: "agent_1", turnId: null },
        ),
        event(
          "session.task.ended",
          { taskId: "bash_3", outcome: "failed", exitCode: 1, output: null },
          { occurredAt: ENDED_AT },
        ),
      );

      fake.session.live = { threads: null, tasks: null };
      const { collected } = yield* attachAfterRestart(fake, [...before.roster, listedShell]);

      expect(roster(collected)).toEqual([]);
      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({ nativeTaskId: "agent_1", status: "completed" }),
      ]);
      const shell = shellItems(collected).at(-1);
      expect(shell).toMatchObject({ runId: "run-1", status: "failed", exitCode: 1 });
      expect(DateTime.formatIso(shell!.completedAt!)).toBe(ENDED_AT);
      expect(ofType(collected, "background_work.lost")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const keptRoster = (childThreadId: unknown) => [
    expect.objectContaining({ kind: "command", taskId: "bash_3", command: "npm test" }),
    expect.objectContaining({ kind: "subagent", taskId: "agent_1", childThreadId }),
  ];

  it.effect("keeps listed work when Paddock cannot list it on attach and settles it later", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.deliver(shellStarted);

      fake.session.live = { threads: null, tasks: null };
      const { collected } = yield* attachAfterRestart(fake, [...before.roster, listedShell]);
      expect(roster(collected)).toEqual(keptRoster(before.record.childThreadId));

      fake.session.live = {
        threads: [liveAgent("completed", "Found it.")],
        tasks: [
          {
            id: "bash_3",
            threadId: "main",
            kind: "shell",
            command: "npm test",
            description: "Run the tests",
            state: "failed",
            exitCode: 1,
            startedAt: "2026-01-01T00:00:05.000Z",
            endedAt: ENDED_AT,
            output: { text: "boom\n", totalBytes: 5, truncated: false },
          },
        ],
      };
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => roster(collected)?.length === 0);

      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({
          childThreadId: before.record.childThreadId,
          nativeTaskId: "agent_1",
          status: "completed",
          result: "Found it.",
        }),
      ]);
      const shell = shellItems(collected).at(-1);
      expect(shell).toMatchObject({
        runId: "run-1",
        status: "failed",
        exitCode: 1,
        output: "boom\n",
        input: "npm test",
        title: "Run the tests",
      });
      expect(DateTime.formatIso(shell!.startedAt!)).toBe("2026-01-01T00:00:05.000Z");
      expect(DateTime.formatIso(shell!.completedAt!)).toBe(ENDED_AT);
      expect(ofType(collected, "background_work.lost")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps listed work when the awake sandbox has no live view on attach", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.deliver(shellStarted);

      fake.session.live = null;
      const { collected } = yield* attachAfterRestart(fake, [...before.roster, listedShell]);
      expect(roster(collected)).toEqual(keptRoster(before.record.childThreadId));

      const reads = () => fake.calls.filter((call) => call.op === "sessions.get").length;
      fake.session.live = { threads: [], tasks: [] };
      const first = reads();
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => reads() > first);
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => roster(collected)?.length === 0);
      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({ nativeTaskId: "agent_1", status: "cancelled" }),
      ]);
      expect(shellItems(collected).at(-1)).toMatchObject({ status: "cancelled" });
      expect(ofType(collected, "background_work.lost")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a subagent that outlived a restart again when it starts a new turn", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);

      fake.session.live = { threads: [liveAgent("running")], tasks: [] };
      const { collected } = yield* attachAfterRestart(fake, before.roster);
      const listsAgent = () => roster(collected)?.some((entry) => entry.taskId === "agent_1");
      expect(listsAgent()).toBe(true);

      fake.session.live = { threads: [liveAgent("idle", "First pass.")], tasks: [] };
      fake.deliver(childTurn("agent_1", "trn_a").ended());
      yield* waitFor(() => ofType(collected, "native_subagent.ended").length === 1);
      yield* waitFor(() => roster(collected)?.length === 0);

      fake.session.live = { threads: [liveAgent("running")], tasks: [] };
      fake.deliver(
        replayed(childTurn("agent_1", "trn_a").started),
        replayed(childTurn("agent_1", "trn_a").ended()),
        childTurn("agent_1", "trn_b").started,
      );
      yield* waitFor(() => listsAgent() === true);
      expect(roster(collected)).toEqual([
        expect.objectContaining({
          kind: "subagent",
          taskId: "agent_1",
          childThreadId: before.record.childThreadId,
        }),
      ]);
      expect(ofType(collected, "native_subagent.resumed")).toEqual([
        {
          type: "native_subagent.resumed",
          driver: PADDOCK_PROVIDER,
          threadId: THREAD,
          childThreadId: before.record.childThreadId,
          nativeTaskId: "agent_1",
        },
      ]);

      fake.session.live = { threads: [liveAgent("idle", "Found it.")], tasks: [] };
      fake.deliver(childTurn("agent_1", "trn_b").ended());
      yield* waitFor(() => ofType(collected, "native_subagent.ended").length === 2);
      yield* waitFor(() => roster(collected)?.length === 0);
      yield* TestClock.adjust("2 seconds");
      yield* Effect.promise(fake.settled);
      expect(ofType(collected, "native_subagent.ended")).toHaveLength(2);
      expect(ofType(collected, "native_subagent.ended")[1]).toMatchObject({
        childThreadId: before.record.childThreadId,
        nativeTaskId: "agent_1",
        status: "completed",
        result: "Found it.",
      });
      expect(ofType(collected, "background_work.lost")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a restored subagent running through replayed ends of its earlier turns", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.session.live = { threads: [liveAgent("running")], tasks: [] };
      const { collected } = yield* attachAfterRestart(fake, before.roster);

      fake.deliver(
        replayed(childTurn("agent_1", "trn_a").ended()),
        replayed(
          event(
            "session.thread.ended",
            { outcome: "completed" },
            { threadId: "agent_1", turnId: null },
          ),
        ),
      );
      yield* Effect.promise(fake.settled);
      yield* settleForks;
      expect(ofType(collected, "native_subagent.ended")).toEqual([]);
      expect(roster(collected)).toEqual([
        expect.objectContaining({ kind: "subagent", taskId: "agent_1" }),
      ]);

      fake.session.live = { threads: [liveAgent("idle", "Found it.")], tasks: [] };
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => ofType(collected, "native_subagent.ended").length === 1);
      expect(ofType(collected, "native_subagent.ended")[0]).toMatchObject({
        nativeTaskId: "agent_1",
        status: "completed",
        result: "Found it.",
      });
      expect(roster(collected)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a restored subagent's next turn when it starts right after the last ended", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.session.live = { threads: [liveAgent("running")], tasks: [] };
      const { collected } = yield* attachAfterRestart(fake, before.roster);

      fake.session.live = { threads: [liveAgent("idle", "First pass.")], tasks: [] };
      fake.deliver(childTurn("agent_1", "trn_a").ended(), childTurn("agent_1", "trn_b").started);
      yield* Effect.promise(fake.settled);
      yield* settleForks;
      expect(ofType(collected, "native_subagent.ended")).toEqual([]);
      expect(roster(collected)).toEqual([
        expect.objectContaining({ kind: "subagent", taskId: "agent_1" }),
      ]);

      fake.session.live = { threads: [liveAgent("idle", "Found it.")], tasks: [] };
      fake.deliver(childTurn("agent_1", "trn_b").ended());
      yield* waitFor(() => ofType(collected, "native_subagent.ended").length > 0);
      yield* settleForks;
      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({ nativeTaskId: "agent_1", result: "Found it." }),
      ]);
      expect(roster(collected)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("settles a restored subagent once when the live view shows it idle", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.session.live = { threads: [liveAgent("running")], tasks: [] };
      const { collected } = yield* attachAfterRestart(fake, before.roster);

      fake.session.live = { threads: [liveAgent("idle", "Found it.")], tasks: [] };
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => ofType(collected, "native_subagent.ended").length === 1);
      yield* TestClock.adjust("2 seconds");
      yield* Effect.promise(fake.settled);
      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({
          nativeTaskId: "agent_1",
          status: "completed",
          result: "Found it.",
        }),
      ]);
      expect(roster(collected)).toEqual([]);
      expect(ofType(collected, "background_work.lost")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("settles a restored subagent once when the live view no longer lists it", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const before = yield* runBeforeRestart(fake);
      fake.session.live = { threads: [liveAgent("running")], tasks: [] };
      const { collected } = yield* attachAfterRestart(fake, before.roster);

      fake.session.live = { threads: [], tasks: [] };
      yield* TestClock.adjust("2 seconds");
      yield* Effect.promise(fake.settled);
      yield* TestClock.adjust("2 seconds");
      yield* waitFor(() => ofType(collected, "native_subagent.ended").length === 1);
      yield* TestClock.adjust("2 seconds");
      yield* Effect.promise(fake.settled);
      expect(ofType(collected, "native_subagent.ended")).toEqual([
        expect.objectContaining({ nativeTaskId: "agent_1", status: "cancelled", result: null }),
      ]);
      expect(roster(collected)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "shows a top-level thread it never knew when it starts a turn, but not a nested one",
    () =>
      Effect.gen(function* () {
        const fake = makeFakePaddock();
        const before = yield* runBeforeRestart(fake);
        fake.session.live = { threads: [liveAgent("running")], tasks: [] };
        const { collected } = yield* attachAfterRestart(fake, before.roster);
        const listed = () => roster(collected)?.map((entry) => entry.taskId);
        expect(listed()).toEqual(["agent_1"]);

        fake.session.live = {
          threads: [
            liveAgent("running"),
            { ...liveAgent("running"), id: "agent_7", description: "Check the logs" },
            { ...liveAgent("running"), id: "agent_8", parentThreadId: "agent_7" },
          ],
          tasks: [],
        };
        fake.deliver(childTurn("agent_8", "trn_y").started, childTurn("agent_7", "trn_x").started);
        yield* waitFor(() => listed()?.length === 2);
        expect(roster(collected)?.[1]).toEqual({
          kind: "subagent",
          taskId: "agent_7",
          description: "Check the logs",
        });

        fake.session.live = {
          threads: [
            liveAgent("running"),
            { ...liveAgent("idle"), id: "agent_7" },
            { ...liveAgent("running"), id: "agent_8", parentThreadId: "agent_7" },
          ],
          tasks: [],
        };
        fake.deliver(childTurn("agent_8", "trn_y").ended(), childTurn("agent_7", "trn_x").ended());
        yield* waitFor(() => ofType(collected, "native_subagent.ended").length === 1);
        yield* waitFor(() => listed()?.length === 1);
        expect(listed()).toEqual(["agent_1"]);
        expect(ofType(collected, "native_subagent.ended")[0]).toMatchObject({
          nativeTaskId: "agent_7",
        });
        expect(
          ofType(collected, "provider_thread.updated").flatMap(
            (value) => value.providerThread.pendingBackgroundTasks ?? [],
          ),
        ).not.toContainEqual(expect.objectContaining({ taskId: "agent_8" }));
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "creates the session in the chosen permission mode and switches it while a turn runs",
    () =>
      Effect.gen(function* () {
        const fake = makeFakePaddock();
        const { runtime, thread } = yield* openRuntime(fake);
        const create = fake.calls.find((call) => call.op === "sessions.create")?.args as {
          request: { config: { permissionMode: string } };
        };
        expect(create.request.config.permissionMode).toBe("bypass");
        const updates = () =>
          fake.calls
            .filter((call) => call.op === "sessions.updateConfig")
            .map((call) => (call.args as { request: unknown }).request);

        yield* runtime.startTurn(turnInput(thread));
        expect(updates()).toEqual([]);

        yield* runtime.applyRuntimeMode!({ providerThread: thread, runtimeMode: "auto" });
        yield* runtime.applyRuntimeMode!({ providerThread: thread, runtimeMode: "auto" });
        yield* runtime.applyRuntimeMode!({
          providerThread: thread,
          runtimeMode: "auto-accept-edits",
        });
        expect(updates()).toEqual([
          { changes: { permissionMode: "auto" } },
          { changes: { permissionMode: "workspace" } },
        ]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends the chosen permission mode on the first turn of a bound session", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      fake.session.config.permissionMode = "workspace";
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: fake.session.id,
      });
      const thread = yield* runtime.resumeThread({
        providerThread: boundThread(fake.session.id),
        threadId: THREAD,
        modelSelection,
        runtimePolicy,
        importedNativeSession: true,
      });

      yield* runtime.startTurn(turnInput(thread));
      expect(fake.calls).toContainEqual({
        op: "sessions.updateConfig",
        args: { sessionId: fake.session.id, request: { changes: { permissionMode: "bypass" } } },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("runs Pi in bypass whatever mode the thread asks for", () =>
    Effect.gen(function* () {
      const fake = makeFakePaddock();
      const adapter = yield* makeAdapter(fake, "pi");
      const autoPolicy = { ...runtimePolicy, runtimeMode: "auto" } as const;
      const runtime = yield* adapter.openSession({
        threadId: THREAD,
        providerSessionId: ProviderSessionId.make("provider-session-1"),
        modelSelection,
        runtimePolicy: autoPolicy,
      });
      const thread = yield* runtime.ensureThread({
        threadId: THREAD,
        modelSelection,
        runtimePolicy: autoPolicy,
      });
      const create = fake.calls.find((call) => call.op === "sessions.create")?.args as {
        request: { harness: string; config: { permissionMode: string } };
      };
      expect(create.request).toMatchObject({ harness: "pi", config: { permissionMode: "bypass" } });

      yield* runtime.applyRuntimeMode!({
        providerThread: thread,
        runtimeMode: "auto-accept-edits",
      });
      expect(fake.calls.some((call) => call.op === "sessions.updateConfig")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
