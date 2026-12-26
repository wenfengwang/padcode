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
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";
import { BackgroundTaskPane } from "../components/chat/BackgroundTaskPane";
import { ThreadDetailsBackground } from "../components/chat/ThreadDetailsBackground";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { PaddockThreadScope, usePaddockThreadTimeline } from "./paddockThread";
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
  const item = (kind: string, n: number, fields: Record<string, unknown>) => ({
    id: `${id}_${kind}`,
    threadId,
    turnId: id,
    at,
    position: `${String(index).padStart(6, "0")}${n}`,
    kind,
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
    stats: null,
    items: [
      item("input", 1, {
        message: {
          kind: "user.text",
          text: `ask ${text}`,
          target: null,
          reason: null,
          metadata: {},
        },
        actor: { id: "user_1", name: "Wen", kind: "user" },
        state: "accepted",
        queuedDuringTurn: null,
        attachments: [],
      }),
      item("text", 2, { text, state: "complete", phase: null, stopReason: null }),
    ],
  };
}

function childThread(id: string) {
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
    state: "completed",
    reason: null,
    startedAt: stamp(1),
    endedAt: stamp(2),
    openTurnId: null,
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
      background: { threads: [], tasks: [] },
      children: { threads: [], tasks: [] },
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
      readonly threads?: ReadonlyArray<Thread>;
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
    threads: async () => ({ data: sessions[id]!.threads ?? [], nextCursor: null }),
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
  old.items.push({
    ...old.items[1]!,
    id: "old_plan",
    kind: "plan",
    position: "0000013",
    entries: [{ text: "Historical", status: "pending" }],
  } as (typeof old.items)[number]);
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
  const client = fakeClient({
    ses_a: { snapshot: sessionSnapshot("ses_a", [turnOf("main", "trn_a1", 1, "one")], null) },
    ses_b: { snapshot: sessionSnapshot("ses_b", [turnOf("main", "trn_b1", 1, "two")], null) },
  });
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
  await screen.rerender(shown("ses_b"));
  await shows(screen, "trn_b1_text");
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

it("publishes a listed workflow member even though only its coordinator spawned on the main timeline", async () => {
  const turn = turnOf("main", "trn_w", 1, "launch");
  const spawn = { ...turn.items[1], kind: "thread", spawnedThreadId: "wf" };
  const done = turnOf("main", "trn_w_done", 2, "done", [
    { kind: "thread", id: "wf", outcome: "completed" },
  ]);
  const snapshot = sessionSnapshot(
    "ses_w",
    [{ ...turn, items: [spawn] } as typeof turn, done],
    null,
    [{ ...childThread("wf"), kind: "workflow" }],
  );
  const member = {
    ...childThread("planner"),
    kind: "workflow_agent",
    parentThreadId: "wf",
    phase: 1,
  } as Thread;
  const client = fakeClient({ ses_w: { snapshot, threads: [member] } });
  await using _screen = await render(
    <PaddockProvider client={client}>
      <PaddockThreadScope environmentId={environmentId} threadId="ses_w" missing={null}>
        <TimelineRows />
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  const atom = paddockThreadFacts.factsAtom(keyOf("ses_w"));
  await expect.poll(() => appAtomRegistry.get(atom)?.threads.get("planner")?.phase).toBe(1);
  expect(client.getThread).not.toHaveBeenCalled();
});

it("keeps loaded background rows and retries only the lists that failed, at their own cursors", async () => {
  const threadId = ThreadId.make("ses_retry");
  const snapshot = sessionSnapshot(threadId, [], null);
  snapshot.summary.children = {
    threads: [{ kind: "subagent", direct: true, count: 2 }],
    tasks: [{ kind: "shell", count: 1 }],
  };
  const failure = new PaddockError({
    status: 503,
    code: "unavailable",
    message: "internal failure",
    retryable: true,
  });
  const threads = vi
    .fn()
    .mockResolvedValueOnce({ data: [childThread("newer")], nextCursor: "older" })
    .mockRejectedValueOnce(failure)
    .mockResolvedValue({ data: [childThread("older")], nextCursor: null });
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
      </PaddockThreadScope>
    </PaddockProvider>,
  );
  const retry = screen.getByRole("button", { name: "Retry" });
  const more = screen.getByRole("button", { name: "Load more" });
  await screen.getByRole("button", { name: /Completed/ }).click();
  await expect.element(screen.getByText("Explore › newer")).toBeVisible();
  await expect.element(retry).toBeVisible();
  await more.click();
  await expect.element(more).not.toBeInTheDocument();
  expect(tasks).toHaveBeenCalledOnce();
  await retry.click();
  await expect.element(screen.getByText("Explore › older")).toBeVisible();
  await expect.element(screen.getByText("Explore › newer")).toBeVisible();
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
    const item = { ...turn.items[1], kind: "task", taskId: id };
    return { ...turn, items: [item] } as typeof turn;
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
  const at = stamp(1);
  const withTask = {
    ...kid,
    items: [
      ...kid.items,
      {
        id: "trn_kt_task",
        threadId: "kid_t",
        turnId: "trn_kt",
        at,
        position: "0000013",
        kind: "task",
        taskId: "tsk_old",
      },
    ],
  } as unknown as ReturnType<typeof turnOf>;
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
        turns: threadId === "kid_t" ? [withTask] : [],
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
