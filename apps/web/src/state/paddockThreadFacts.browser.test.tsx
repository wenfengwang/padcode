import {
  PaddockError,
  type PaddockClient,
  type SessionSnapshot,
  type Task,
  type Thread,
  type TurnHead,
} from "@paddockai/client";
import { PaddockProvider } from "@paddockai/react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { type ReactNode, StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";
import { BackgroundTaskPane } from "../components/chat/BackgroundTaskPane";
import { ThreadDetailsBackground } from "../components/chat/ThreadDetailsBackground";
import { ThreadRelationshipsPanel } from "../components/chat/ThreadRelationshipsControl";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { PaddockThreadScope, usePaddockThread, usePaddockThreadTimeline } from "./paddockThread";
import { environmentThreadDetails, paddockThreadFacts } from "./threads";

const environmentId = EnvironmentId.make("agt_facts");

vi.mock("./agents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agents")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    agentAccessAtom: () => Atom.make({ canOperateThreads: false }),
    agentListAtom: Atom.make({
      isReady: true,
      entries: new Map([["agt_facts", { enabled: true }]]),
    }),
  };
});

const stamp = (second: number) => {
  const at = `2026-12-15T10:00:${String(second).padStart(2, "0")}.000Z`;
  return { occurredAt: at, recordedAt: at };
};

function turnOf(
  threadId: string,
  id: string,
  index: number,
  text: string,
  triggers: TurnHead["triggers"] = null,
) {
  const at = stamp(index);
  const item = (
    name: string,
    n: number,
    message: Record<string, unknown>,
    fields: Record<string, unknown>,
  ) => ({
    id: `${id}_${name}`,
    threadId,
    turnId: id,
    at,
    position: `${String(index).padStart(6, "0")}${n}`,
    message: { id: `${id}_${name}`, replyTo: null, metadata: {}, ...message },
    ...fields,
  });
  return {
    id,
    threadId,
    generation: 1,
    index,
    origin: triggers ? "harness" : threadId === "main" ? "user" : null,
    triggers,
    harnessTurnId: null,
    state: "completed",
    reason: null,
    error: null,
    results: [],
    stoppedBy: null,
    startedAt: at,
    endedAt: at,
    position: `${String(index).padStart(6, "0")}0`,
    modelMessageStops: {},
    stats: null,
    items: [
      item(
        "input",
        1,
        { kind: "user.text", text: `ask ${text}` },
        { actor: { id: "user_1", name: "Wen", kind: "user" }, state: "accepted" },
      ),
      item("text", 2, { kind: "assistant.text", text, phase: null }, { state: "complete" }),
    ],
  };
}

type TurnItem = ReturnType<typeof turnOf>["items"][number];

function itemOf(id: string, threadId: string, turnId: string, fields: object): TurnItem {
  return {
    id,
    threadId,
    turnId,
    at: stamp(1),
    position: "0000013",
    state: "complete",
    ...fields,
  } as unknown as TurnItem;
}

const spawnItem = (id: string, threadId: string, turnId: string, spawnedThreadId: string) =>
  itemOf(id, threadId, turnId, { type: "session.thread.started", data: {}, spawnedThreadId });

const taskItem = (id: string, threadId: string, turnId: string, taskId: string) =>
  itemOf(id, threadId, turnId, { type: "session.task.started", data: { taskId } });

function childThread(id: string, state: Thread["state"] = "completed") {
  return {
    id,
    generation: 1,
    kind: "subagent",
    parentThreadId: "main",
    spawnedBy: null,
    agentType: "Explore",
    description: id,
    prompt: id,
    background: false,
    harnessSessionId: null,
    state,
    reason: null,
    startedAt: stamp(1),
    endedAt: state === "running" ? null : stamp(2),
    openTurnId: state === "running" ? `open_${id}` : null,
    model: null,
    usage: null,
    totalTokens: null,
    phases: null,
    phase: null,
    result: null,
    error: null,
    plan: null,
    position: "0000001",
  };
}

function sessionSnapshot(
  id: string,
  turns: ReadonlyArray<ReturnType<typeof turnOf>>,
  nextCursor: string | null,
  threads: ReadonlyArray<ReturnType<typeof childThread>> = [],
) {
  return {
    id,
    agentId: environmentId,
    externalId: null,
    harness: "claude-code",
    cwd: null,
    metadata: { title: id },
    config: {},
    createdAt: stamp(0).occurredAt,
    deleted: false,
    summary: {
      running: false,
      lastTurn: null,
      queued: 0,
      pendingQuestions: [],
      background: [],
      turns: turns.length,
      turnsDurationMs: 0,
      lastActivityAt: stamp(0).occurredAt,
    },
    threads: [{ ...childThread("main"), kind: "main", parentThreadId: null }, ...threads],
    turns,
    nextCursor,
    items: [],
    tasks: [],
    queue: [],
    markers: [],
    cursor: "c",
  } as unknown as SessionSnapshot;
}

type Page = { turns: ReadonlyArray<ReturnType<typeof turnOf>>; nextCursor: string | null };

function fakeClient(
  sessions: Record<
    string,
    {
      readonly snapshot: SessionSnapshot;
      readonly replacement?: Promise<SessionSnapshot>;
      readonly history?: (params: { threadId: string; cursor?: string }) => Promise<Page>;
      /** The tasks `getTask` reads by id: those the snapshot and the pages leave out. */
      readonly tasks?: ReadonlyArray<Task>;
    }
  >,
) {
  const getThread = vi.fn(async (threadId: string) => childThread(threadId));
  const session = (id: string) => ({
    getThread,
    watch: () => ({
      close: () => {},
      reconnect: () => {},
      async *[Symbol.asyncIterator]() {
        yield { kind: "snapshot", session: sessions[id]!.snapshot, cursor: "c" };
        yield { kind: "synced", cursor: "c" };
        const replacement = sessions[id]!.replacement;
        if (replacement) yield { kind: "snapshot", session: await replacement, cursor: "d" };
        await new Promise(() => {});
      },
    }),
    history: async (params: { threadId: string; cursor?: string }) => {
      const page = (await sessions[id]!.history?.(params)) ?? { turns: [], nextCursor: null };
      return { items: [], markers: [], threads: [], tasks: [], ...page };
    },
    threads: async () => ({ data: [], nextCursor: null }),
    getTask: async (taskId: string) => {
      reads.push(taskId);
      const task = sessions[id]!.tasks?.find((candidate) => candidate.id === taskId);
      if (task !== undefined) return task;
      throw new PaddockError({
        status: 404,
        code: "not_found",
        message: "no such task",
        retryable: false,
      });
    },
  });
  const reads: string[] = [];
  return Object.assign({ session } as unknown as PaddockClient, { reads, getThread });
}

const keyOf = (id: string) => threadKey({ environmentId, threadId: ThreadId.make(id) });

function recordFacts(id: string) {
  const published: Array<ReadonlyArray<string> | null> = [];
  const atom = paddockThreadFacts.factsAtom(keyOf(id));
  const record = () =>
    published.push(appAtomRegistry.get(atom)?.visibleTurnItems.map(({ item }) => item.id) ?? null);
  const stop = appAtomRegistry.subscribe(atom, record);
  return { published, stop };
}

async function shows(
  screen: { getByTestId: (id: string) => { element: () => Element } },
  id: string,
) {
  await vi.waitFor(() => expect(screen.getByTestId("rows").element().textContent).toContain(id));
}

function TimelineRows() {
  const timeline = usePaddockThreadTimeline();
  return (
    <p data-testid="rows">{timeline?.visibleTurnItems.map(({ item }) => item.id).join(" ")}</p>
  );
}

it("publishes an opening agent thread only once its rows are in", async () => {
  const client = fakeClient({
    ses_a: { snapshot: sessionSnapshot("ses_a", [turnOf("main", "trn_a1", 1, "one")], null) },
  });
  const facts = recordFacts("ses_a");
  await using screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId="ses_a" missing={null}>
        <TimelineRows />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  await shows(screen, "trn_a1_text");
  expect(facts.published.length).toBeGreaterThan(0);
  for (const rows of facts.published) {
    expect(rows === null || rows.length > 0).toBe(true);
  }
  facts.stop();
});

it("holds an older page in the thread's state by the time paging resolves", async () => {
  let pages = 0;
  const client = fakeClient({
    ses_p: {
      snapshot: sessionSnapshot("ses_p", [turnOf("main", "trn_p2", 2, "two")], "older"),
      history: async () => {
        pages += 1;
        return { turns: [turnOf("main", "trn_p1", 1, "one")], nextCursor: null };
      },
    },
  });
  const ref = { environmentId, threadId: ThreadId.make("ses_p") };
  const unmount = appAtomRegistry.mount(environmentThreadDetails.historyAtom(ref));
  await using screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId="ses_p" missing={null}>
        <TimelineRows />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  await shows(screen, "trn_p2_text");
  await expect
    .poll(() => appAtomRegistry.get(environmentThreadDetails.historyAtom(ref)).hasMoreHistory)
    .toBe(true);
  const result = await paddockThreadFacts.loadEarlier(appAtomRegistry, environmentId, ref.threadId);
  expect(result).toEqual({ _tag: "loaded" });
  expect(pages).toBe(1);
  const state = appAtomRegistry.get(paddockThreadFacts.stateAtom(environmentId, ref.threadId));
  const projection = Option.getOrThrow(state!.data);
  expect(projection.runs.map((run) => run.id)).toEqual(["trn_p1", "trn_p2"]);
  expect(appAtomRegistry.get(environmentThreadDetails.historyAtom(ref)).hasMoreHistory).toBe(false);
  unmount();
});

it("keeps the thread's current checklist across paging and respects a cleared replacement", async () => {
  const id = "ses_plan";
  const latest = turnOf("main", "recent", 3, "recent");
  const old = turnOf("main", "old", 1, "old");
  old.items.push(
    itemOf("old_plan", "main", "old", {
      message: {
        id: "old_plan",
        kind: "assistant.plan",
        items: [{ text: "Historical", status: "pending" }],
        replyTo: null,
        metadata: {},
      },
    }),
  );
  const snapshot = sessionSnapshot(id, [latest], "older");
  snapshot.threads[0]!.plan = [{ text: " Current ", status: "in_progress" }];
  const replacement = Promise.withResolvers<SessionSnapshot>();
  const client = fakeClient({
    [id]: {
      snapshot,
      replacement: replacement.promise,
      history: async () => ({ turns: [old], nextCursor: null }),
    },
  });
  function Checklist() {
    const timeline = usePaddockThreadTimeline();
    const step = timeline?.taskList?.steps[0];
    return <p data-testid="tasks">{step ? `${step.status}: ${step.text}` : "empty"}</p>;
  }
  await using screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId={id} missing={null}>
        <TimelineRows />
        <Checklist />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  await shows(screen, "recent_text");
  const tasks = screen.getByTestId("tasks");
  await expect.element(tasks).toHaveTextContent("running: Current");
  await paddockThreadFacts.loadEarlier(appAtomRegistry, environmentId, ThreadId.make(id));
  await shows(screen, "old_plan");
  await expect.element(tasks).toHaveTextContent("running: Current");
  replacement.resolve(sessionSnapshot(id, [old, latest], null));
  await expect.element(tasks).toHaveTextContent("empty");
  await shows(screen, "old_plan");
});

it("gets early background work and launch cards from the watch without opening children", async () => {
  const id = "ses_roster";
  const launch = turnOf("main", "recent", 25, "launch");
  const children = Array.from({ length: 60 }, (_, i) => childThread(`child_${i}`));
  launch.items = children.map((child, i) => ({
    ...spawnItem(`spawn_${i}`, "main", "recent", child.id),
    position: `000025${String(i).padStart(2, "0")}`,
  }));
  const early = { ...childThread("early", "running"), background: true };
  const nested = {
    ...childThread("nested", "running"),
    background: true,
    parentThreadId: early.id,
  };
  const replacement = Promise.withResolvers<SessionSnapshot>();
  const snapshot = sessionSnapshot(id, [launch], "older", [early, nested, ...children]);
  const client = fakeClient({ [id]: { snapshot, replacement: replacement.promise } });
  const session = client.session(id);
  const history = vi.spyOn(session, "history");
  const threads = vi.spyOn(session, "threads");
  client.session = () => session;
  function Roster() {
    const work = usePaddockThread()?.backgroundTasks ?? [];
    return <p data-testid="pending">{work.map((task) => task.taskId).join(" ")}</p>;
  }
  await using screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId={id} missing={null}>
        <TimelineRows />
        <Roster />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  await shows(screen, "spawn_59");
  expect(history).not.toHaveBeenCalled();
  const pending = screen.getByTestId("pending");
  expect(pending.element().textContent).toBe("early");
  const facts = () => appAtomRegistry.get(paddockThreadFacts.factsAtom(keyOf(id)));
  expect(facts()?.threads.get("nested")?.parentThreadId).toBe("early");
  expect(facts()?.subagents.size).toBe(children.length);
  expect(facts()?.visibleTurnItems.at(-1)?.item).toMatchObject({
    type: "subagent",
    subagentId: "child_59",
    title: "child_59",
    status: "completed",
  });
  const resumed = { ...childThread("child_59", "running"), background: true, generation: 2 };
  replacement.resolve(
    sessionSnapshot(id, [launch], "older", [early, ...children.slice(0, -1), resumed]),
  );
  await vi.waitFor(() => expect(pending.element().textContent).toBe("early child_59"));
  expect(facts()?.threads.has("nested")).toBe(false);
  expect(facts()?.visibleTurnItems.at(-1)?.item.status).toBe("running");
  expect(history).not.toHaveBeenCalled();
  expect(threads).not.toHaveBeenCalled();
  expect(client.getThread).not.toHaveBeenCalled();
});

it("names repeated completion notices without loading child history or publishing those children", async () => {
  const id = "ses_notices";
  const done = { kind: "thread", id: "early", outcome: "completed" } as const;
  const snapshot = sessionSnapshot(
    id,
    [
      turnOf("main", "first", 2, "one", [done]),
      turnOf("main", "second", 3, "two", [done, { ...done, id: "other" }]),
      turnOf(
        "main",
        "group",
        4,
        "group",
        ["a", "b", "c", "d"].map((id) => ({ ...done, id })),
      ),
    ],
    "older",
  );
  const client = fakeClient({ [id]: { snapshot } });
  const history = vi.fn();
  const threads = vi.fn();
  const session = Object.assign(client.session(id), { history, threads });
  client.session = () => session;
  await using screen = await render(
    <StrictMode>
      <PaddockProvider client={client}>
        <PaddockThreadScope environmentId={environmentId} threadId={id} missing={null}>
          <TimelineRows />
        </PaddockThreadScope>
      </PaddockProvider>
    </StrictMode>,
    // The test router mounts route content without StrictMode's effect replay.
    { router: false },
  );
  await shows(screen, "group_text");
  const facts = () => appAtomRegistry.get(paddockThreadFacts.factsAtom(keyOf(id)));
  await vi.waitFor(() => {
    expect(
      facts()?.visibleTurnItems.flatMap(({ item }) =>
        item.type === "notification" ? [item.summary] : [],
      ),
    ).toEqual([
      'Subagent "early" finished',
      'Subagent "early" and subagent "other" finished',
      "4 subagents finished",
    ]);
  });
  expect(client.getThread.mock.calls.map(([threadId]) => threadId)).toEqual(["early", "other"]);
  expect(history).not.toHaveBeenCalled();
  expect(threads).not.toHaveBeenCalled();
  expect(facts()?.threads.size).toBe(0);
});

it("never publishes one session's rows under another's when the view switches sessions", async () => {
  const first = turnOf("main", "trn_a1", 1, "one");
  first.items.push(spawnItem("trn_a1_child", "main", "trn_a1", "old"));
  const client = fakeClient({
    ses_a: { snapshot: sessionSnapshot("ses_a", [first], null) },
    ses_b: { snapshot: sessionSnapshot("ses_b", [turnOf("main", "trn_b1", 1, "two")], null) },
  });
  const late = Promise.withResolvers<ReturnType<typeof childThread>>();
  client.getThread.mockReturnValueOnce(late.promise);
  const [a, b] = [recordFacts("ses_a"), recordFacts("ses_b")];
  const shown = (threadId: string) => (
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId={threadId} missing={null}>
        <TimelineRows />
      </PaddockThreadScope>
    </PaddockProvider>
  );
  await using screen = await render(shown("ses_a"));
  await shows(screen, "trn_a1_text");
  expect(client.getThread).toHaveBeenCalledOnce();
  await screen.rerender(shown("ses_b"));
  await shows(screen, "trn_b1_text");
  late.resolve(childThread("old"));
  await late.promise;
  expect(appAtomRegistry.get(paddockThreadFacts.factsAtom(keyOf("ses_b")))?.threads.size).toBe(0);
  expect(a.published.flat().filter((id) => id?.startsWith("trn_b"))).toEqual([]);
  expect(b.published.flat().filter((id) => id?.startsWith("trn_a"))).toEqual([]);
  expect(b.published.at(-1)).toEqual(["trn_b1_input", "trn_b1_text"]);
  a.stop();
  b.stop();
});

it("never shows one child thread's rows under another when the view switches children", async () => {
  const client = fakeClient({
    ses_c: {
      snapshot: sessionSnapshot("ses_c", [], null, [childThread("kid_a"), childThread("kid_b")]),
      history: async ({ threadId }) => ({
        turns:
          threadId === "kid_a"
            ? [turnOf("kid_a", "trn_ka", 1, "alpha")]
            : threadId === "kid_b"
              ? [turnOf("kid_b", "trn_kb", 1, "beta")]
              : [],
        nextCursor: null,
      }),
    },
  });
  const seen: string[] = [];
  function ChildRows() {
    const timeline = usePaddockThreadTimeline();
    const ids = timeline?.visibleTurnItems.map(({ item }) => item.id).join(" ") ?? "";
    seen.push(`${timeline?.threadId ?? ""}:${ids}`);
    return <p data-testid="rows">{ids}</p>;
  }
  const shown = (child: string) => (
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId={`ses_c~${child}`} missing={null}>
        <ChildRows />
      </PaddockThreadScope>
    </PaddockProvider>
  );
  await using screen = await render(shown("kid_a"));
  await shows(screen, "trn_ka_text");
  await screen.rerender(shown("kid_b"));
  await shows(screen, "trn_kb_text");
  expect(seen.filter((line) => line.startsWith("kid_b:") && line.includes("trn_ka"))).toEqual([]);
  expect(seen.filter((line) => line.startsWith("kid_a:") && line.includes("trn_kb"))).toEqual([]);
});

it("publishes a child thread's view under that child thread", async () => {
  const client = fakeClient({
    ses_k: {
      snapshot: sessionSnapshot("ses_k", [], null, [childThread("kid_k")]),
      history: async ({ threadId }) => ({
        turns: threadId === "kid_k" ? [turnOf("kid_k", "trn_kk", 1, "kid")] : [],
        nextCursor: null,
      }),
    },
  });
  const child = recordFacts("ses_k~kid_k");
  await using screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId="ses_k~kid_k" missing={null}>
        <TimelineRows />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  await shows(screen, "trn_kk_text");
  await expect.poll(() => child.published.at(-1)).toEqual(["trn_kk_input", "trn_kk_text"]);
  const state = appAtomRegistry.get(
    paddockThreadFacts.stateAtom(environmentId, ThreadId.make("ses_k~kid_k")),
  );
  expect(Option.getOrThrow(state!.data).runs.map((run) => run.id)).toEqual(["trn_kk"]);
  child.stop();
});

it("reads one missing nested launch header for its card and completion, not a second history", async () => {
  const id = "ses_nested";
  const launch = turnOf("kid", "launch", 1, "nested");
  launch.items = [spawnItem("launch_nested", "kid", "launch", "nested")];
  const done = turnOf("kid", "done", 2, "done", [
    { kind: "thread", id: "nested", outcome: "completed" },
  ]);
  const history = vi.fn(async () => ({ turns: [launch, done], nextCursor: null }));
  const client = fakeClient({
    [id]: { snapshot: sessionSnapshot(id, [], null, [childThread("kid")]), history },
  });
  client.getThread.mockResolvedValue({ ...childThread("nested"), parentThreadId: "kid" });
  const threadId = `${id}~kid`;
  await using screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId={threadId} missing={null}>
        <TimelineRows />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  await shows(screen, "done_text");
  await vi.waitFor(() => {
    const facts = appAtomRegistry.get(paddockThreadFacts.factsAtom(keyOf(threadId)));
    expect(facts?.visibleTurnItems.map(({ item }) => item)).toMatchObject([
      { type: "subagent", title: "nested", status: "completed", childThreadId: `${id}~nested` },
      { type: "notification", summary: 'Subagent "nested" finished' },
      { type: "user_message" },
      { type: "assistant_message" },
    ]);
  });
  expect(history.mock.calls).toEqual([[{ threadId: "kid" }]]);
  expect(client.getThread.mock.calls.map(([id]) => id)).toEqual(["nested"]);
});

it("ends a page that brings no turns", async () => {
  let pages = 0;
  const client = fakeClient({
    ses_e: {
      snapshot: sessionSnapshot("ses_e", [turnOf("main", "trn_e2", 2, "two")], "older"),
      history: async () => {
        pages += 1;
        return { turns: [], nextCursor: "oldest" };
      },
    },
  });
  const ref = { environmentId, threadId: ThreadId.make("ses_e") };
  await using screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId="ses_e" missing={null}>
        <TimelineRows />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  await shows(screen, "trn_e2_text");
  await expect
    .poll(() => appAtomRegistry.get(paddockThreadFacts.stateAtom(environmentId, ref.threadId)))
    .not.toBeNull();
  const result = await paddockThreadFacts.loadEarlier(appAtomRegistry, environmentId, ref.threadId);
  expect(result).toEqual({ _tag: "loaded" });
  expect(pages).toBe(1);
});

it("gives up a page whose view leaves before it lands", async () => {
  const client = fakeClient({
    ses_u: {
      snapshot: sessionSnapshot("ses_u", [turnOf("main", "trn_u2", 2, "two")], "older"),
      history: () => new Promise<Page>(() => {}),
    },
  });
  const threadId = ThreadId.make("ses_u");
  const screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId="ses_u" missing={null}>
        <TimelineRows />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  await shows(screen, "trn_u2_text");
  const page = paddockThreadFacts.loadEarlier(appAtomRegistry, environmentId, threadId);
  await screen.unmount();
  await expect(page).resolves.toEqual({ _tag: "noop" });
});

it("counts a workflow's members over every page, in Background and in its pane", async () => {
  const threadId = ThreadId.make("ses_w");
  const panelRef = { environmentId, threadId };
  const place = (n: number) => String(n).padStart(7, "0");
  const workflow = (id: string, position: number) => ({
    ...childThread(id, "running"),
    kind: "workflow",
    agentType: id,
    position: place(position),
  });
  const members = (of: string, from: number, count: number, done: number) =>
    Array.from({ length: count }, (_, n) => ({
      ...childThread(`${of}_${n}`, n < done ? "completed" : "running"),
      kind: "workflow_agent",
      parentThreadId: of,
      position: place(from + n),
    }));
  const children = [
    workflow("large", 1),
    ...members("large", 2, 60, 30),
    workflow("small", 70),
    ...members("small", 71, 12, 6),
    ...Array.from({ length: 50 }, (_, n) => ({
      ...childThread(`other_${n}`),
      position: place(100 + n),
    })),
  ];
  const turn = turnOf("main", "trn_w", 1, "launch");
  turn.items = [spawnItem("trn_w_launch", "main", "trn_w", "large")];
  const snapshot = sessionSnapshot(
    threadId,
    [turn],
    null,
    children.filter((child) => child.state === "running"),
  );
  let online = false;
  const threads = vi.fn(async ({ cursor }: { cursor?: string }) => {
    if (cursor !== undefined && !online) {
      throw new PaddockError({
        status: 503,
        code: "unavailable",
        message: "internal failure",
        retryable: true,
      });
    }
    const older = children
      .filter((child) => cursor === undefined || child.position < cursor)
      .sort((left, right) => right.position.localeCompare(left.position));
    const data = older.slice(0, 50);
    return { data, nextCursor: older.length > 50 ? data.at(-1)!.position : null };
  });
  const client = fakeClient({ [threadId]: { snapshot } });
  const session = Object.assign(client.session(threadId), {
    threads,
    tasks: async () => ({ data: [], nextCursor: null }),
  });
  client.session = () => session;
  const view = (panel: ReactNode) => (
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId={threadId} missing={null}>
        {panel}
      </PaddockThreadScope>
    </PaddockProvider>
  );
  await using screen = await render(view(<ThreadDetailsBackground {...panelRef} />));
  const row = (name: RegExp) => screen.getByRole("button", { name });
  await expect.element(row(/^Workflows/)).toHaveTextContent("Workflows2");
  expect(threads).toHaveBeenCalledOnce();

  await row(/^Workflows/).click();
  await expect.element(row(/large.*Could not load all agents, 30 so far/)).toBeVisible();
  await expect.element(row(/small.*Could not load all agents, 6 so far/)).toBeVisible();
  expect(threads).toHaveBeenCalledTimes(2);

  await row(/large/).click();
  const [surface] = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    panelRef,
  ).surfaces;
  if (surface?.kind !== "background-task") throw new Error("Missing workflow tab");
  await screen.rerender(view(<BackgroundTaskPane panelRef={panelRef} surface={surface} />));
  await expect.element(screen.getByText("Could not load all agents, 30 so far")).toBeVisible();
  expect(threads).toHaveBeenCalledTimes(2);
  online = true;
  await row(/^Retry$/).click();
  await expect.element(screen.getByText("30/60 agents")).toBeVisible();
  expect(threads).toHaveBeenCalledTimes(4);

  await screen.rerender(view(<ThreadDetailsBackground {...panelRef} />));
  await row(/^Workflows/).click();
  await expect.element(row(/large.*30\/60 agents/)).toBeVisible();
  await expect.element(row(/small.*6\/12 agents/)).toBeVisible();
  expect(threads).toHaveBeenCalledTimes(4);
});

it("keeps early work in Background and Lineage across partial pages and retries the failed cursors", async () => {
  const threadId = ThreadId.make("ses_retry");
  const active = { ...childThread("active", "running"), background: true };
  const snapshot = sessionSnapshot(threadId, [], "earlier", [active]);
  snapshot.summary.background = [
    { kind: "subagent", direct: true, running: 1, total: 52 },
    { kind: "shell", direct: true, running: 0, total: 1 },
  ];
  const failure = new PaddockError({
    status: 503,
    code: "unavailable",
    message: "internal failure",
    retryable: true,
  });
  const first = Promise.withResolvers<ReturnType<typeof childThread>[]>();
  const threads = vi
    .fn()
    .mockImplementationOnce(async () => ({ data: await first.promise, nextCursor: "older" }))
    .mockRejectedValueOnce(failure)
    .mockResolvedValue({ data: [childThread("older"), active], nextCursor: null });
  const tasks = vi
    .fn()
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(failure)
    .mockResolvedValue({
      data: [
        {
          id: "build",
          kind: "shell",
          state: "completed",
          command: "make build",
          startedAt: stamp(1),
          endedAt: stamp(2),
          position: "0000002",
        },
      ],
      nextCursor: null,
    });
  const client = fakeClient({ [threadId]: { snapshot } });
  const session = Object.assign(client.session(threadId), { threads, tasks });
  client.session = () => session;
  await using screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId={threadId} missing={null}>
        <ThreadDetailsBackground environmentId={environmentId} threadId={threadId} />
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={threadId}
          showLineage
          showSideChats={false}
        />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  const retry = screen.getByRole("button", { name: "Retry" });
  const more = screen.getByRole("button", { name: "Load more" });
  const completed = screen.getByRole("button", { name: /Completed/ });
  const checkActive = async () => {
    await expect
      .element(screen.getByRole("button", { name: /^Agents/ }))
      .toHaveTextContent("Agents1");
    await expect.element(screen.getByText("active", { exact: true })).toBeVisible();
    await expect.element(completed).toHaveTextContent("Completed52");
  };
  await expect.element(retry).toBeVisible();
  await checkActive();
  first.resolve(
    Array.from({ length: 50 }, (_, i) => ({
      ...childThread(`newer_${i}`),
      position: String(52 - i).padStart(7, "0"),
    })),
  );
  await completed.click();
  await expect.element(screen.getByText("Explore › newer_0", { exact: true })).toBeVisible();
  await checkActive();
  await more.click();
  await expect.element(more).not.toBeInTheDocument();
  await checkActive();
  expect(tasks).toHaveBeenCalledOnce();
  await retry.click();
  await expect.element(screen.getByText("Explore › older")).toBeVisible();
  await expect.element(screen.getByText("Explore › newer_0", { exact: true })).toBeVisible();
  await checkActive();
  await retry.click();
  await expect.element(screen.getByText("make build")).toBeVisible();
  await expect.element(retry).not.toBeInTheDocument();
  expect(threads.mock.calls).toEqual([[{}], [{ cursor: "older" }], [{ cursor: "older" }]]);
  expect(tasks.mock.calls).toEqual([[{}], [{}], [{}]]);
});

it("opens only the child's own tasks, including one started before the loaded turns", async () => {
  const panelRef = { environmentId, threadId: ThreadId.make("ses_tasks~kid") };
  const snapshot = sessionSnapshot("ses_tasks", [], null, [
    childThread("kid"),
    childThread("other"),
  ]);
  const task = (id: string, threadId: string, index: number): Task => ({
    id,
    threadId,
    startedBy: null,
    kind: "shell",
    command: `make ${id}`,
    description: null,
    state: "running",
    reason: null,
    exitCode: null,
    output: null,
    startedAt: stamp(index),
    endedAt: null,
    position: String(index),
  });
  snapshot.tasks = [
    task("old", "kid", 1),
    task("sibling", "other", 2),
    task("main", "main", 3),
    task("new", "kid", 4),
  ];
  const launch = (id: string, index: number) => {
    const turn = turnOf("kid", `launch_${id}`, index, id);
    turn.items = [taskItem(`launch_${id}_task`, "kid", turn.id, id)];
    return turn;
  };
  const client = fakeClient({
    ses_tasks: {
      snapshot,
      history: async ({ cursor }) =>
        cursor
          ? { turns: [launch("old", 1), launch("finished", 2)], nextCursor: null }
          : { turns: [launch("new", 4)], nextCursor: "earlier" },
      tasks: [
        {
          ...task("finished", "kid", 2),
          state: "completed",
          reason: null,
          exitCode: 0,
          endedAt: stamp(3),
          output: { text: "built\n", totalBytes: 6, truncated: false },
        },
      ],
    },
  });
  const view = (detail?: React.ReactNode) => (
    <AppAtomRegistryProvider>
      <PaddockProvider client={client}>
        <PaddockThreadScope {...panelRef} missing={null}>
          <ThreadDetailsBackground {...panelRef} />
          {detail}
        </PaddockThreadScope>
      </PaddockProvider>
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view());
  const shells = screen.getByRole("button", { name: /Shells/ });
  await shells.click();
  await expect.element(screen.getByText("make new")).toBeVisible();
  expect(shells.element().textContent).toBe("Shells2");
  const pane = screen.getByTestId("background-task-pane");
  const open = async (command: string) => {
    await screen.getByText(command).click();
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef);
    const surface = panel.surfaces.find((item) => item.id === panel.activeSurfaceId);
    if (surface?.kind !== "background-task") throw new Error("Missing task tab");
    expect(surface.threadId).toBe(panelRef.threadId);
    await screen.rerender(view(<BackgroundTaskPane panelRef={panelRef} surface={surface} />));
    await expect.element(pane.getByRole("heading", { name: command })).toBeVisible();
  };
  await open("make old");
  await expect.element(pane.getByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  await paddockThreadFacts.loadEarlier(appAtomRegistry, environmentId, panelRef.threadId);
  await screen.getByRole("button", { name: /Completed/ }).click();
  await expect.element(shells).toHaveTextContent("Shells2");
  await expect.element(pane.getByRole("heading", { name: "make old" })).toBeVisible();
  await open("make finished");
  await expect.element(pane.getByText("built")).toBeVisible();
});

it("shows a child thread's task that started on a page of the main thread not loaded", async () => {
  const kid = turnOf("kid_t", "trn_kt", 1, "kid");
  kid.items.push(taskItem("trn_kt_task", "kid_t", "trn_kt", "tsk_old"));
  const at = stamp(1);
  const task = {
    id: "tsk_old",
    threadId: "kid_t",
    startedBy: null,
    kind: "shell",
    command: "make old-step",
    description: null,
    state: "completed",
    reason: null,
    exitCode: 0,
    output: { text: "done\n", totalBytes: 5, truncated: false },
    startedAt: at,
    endedAt: at,
    position: "0000013",
  } as Task;
  const client = fakeClient({
    ses_t: {
      snapshot: sessionSnapshot("ses_t", [], null, [childThread("kid_t")]),
      history: async ({ threadId }) => ({
        turns: threadId === "kid_t" ? [kid] : [],
        nextCursor: null,
      }),
      tasks: [task],
    },
  });
  await using screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId="ses_t~kid_t" missing={null}>
        <TimelineRows />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  await shows(screen, "trn_kt_task");
  expect(client.reads).toEqual(["tsk_old"]);
});
