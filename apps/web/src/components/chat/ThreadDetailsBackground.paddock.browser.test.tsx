import "~/index.css";

import type { Session, Task, Thread } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { BackgroundTaskPane } from "./BackgroundTaskPane";
import { ThreadDetailsBackground } from "./ThreadDetailsBackground";

const stamp = (minute: number) => {
  const at = `2026-12-18T10:${String(minute).padStart(2, "0")}:00.000Z`;
  return { occurredAt: at, recordedAt: at };
};

const task = (n: number, state: Task["state"] = "completed"): Task =>
  ({
    id: `task_${n}`,
    threadId: "main",
    startedBy: null,
    kind: "shell",
    command: `make step-${n}`,
    description: null,
    state,
    reason: null,
    exitCode: state === "completed" ? 0 : null,
    output: null,
    startedAt: stamp(n % 60),
    endedAt: state === "completed" ? stamp(n % 60) : null,
    position: String(n).padStart(6, "0"),
  }) as Task;

const subagent: Thread = {
  id: "agent_old",
  generation: 1,
  kind: "subagent",
  parentThreadId: "main",
  spawnedBy: null,
  agentType: "Explore",
  description: "Map the old module",
  prompt: "Map it",
  background: true,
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
  position: "000000",
} as Thread;

const paddock = vi.hoisted(() => ({
  session: null as unknown,
  threads: [] as Thread[],
  stop: vi.fn(async (_target: unknown) => {}),
  tasks: [] as unknown[],
  tasksMore: true,
  loadMoreTasks: vi.fn(async () => {}),
}));

const list = (items: readonly unknown[], hasMore: boolean, loadMore: () => Promise<void>) => ({
  items,
  loading: false,
  hasMore,
  loadMore,
  loadingMore: false,
  error: null,
});

// What the session's store holds: the snapshot's page and open work, and the lists' pages.
vi.mock(import("@paddockai/react"), async (original) => ({
  ...(await original()),
  useSession: (() => ({ session: paddock.session })) as never,
  useThreads: () => paddock.threads,
  useThreadList: (() => list([], false, async () => {})) as never,
  useThread: ((id: string) => {
    const thread = paddock.threads.find((t) => t.id === id);
    return { thread, canStop: thread?.state === "running" };
  }) as never,
  useTask: () => ({ task: undefined, canStop: false }),
  useTaskList: (() => list([], paddock.tasksMore, paddock.loadMoreTasks)) as never,
  useTasks: () => paddock.tasks as readonly Task[],
}));
vi.mock(import("~/state/paddockThread"), async (original) => ({
  ...(await original()),
  usePaddockThread: (() => ({ session: paddock.session, stop: paddock.stop })) as never,
}));
vi.mock(import("~/state/agents"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    agentAccessAtom: (() => Atom.make({ canOperateThreads: true })) as never,
  };
});

it("opens a workflow from Background, follows the live phase and stops only the coordinator", async () => {
  const panelRef = { environmentId: EnvironmentId.make("agt_1"), threadId: ThreadId.make("ses_1") };
  paddock.session = {
    id: "ses_1",
    harness: "claude-code",
    summary: {
      background: [
        { kind: "workflow", direct: true, running: 1, total: 1 },
        { kind: "workflow_agent", direct: false, running: 1, total: 2 },
      ],
    },
  };
  const live = { ...subagent, state: "running", reason: null, endedAt: null } as const;
  const planner = {
    ...live,
    id: "plan",
    kind: "workflow_agent",
    parentThreadId: "wf",
    description: "planner",
    phase: 1,
  } as const;
  paddock.threads = [
    planner,
    {
      ...live,
      id: "wf",
      kind: "workflow",
      agentType: "impl-395-phase1",
      phases: [
        { index: 1, title: "Plan" },
        { index: 2, title: "Build" },
        { index: 3, title: "Final review" },
      ],
    },
    {
      ...planner,
      id: "build",
      description: "builder",
      phase: 2,
      state: "completed",
      endedAt: stamp(4),
      result: "Compiled",
    },
  ];
  paddock.tasks = [];
  paddock.tasksMore = false;
  paddock.stop.mockClear();
  await using screen = await render(<ThreadDetailsBackground {...panelRef} />);
  await expect
    .element(page.getByRole("button", { name: /Agents|Completed/ }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: /Workflows/ }).click();
  await page.getByRole("button", { name: /impl-395-phase1.*1\/2 agents/ }).click();
  const [surface] = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    panelRef,
  ).surfaces;
  if (surface?.kind !== "background-task") throw new Error("Missing workflow tab");
  await screen.rerender(<BackgroundTaskPane panelRef={panelRef} surface={surface} />);
  await expect
    .element(page.getByRole("button", { name: /Plan.*Current.*0\/1/ }))
    .toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: /planner/ }).click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef)
      .activeSurfaceId,
  ).toBe("thread:ses_1~plan");
  await expect.element(page.getByRole("button", { name: /Final review.*0\/0/ })).toBeVisible();
  await page.getByRole("button", { name: /Build.*1\/1/ }).click();
  await expect.element(page.getByText("Compiled")).toBeVisible();
  await expect.element(page.getByText("planner")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Stop workflow" }).click();
  expect(paddock.stop.mock.calls).toEqual([[{ threadId: "wf" }]]);
});

it("says a workflow was stopped and counts only the agents that finished", async () => {
  paddock.session = { id: "ses_1", summary: { background: [] } } as unknown as Session;
  const workflow = (
    id: string,
    state: "completed" | "stopped",
    members: ReadonlyArray<"completed" | "stopped">,
  ) =>
    [
      { ...subagent, id, kind: "workflow" as const, agentType: id, state },
      ...members.map((member, n) => ({
        ...subagent,
        id: `${id}_${n}`,
        kind: "workflow_agent" as const,
        parentThreadId: id,
        state: member,
      })),
    ] as Thread[];
  paddock.threads = [
    ...workflow("cut-short", "stopped", ["stopped", "stopped"]),
    ...workflow("went-through", "completed", ["completed", "completed"]),
  ];
  paddock.tasks = [];
  paddock.tasksMore = false;

  await using _screen = await render(
    <ThreadDetailsBackground
      environmentId={EnvironmentId.make("agt_1")}
      threadId={ThreadId.make("ses_1")}
    />,
  );
  await page.getByRole("button", { name: /Completed/ }).click();
  await expect
    .element(page.getByRole("button", { name: /cut-short/ }))
    .toHaveTextContent("cut-shortStopped: 0/2 agents · 1m");
  await expect
    .element(page.getByRole("button", { name: /went-through/ }))
    .toHaveTextContent("went-through2/2 agents · 1m");
});

it("counts what ended from the session's summary and loads older pages of it", async () => {
  paddock.session = {
    id: "ses_1",
    summary: {
      background: [
        { kind: "subagent", direct: true, running: 0, total: 1 },
        { kind: "shell", direct: true, running: 1, total: 61 },
      ],
    },
  } as unknown as Session;
  paddock.threads = [subagent];
  paddock.tasks = [task(0, "running"), ...Array.from({ length: 50 }, (_, n) => task(n + 1))];
  paddock.tasksMore = true;
  paddock.loadMoreTasks.mockClear();

  await using _screen = await render(
    <ThreadDetailsBackground
      environmentId={EnvironmentId.make("agt_1")}
      threadId={ThreadId.make("ses_1")}
    />,
  );
  const shells = page.getByRole("button", { name: /Shells/ });
  const completed = page.getByRole("button", { name: /Completed/ });
  await expect.poll(() => shells.element().textContent).toBe("Shells1");
  await expect.poll(() => completed.element().textContent).toBe("Completed61");

  await completed.click();
  await expect.element(page.getByText("Explore › Map the old module")).toBeInTheDocument();
  await expect.element(page.getByText("make step-50")).toBeInTheDocument();
  await page.getByRole("button", { name: "Load more" }).click();
  expect(paddock.loadMoreTasks).toHaveBeenCalledOnce();
});

it("offers no more pages once every one is loaded", async () => {
  paddock.session = {
    id: "ses_1",
    summary: { background: [{ kind: "shell", direct: true, running: 0, total: 2 }] },
  } as unknown as Session;
  paddock.threads = [];
  paddock.tasks = [task(1), task(2)];
  paddock.tasksMore = false;

  await using _screen = await render(
    <ThreadDetailsBackground
      environmentId={EnvironmentId.make("agt_1")}
      threadId={ThreadId.make("ses_1")}
    />,
  );
  const completed = page.getByRole("button", { name: /Completed/ });
  await expect.poll(() => completed.element().textContent).toBe("Completed2");
  await completed.click();
  await expect.element(page.getByText("make step-2")).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Load more" })).not.toBeInTheDocument();
});
