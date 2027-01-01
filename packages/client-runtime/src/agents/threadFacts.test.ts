import type {
  AssistantTextMessage,
  Item,
  Session,
  SessionSnapshot,
  Task,
  Thread,
  TurnHead,
} from "@paddockai/client";
import type { Entry } from "@paddockai/react";
import {
  EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { describe, expect, it, vi } from "vite-plus/test";

import { paddockThreadShell } from "../paddockSessions.ts";
import recorded from "../paddockTimeline.test-fixture.json" with { type: "json" };
import { PaddockTimelineSink, type PaddockTimelineView } from "../paddockTimeline.ts";
import type { EnvironmentListState } from "../state/connections.ts";
import { threadKey } from "../state/entities.ts";
import { createEnvironmentThreadDetailAtoms } from "../state/threadDetail.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "../state/threadState.ts";
import {
  createPaddockThreadFacts,
  type PaddockThreadFacts,
  paddockThreadState,
} from "./threadFacts.ts";

/** A claude-code session recorded from a local Paddock: a todo list, tools, a subagent, a background task. */
const recordedSession = recorded as unknown as SessionSnapshot;
const session = recordedSession as unknown as Session;
const [recordedTurn] = recordedSession.turns;
const { items: recordedItems, ...recordedHead } = recordedTurn!;
const AGENT = EnvironmentId.make(session.agentId);
const THREAD = ThreadId.make(session.id);
const ref: ScopedThreadRef = { environmentId: AGENT, threadId: THREAD };
const shell = paddockThreadShell(session);
const NO_PULL_REQUESTS: ReadonlyArray<never> = [];
const noShell = { liveModel: null, pullRequestStatuses: NO_PULL_REQUESTS } as const;
const noMore = async () => {};

/** The recorded turn repeated `count` times, as the SDK hooks publish it to the sink. */
/** A turn's last reply once another delta has arrived. */
function grownReply(items: ReadonlyArray<Item>): Item {
  const reply = items.findLast((item) => item.message?.kind === "assistant.text")!;
  const { text } = reply.message as AssistantTextMessage;
  return { ...reply, message: { ...reply.message, text: `${text}!` } } as Item;
}

function recordedTimeline(count: number) {
  const sink = new PaddockTimelineSink();
  const turns = Array.from({ length: count }, (_, index) => {
    const id = `${recordedHead.id}_${index}`;
    const items = [...recordedItems]
      .sort((a, b) => a.position.localeCompare(b.position))
      .map((item) => ({ ...item, id: `${item.id}_${index}`, turnId: id }) as Item);
    return { head: { ...recordedHead, id, index: index + 1 } as TurnHead, items };
  });
  const threads = new Map(recordedSession.threads.map((thread) => [thread.id, thread]));
  for (const { head, items } of turns) {
    for (const item of items) sink.setItem(item.id, item);
    sink.setTurn(
      head.id,
      head,
      items.map((item): Entry => ({ kind: "item", id: item.id })),
    );
  }
  const entries = turns.map(({ head }): Entry => ({ kind: "turn", id: head.id }));
  let loadMore: () => Promise<void> = noMore;
  const view = (edit: Partial<PaddockTimelineView> = {}): PaddockTimelineView => ({
    session,
    threadId: "main",
    entries,
    threads,
    tasks: recordedSession.tasks,
    openTurnId: null,
    loading: false,
    hasMore: false,
    loadingMore: false,
    error: null,
    loadMore,
    resolve: mFallback,
    locale: "en",
    ...edit,
  });
  sink.setView(view());
  return {
    sink,
    turns,
    setView: (edit: Partial<PaddockTimelineView> = {}) => sink.setView(view(edit)),
    onLoadMore: (load: () => Promise<void>) => {
      loadMore = load;
      sink.setView(view());
    },
  };
}

function turn(id: string, index: number, state: "completed" | "stopped" | "running"): TurnHead {
  return {
    ...recordedHead,
    id,
    index,
    state,
    reason: null,
    endedAt: state === "running" ? null : recordedHead.endedAt,
  } as TurnHead;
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

const child = { ...recordedSession.threads[1]!, model: "haiku", agentType: "Explore" } as Thread;

const pagedTurns = [
  turn("trn_7", 7, "completed"),
  turn("trn_8", 8, "stopped"),
  turn("trn_9", 9, "running"),
] as const;

const pagedRows = {
  trn_7: [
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
  ],
  trn_8: [
    row({ id: "u8", type: "user_message", runId: "trn_8", messageId: "msg_8", text: "eight" }),
  ],
  trn_9: [
    row({ id: "u9", type: "user_message", runId: "trn_9", messageId: "msg_9", text: "nine" }),
  ],
  queued: [
    row({ id: "q", type: "user_message", runId: null, messageId: "msg_q", status: "pending" }),
  ],
};

const pagedSegments = [
  { turn: pagedTurns[0], rows: pagedRows.trn_7 },
  { turn: pagedTurns[1], rows: pagedRows.trn_8 },
  { turn: pagedTurns[2], rows: pagedRows.trn_9 },
  { turn: null, rows: pagedRows.queued },
];

const paged: PaddockThreadFacts = {
  session,
  threadId: "main",
  shell,
  nodes: pagedTurns.map((head) => ({ kind: "turn" as const, turn: head, entries: [] })),
  visibleTurnItems: pagedSegments.flatMap((segment) => segment.rows),
  segments: pagedSegments,
  runWorkMs: new Map(),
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
  resolve: mFallback,
  locale: "en",
};

function harness() {
  const facts = createPaddockThreadFacts({
    directory: {
      agentListAtom: Atom.make<EnvironmentListState>({
        isReady: true,
        entries: new Map([[AGENT, { enabled: true }]]),
      }),
    },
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
  const registry = AtomRegistry.make();
  const state = facts.stateAtom(AGENT, THREAD);
  return {
    facts,
    details,
    registry,
    state,
    projection: () => Option.getOrThrow(registry.get(state)!.data),
  };
}

describe("paddockThreadState", () => {
  it("projects the open thread's rows, its turns as runs, todo lists and subagents", () => {
    const state = paddockThreadState(paged, null);
    const projection = Option.getOrThrow(state.data);
    expect(state.status).toBe("live");
    expect(state.history).toMatchObject({ hasMoreHistory: true, historyCursor: "trn_7" });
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

  it("keeps an unchanged thread's state, and every part one changed row does not touch", () => {
    const first = paddockThreadState(paged, null);
    expect(paddockThreadState({ ...paged }, first)).toBe(first);
    const before = Option.getOrThrow(first.data);
    const [, , , u8, u9, queued] = paged.visibleTurnItems;
    const segments = [
      ...pagedSegments.slice(0, 3),
      { turn: null, rows: [{ ...queued!, item: { ...queued!.item, status: "failed" } }] },
    ] as PaddockThreadFacts["segments"];
    const next = Option.getOrThrow(
      paddockThreadState(
        { ...paged, visibleTurnItems: segments.flatMap((segment) => segment.rows), segments },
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
  it("answers an agent's thread only while a view has its main thread open and loaded", () => {
    const h = harness();
    const timeline = recordedTimeline(1);
    expect(h.registry.get(h.facts.stateAtom(EnvironmentId.make("t3"), THREAD))).toBeNull();
    expect(h.registry.get(h.state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    const view = h.facts.owner(h.registry);
    timeline.setView({ loading: true });
    view.publish(timeline.sink.snapshot(), noShell);
    expect(h.registry.get(h.state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    timeline.setView();
    view.publish(timeline.sink.snapshot(), noShell);
    expect(h.projection().runs).toHaveLength(1);
    timeline.setView({ threadId: "a1593bb7e12ef3d3a" });
    view.publish(timeline.sink.snapshot(), noShell);
    expect(h.registry.get(h.state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    timeline.setView({ session: null });
    view.publish(timeline.sink.snapshot(), noShell);
    expect(h.registry.get(h.state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    timeline.setView();
    view.publish(timeline.sink.snapshot(), noShell);
    view.release();
    expect(h.registry.get(h.state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
  });

  it("publishes a child thread's view under that child thread, with its own shell", () => {
    const h = harness();
    const timeline = recordedTimeline(1);
    const childThread = recordedSession.threads[1]!;
    const childId = ThreadId.make(`${session.id}~${childThread.id}`);
    const view = h.facts.owner(h.registry);
    timeline.setView({ threadId: childThread.id });
    view.publish(timeline.sink.snapshot(), { thread: childThread });
    expect(h.registry.get(h.state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    const state = h.registry.get(h.facts.stateAtom(AGENT, childId));
    const projection = Option.getOrThrow(state!.data);
    expect(projection.thread).toMatchObject({ id: childId });
    expect(projection.visibleTurnItems.length).toBeGreaterThan(0);
    view.publish(timeline.sink.snapshot(), noShell);
    expect(h.registry.get(h.facts.stateAtom(AGENT, childId))).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    view.release();
  });

  it("keeps a thread open in two views until both leave, reading the one opened last", () => {
    const h = harness();
    const unmount = h.registry.mount(h.state);
    const [lower, upper] = [recordedTimeline(1), recordedTimeline(1)];
    const [lowerView, upperView] = [h.facts.owner(h.registry), h.facts.owner(h.registry)];
    lowerView.publish(lower.sink.snapshot(), noShell);
    upper.setView({ hasMore: true });
    upperView.publish(upper.sink.snapshot(), noShell);
    expect(h.registry.get(h.state)!.history.hasMoreHistory).toBe(true);
    lower.setView({ error: "lower" });
    lowerView.publish(lower.sink.snapshot(), noShell);
    expect(Option.getOrNull(h.registry.get(h.state)!.error)).toBeNull();
    upperView.release();
    expect(Option.getOrNull(h.registry.get(h.state)!.error)).toBe("lower");
    lowerView.release();
    expect(h.registry.get(h.state)).toBe(EMPTY_ENVIRONMENT_THREAD_STATE);
    unmount();
  });

  it("builds the shell once per session, live model and pull request, with the title trimmed", () => {
    const h = harness();
    const timeline = recordedTimeline(1);
    const view = h.facts.owner(h.registry);
    const factsAtom = h.facts.factsAtom(threadKey(ref));
    view.publish(timeline.sink.snapshot(), {
      liveModel: "opus",
      pullRequestStatuses: NO_PULL_REQUESTS,
    });
    const first = h.registry.get(factsAtom);
    view.publish(timeline.sink.snapshot(), {
      liveModel: "opus",
      pullRequestStatuses: NO_PULL_REQUESTS,
    });
    expect(h.registry.get(factsAtom)).toBe(first);
    expect(first?.shell.modelSelection.model).toBe("opus");
    const thread = h.projection().thread;
    timeline.setView({
      session: { ...session, metadata: { ...session.metadata, title: "  Renamed  " } },
    });
    view.publish(timeline.sink.snapshot(), {
      liveModel: "opus",
      pullRequestStatuses: NO_PULL_REQUESTS,
    });
    expect(h.projection().thread).not.toBe(thread);
    expect(h.projection().thread.title).toBe("Renamed");
    const titled = h.registry.get(factsAtom);
    view.publish(timeline.sink.snapshot(), {
      liveModel: "opus",
      pullRequestStatuses: [],
    });
    expect(h.registry.get(factsAtom)).not.toBe(titled);
    view.release();
  });

  it("keeps historical checklists when paging without reviving one after the latest was cleared", () => {
    const timeline = recordedTimeline(2);
    const [older, newer] = timeline.turns;
    const plans = newer!.items.flatMap((item) =>
      item.message?.kind === "assistant.plan" ? [{ ...item, message: item.message }] : [],
    );
    const latest = plans.at(-1)!;
    const facts = () => ({ ...timeline.sink.snapshot(), shell });
    timeline.setView({ entries: [{ kind: "turn", id: newer!.head.id }], hasMore: true });
    const initial = paddockThreadState(facts(), null);
    expect(Option.getOrThrow(initial.data).plans).toMatchObject([
      { id: plans[0]!.id, runId: newer!.head.id, steps: latest.message.items },
    ]);
    timeline.setView();
    const paged = paddockThreadState(facts(), initial);
    const before = Option.getOrThrow(paged.data);
    expect(before.plans.map((plan) => plan.runId)).toEqual([older!.head.id, newer!.head.id]);
    timeline.sink.setItem(latest.id, {
      ...latest,
      message: { ...latest.message, items: [{ text: " ", status: "pending" }] },
    } as Item);
    const cleared = Option.getOrThrow(paddockThreadState(facts(), paged).data);
    expect(cleared.plans[0]).toBe(before.plans[0]);
    expect(cleared.plans[1]).toMatchObject({ id: plans[0]!.id, steps: [] });
    expect(cleared.visibleTurnItems.filter(({ item }) => item.type === "todo_list")).toMatchObject([
      { item: { runId: older!.head.id } },
    ]);
  });

  it("moves a run to running and back with the thread's open turn, and leaves the others", () => {
    const h = harness();
    const timeline = recordedTimeline(3);
    const view = h.facts.owner(h.registry);
    view.publish(timeline.sink.snapshot(), noShell);
    const [first, second, third] = h.projection().runs;
    expect(third?.status).toBe("completed");
    timeline.setView({ openTurnId: timeline.turns[2]!.head.id });
    view.publish(timeline.sink.snapshot(), noShell);
    const open = h.projection().runs;
    expect(open[2]).toMatchObject({ status: "running", completedAt: null });
    expect(open[0]).toBe(first);
    expect(open[1]).toBe(second);
    timeline.setView();
    view.publish(timeline.sink.snapshot(), noShell);
    expect(h.projection().runs[2]?.status).toBe("completed");
    view.release();
  });

  describe("at 300 turns", () => {
    const setup = () => {
      const h = harness();
      const timeline = recordedTimeline(300);
      const view = h.facts.owner(h.registry);
      view.publish(timeline.sink.snapshot(), {
        liveModel: "m",
        pullRequestStatuses: NO_PULL_REQUESTS,
      });
      return { h, timeline, view };
    };

    it("keeps every other row, the runs, plans, subagents and thread through a text delta", () => {
      const { h, timeline, view } = setup();
      const heard = { quiet: 0, visible: 0, subagents: 0, history: 0 };
      const unsubscribe = [
        h.registry.subscribe(h.details.quietThreadAtom(ref), () => (heard.quiet += 1)),
        h.registry.subscribe(h.details.quietVisibleTurnItemsAtom(ref), () => (heard.visible += 1)),
        h.registry.subscribe(h.details.turnSubagentsAtom(ref), () => (heard.subagents += 1)),
        h.registry.subscribe(h.details.historyAtom(ref), () => (heard.history += 1)),
      ];
      const before = h.projection();
      expect(before.runs).toHaveLength(300);
      const reply = grownReply(timeline.turns[299]!.items);
      timeline.sink.setItem(reply.id, reply);
      view.publish(timeline.sink.snapshot(), {
        liveModel: "m",
        pullRequestStatuses: NO_PULL_REQUESTS,
      });
      const after = h.projection();
      expect(after).not.toBe(before);
      const changed = after.visibleTurnItems.filter(
        (row, index) => row !== before.visibleTurnItems[index],
      );
      expect(changed.map(({ item }) => item.id)).toEqual([reply.id]);
      expect(after.runs).toBe(before.runs);
      expect(after.plans).toBe(before.plans);
      expect(after.subagents).toBe(before.subagents);
      expect(after.thread).toBe(before.thread);
      expect(heard).toEqual({ quiet: 0, visible: 0, subagents: 0, history: 0 });
      unsubscribe.forEach((stop) => stop());
      view.release();
    });

    it("rebuilds only the segment of the turn a delta lands in, and keeps the rows for a flag", () => {
      const { timeline, view } = setup();
      const before = timeline.sink.snapshot();
      expect(before.segments).toHaveLength(300);
      const reply = grownReply(timeline.turns[299]!.items);
      timeline.sink.setItem(reply.id, reply);
      const after = timeline.sink.snapshot();
      expect(after.nodes.slice(0, 299).every((node, index) => node === before.nodes[index])).toBe(
        true,
      );
      expect(
        after.segments.filter((segment, index) => segment !== before.segments[index]),
      ).toHaveLength(1);
      expect(after.segments[299]).not.toBe(before.segments[299]);
      expect(after.visibleTurnItems).toEqual(after.segments.flatMap((segment) => segment.rows));
      timeline.setView({ loadingMore: true });
      const paging = timeline.sink.snapshot();
      expect(paging).not.toBe(after);
      expect(paging.visibleTurnItems).toBe(after.visibleTurnItems);
      expect(paging.segments).toBe(after.segments);
      view.release();
    });

    it("publishes nothing for a live update that keeps the live model", () => {
      const { h, timeline, view } = setup();
      const factsAtom = h.facts.factsAtom(threadKey(ref));
      const facts = h.registry.get(factsAtom);
      const state = h.registry.get(h.state);
      view.publish(timeline.sink.snapshot(), {
        liveModel: "m",
        pullRequestStatuses: NO_PULL_REQUESTS,
      });
      expect(h.registry.get(factsAtom)).toBe(facts);
      expect(h.registry.get(h.state)).toBe(state);
      view.release();
    });
  });

  describe("loadEarlier", () => {
    const paging = () => {
      const h = harness();
      const timeline = recordedTimeline(2);
      const view = h.facts.owner(h.registry);
      let pages = 0;
      timeline.onLoadMore(async () => {
        pages += 1;
      });
      timeline.setView({ hasMore: true });
      view.publish(timeline.sink.snapshot(), noShell);
      return {
        h,
        timeline,
        view,
        pages: () => pages,
        load: () => h.facts.loadEarlier(h.registry, AGENT, THREAD) ?? Promise.reject(),
        publish: (edit: Partial<PaddockTimelineView>) => {
          timeline.setView(edit);
          view.publish(timeline.sink.snapshot(), noShell);
        },
      };
    };

    it("resolves once a published state holds the page", async () => {
      const p = paging();
      expect(p.h.facts.loadEarlier(p.h.registry, EnvironmentId.make("t3"), THREAD)).toBeNull();
      const result = p.load();
      expect(p.pages()).toBe(1);
      let settled = false;
      void result.then(() => (settled = true));
      p.publish({ hasMore: true, loadingMore: true });
      await Promise.resolve();
      expect(settled).toBe(false);
      p.publish({ hasMore: false });
      expect(p.h.registry.get(p.h.state)!.history).toMatchObject({
        hasMoreHistory: false,
        loading: false,
      });
      await expect(result).resolves.toEqual({ _tag: "loaded" });
      expect(await p.load()).toEqual({ _tag: "noop" });
      p.view.release();
    });

    it("resolves when the page changes the thread though no loading state was published", async () => {
      const p = paging();
      const result = p.load();
      p.publish({ hasMore: false });
      await expect(result).resolves.toEqual({ _tag: "loaded" });
      p.view.release();
    });

    it("ends a page that brings nothing once the read is done and the SDK has flushed it", async () => {
      vi.useFakeTimers();
      try {
        const p = paging();
        const result = p.load();
        let settled = false;
        void result.then(() => (settled = true));
        await Promise.resolve();
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(0);
        await expect(result).resolves.toEqual({ _tag: "loaded" });
        expect(p.pages()).toBe(1);
        p.view.release();
      } finally {
        vi.useRealTimers();
      }
    });

    it("reports a failed page", async () => {
      const p = paging();
      const result = p.load();
      p.publish({ hasMore: true, loadingMore: true });
      p.publish({ hasMore: true, error: "offline" });
      await expect(result).resolves.toEqual({ _tag: "error", message: "offline" });
      p.view.release();
    });

    it("gives up a page when its view leaves or its thread is not the one published", async () => {
      const p = paging();
      const released = p.load();
      p.view.release();
      await expect(released).resolves.toEqual({ _tag: "noop" });
      const q = paging();
      const moved = q.load();
      q.publish({ hasMore: true, session: { ...session, id: "ses_other" } });
      await expect(moved).resolves.toEqual({ _tag: "noop" });
      q.view.release();
    });
  });
});
