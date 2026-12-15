import type { SessionSnapshot, Task, Thread, TurnHead } from "@paddockai/client";
import {
  EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { paddockThreadShell } from "../paddockSessions.ts";
import recorded from "../paddockTimeline.test-fixture.json" with { type: "json" };
import {
  paddockSubagentFacts,
  type PaddockTimelineCache,
  type PaddockTimelineNode,
  paddockVisibleTurnItems,
} from "../paddockTimeline.ts";
import type { EnvironmentListState } from "../state/connections.ts";
import { threadKey } from "../state/entities.ts";
import { createEnvironmentThreadDetailAtoms } from "../state/threadDetail.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "../state/threadState.ts";
import {
  createPaddockThreadFacts,
  type PaddockThreadFacts,
  type PaddockThreadTimelineFacts,
  paddockThreadState,
} from "./threadFacts.ts";

/** A claude-code session recorded from a local Paddock: a todo list, tools, a subagent, a background task. */
const session = recorded as unknown as SessionSnapshot;
const [recordedTurn] = session.turns;
const AGENT = EnvironmentId.make(session.agentId);
const shell = paddockThreadShell(session);
const ref: ScopedThreadRef = { environmentId: AGENT, threadId: shell.id };

const noMore = async () => {};

function recordedTimeline(cache: PaddockTimelineCache): PaddockThreadTimelineFacts {
  const nodes: PaddockTimelineNode[] = session.turns.map(({ items, ...turn }) => ({
    kind: "turn",
    turn,
    entries: [...items]
      .sort((a, b) => a.position.localeCompare(b.position))
      .map((item) => ({ kind: "item", item })),
  }));
  const input = {
    sessionId: session.id,
    harness: session.harness,
    nodes,
    threads: new Map(session.threads.map((thread) => [thread.id, thread])),
    tasks: new Map(session.tasks.map((task) => [task.id, task])),
  };
  return {
    nodes,
    visibleTurnItems: paddockVisibleTurnItems(input, cache),
    threads: input.threads,
    subagents: paddockSubagentFacts(input),
    tasks: session.tasks,
    openTurnId: null,
    loading: false,
    hasMore: false,
    loadingMore: false,
    error: null,
    loadMore: noMore,
  };
}

function turn(id: string, index: number, state: "completed" | "stopped" | "running"): TurnHead {
  return {
    ...recordedTurn!,
    id,
    index,
    state,
    reason: null,
    endedAt: state === "running" ? null : recordedTurn!.endedAt,
  };
}

function row(fields: Record<string, unknown>): OrchestrationV2ProjectedTurnItem {
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: shell.id,
    sourceItemId: fields.id,
    item: {
      threadId: shell.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: shell.createdAt,
      completedAt: shell.createdAt,
      updatedAt: shell.createdAt,
      ...fields,
    },
  } as unknown as OrchestrationV2ProjectedTurnItem;
}

const child = { ...session.threads[1]!, model: "haiku", agentType: "Explore" } as Thread;

const paged: PaddockThreadFacts = {
  shell,
  nodes: [
    { kind: "turn", turn: turn("trn_7", 7, "completed"), entries: [] },
    { kind: "turn", turn: turn("trn_8", 8, "stopped"), entries: [] },
    { kind: "turn", turn: turn("trn_9", 9, "running"), entries: [] },
  ],
  visibleTurnItems: [
    row({ id: "u7", type: "user_message", runId: "trn_7", messageId: "msg_7", text: "seven" }),
    row({
      id: "a7",
      type: "subagent",
      runId: "trn_7",
      status: "running",
      completedAt: null,
      subagentId: child.id,
      origin: "provider_native",
      driver: "paddock",
      providerInstanceId: "claude-code",
      childThreadId: `${shell.id}~${child.id}`,
      prompt: "look",
      result: null,
    }),
    row({
      id: "p7",
      type: "todo_list",
      runId: "trn_7",
      planId: "p7",
      steps: [{ id: "s1", text: "step", status: "completed" }],
    }),
    row({ id: "u8", type: "user_message", runId: "trn_8", messageId: "msg_8", text: "eight" }),
    row({ id: "u9", type: "user_message", runId: "trn_9", messageId: "msg_9", text: "nine" }),
    row({ id: "q", type: "user_message", runId: null, messageId: "msg_q", status: "pending" }),
  ],
  threads: new Map([[child.id, child]]),
  subagents: new Map([
    [child.id, { agentType: "Explore", model: "haiku", requestedModel: "opus" }],
  ]),
  tasks: [{ id: "task_1", threadId: child.id, state: "running" } as Task],
  openTurnId: "trn_9",
  loading: false,
  hasMore: true,
  loadingMore: false,
  error: null,
  loadMore: noMore,
};

function agents(...ids: ReadonlyArray<EnvironmentId>) {
  return Atom.make<EnvironmentListState>({
    isReady: true,
    entries: new Map(ids.map((id) => [id, { enabled: true }])),
  });
}

function harness() {
  const facts = createPaddockThreadFacts({
    directory: { agentListAtom: agents(AGENT) },
    label: "test",
  });
  const routed = Atom.family((key: string) => {
    const [environmentId, threadId] = key.split("|") as [EnvironmentId, ThreadId];
    return Atom.make((get) =>
      AsyncResult.success(
        get(facts.stateAtom(environmentId, threadId)) ?? EMPTY_ENVIRONMENT_THREAD_STATE,
      ),
    );
  });
  const details = createEnvironmentThreadDetailAtoms((environmentId, threadId) =>
    routed(`${environmentId}|${threadId}`),
  );
  return { facts, details, registry: AtomRegistry.make() };
}

describe("paddockThreadState", () => {
  it("projects the open thread's rows, its turns as runs, todo lists and subagents", () => {
    const state = paddockThreadState(paged, null);
    const projection = Option.getOrThrow(state.data);
    expect(state.status).toBe("live");
    expect(state.history.hasMoreHistory).toBe(true);
    expect(projection.thread.title).toBe(shell.title);
    expect(projection.visibleTurnItems).toHaveLength(6);
    expect(
      projection.runs.map((run) => [
        run.id,
        run.ordinal,
        run.userMessageId,
        run.status,
        run.completedAt === null,
      ]),
    ).toEqual([
      ["trn_7", 7, "msg_7", "completed", false],
      ["trn_8", 8, "msg_8", "interrupted", false],
      ["trn_9", 9, "msg_9", "running", true],
    ]);
    expect(projection.plans).toMatchObject([
      { kind: "todo_list", runId: "trn_7", status: "active", steps: [{ text: "step" }] },
    ]);
    expect(projection.subagents).toMatchObject([
      {
        id: child.id,
        runId: "trn_7",
        model: "haiku",
        modelSelection: { instanceId: "claude-code", model: "opus" },
        agentType: "Explore",
        status: "running",
      },
    ]);
  });

  it("carries no requested model when the subagent ran on the model it was asked for", () => {
    const state = paddockThreadState(
      {
        ...paged,
        subagents: new Map([
          [child.id, { agentType: "Explore", model: "haiku", requestedModel: null }],
        ]),
      },
      null,
    );
    expect(Option.getOrThrow(state.data).subagents[0]?.modelSelection).toBeUndefined();
  });

  it("keeps an unchanged thread's state through rebuilt rows of the recorded session", () => {
    const cache: PaddockTimelineCache = new WeakMap();
    const first = paddockThreadState({ shell, ...recordedTimeline(cache) }, null);
    const again = recordedTimeline(cache);
    const rebuilt = again.visibleTurnItems.filter(
      (next, index) => next !== Option.getOrThrow(first.data).visibleTurnItems[index],
    );
    expect(rebuilt.map(({ item }) => item.type)).toEqual(
      expect.arrayContaining(["subagent", "command_execution"]),
    );
    expect(paddockThreadState({ shell, ...again }, first)).toBe(first);

    const changed = paddockThreadState({ shell, ...again, hasMore: true }, first);
    expect(changed).not.toBe(first);
    expect(changed.data).toBe(first.data);
  });

  it("keeps each unchanged part when one row changes", () => {
    const first = paddockThreadState(paged, null);
    const before = Option.getOrThrow(first.data);
    const [, , , u8, u9, queued] = paged.visibleTurnItems;
    const next = Option.getOrThrow(
      paddockThreadState(
        {
          ...paged,
          visibleTurnItems: [
            ...paged.visibleTurnItems.slice(0, 5),
            { ...queued!, item: { ...queued!.item, status: "failed" } },
          ],
        },
        first,
      ).data,
    );
    expect(next).not.toBe(before);
    expect(next.runs).toBe(before.runs);
    expect(next.plans).toBe(before.plans);
    expect(next.subagents).toBe(before.subagents);
    expect(next.thread).toBe(before.thread);
    expect(next.visibleTurnItems[3]).toBe(u8);
    expect(next.visibleTurnItems[4]).toBe(u9);
  });
});

describe("createPaddockThreadFacts", () => {
  it("answers an agent's thread only while a view has it open and loaded", () => {
    const h = harness();
    const state = h.facts.stateAtom(AGENT, shell.id);
    expect(h.registry.get(h.facts.stateAtom(EnvironmentId.make("t3"), shell.id))).toBeNull();
    expect(h.registry.get(state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    const view = h.facts.owner(h.registry);
    view.publish(AGENT, shell, { ...paged, loading: true });
    expect(h.registry.get(state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    view.publish(AGENT, shell, paged);
    expect(Option.getOrThrow(h.registry.get(state)!.data).runs).toHaveLength(3);
    view.release();
    expect(h.registry.get(state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
  });

  it("keeps a thread open in two views until both leave, reading the one opened last", () => {
    const h = harness();
    const state = h.facts.stateAtom(AGENT, shell.id);
    const unmount = h.registry.mount(state);
    const lower = h.facts.owner(h.registry);
    const upper = h.facts.owner(h.registry);
    lower.publish(AGENT, shell, paged);
    upper.publish(AGENT, shell, { ...paged, hasMore: false });
    expect(h.registry.get(state)!.history.hasMoreHistory).toBe(false);
    lower.publish(AGENT, shell, { ...paged, error: "lower" });
    expect(Option.getOrNull(h.registry.get(state)!.error)).toBeNull();
    upper.release();
    expect(Option.getOrNull(h.registry.get(state)!.error)).toBe("lower");
    lower.release();
    expect(h.registry.get(state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    unmount();
  });

  it("publishes a view's facts only when they change", () => {
    const h = harness();
    const factsAtom = h.facts.factsAtom(threadKey(ref));
    const view = h.facts.owner(h.registry);
    const timeline = recordedTimeline(new WeakMap());
    view.publish(AGENT, shell, timeline);
    const first = h.registry.get(factsAtom);
    view.publish(AGENT, paddockThreadShell(session), {
      ...timeline,
      visibleTurnItems: timeline.visibleTurnItems.map((row) => ({ ...row, item: { ...row.item } })),
      subagents: new Map(timeline.subagents),
      tasks: [...timeline.tasks],
    });
    expect(h.registry.get(factsAtom)).toBe(first);
    const [subagent] = timeline.subagents.keys();
    view.publish(AGENT, shell, {
      ...timeline,
      subagents: new Map([
        [subagent!, { agentType: "Explore", model: "haiku", requestedModel: "sonnet" }],
      ]),
    });
    expect(h.registry.get(factsAtom)?.subagents.get(subagent!)?.requestedModel).toBe("sonnet");
    const ended = { ...timeline.tasks[0]!, state: "completed" } as Task;
    view.publish(AGENT, shell, { ...timeline, tasks: [ended] });
    expect(h.registry.get(factsAtom)?.tasks).toEqual([ended]);
    view.release();
    expect(h.registry.get(factsAtom)).toBeNull();
  });

  it("does not notify structure readers when a view publishes the same timeline again", () => {
    const h = harness();
    const cache: PaddockTimelineCache = new WeakMap();
    const view = h.facts.owner(h.registry);
    const heard = { quiet: 0, visible: 0, subagents: 0, history: 0 };
    const unsubscribe = [
      h.registry.subscribe(h.details.quietThreadAtom(ref), () => (heard.quiet += 1)),
      h.registry.subscribe(h.details.quietVisibleTurnItemsAtom(ref), () => (heard.visible += 1)),
      h.registry.subscribe(h.details.turnSubagentsAtom(ref), () => (heard.subagents += 1)),
      h.registry.subscribe(h.details.historyAtom(ref), () => (heard.history += 1)),
    ];
    view.publish(AGENT, shell, recordedTimeline(cache));
    expect(h.registry.get(h.details.turnSubagentsAtom(ref))?.subagents).toHaveLength(1);
    const first = { ...heard };
    view.publish(AGENT, shell, recordedTimeline(cache));
    view.publish(AGENT, paddockThreadShell(session), recordedTimeline(cache));
    expect(heard).toEqual(first);
    unsubscribe.forEach((stop) => stop());
    view.release();
  });

  it("pages an open agent thread through its timeline", async () => {
    const h = harness();
    let loaded = 0;
    const view = h.facts.owner(h.registry);
    expect(h.facts.loadEarlier(h.registry, EnvironmentId.make("t3"), shell.id)).toBeNull();
    await expect(h.facts.loadEarlier(h.registry, AGENT, shell.id)).resolves.toEqual({
      _tag: "noop",
    });
    view.publish(AGENT, shell, {
      ...paged,
      loadMore: async () => {
        loaded += 1;
      },
    });
    await expect(h.facts.loadEarlier(h.registry, AGENT, shell.id)).resolves.toEqual({
      _tag: "loaded",
    });
    expect(loaded).toBe(1);
    view.publish(AGENT, shell, { ...paged, hasMore: false });
    await expect(h.facts.loadEarlier(h.registry, AGENT, shell.id)).resolves.toEqual({
      _tag: "noop",
    });
    view.release();
  });
});
