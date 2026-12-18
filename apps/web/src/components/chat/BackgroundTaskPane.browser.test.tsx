import "~/index.css";

import type { Task } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { BackgroundTaskPane } from "./BackgroundTaskPane";

const paddock = vi.hoisted(() => ({
  canOperate: true,
  tasks: [] as unknown[],
  held: [] as unknown[],
  stop: vi.fn(async (_target: unknown) => {}),
}));

// The session's view holds `held`; useTask reads any other task by id, as Paddock's lists do.
vi.mock(import("@paddockai/react"), async (original) => ({
  ...(await original()),
  useTasks: () => paddock.held as readonly Task[],
  useTask: (taskId: string) => {
    const task = (paddock.tasks as Task[]).find((candidate) => candidate.id === taskId);
    return { task, canStop: task?.state === "running" };
  },
}));
vi.mock(import("~/state/paddockThread"), async (original) => ({
  ...(await original()),
  usePaddockThread: () =>
    ({ session: { id: "ses_1" }, stop: paddock.stop }) as unknown as ReturnType<
      Awaited<ReturnType<typeof original>>["usePaddockThread"]
    >,
}));
vi.mock(import("~/state/agents"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    agentAccessAtom: (() =>
      Atom.make({
        canReadFiles: true,
        canWriteFiles: true,
        canOperateThreads: paddock.canOperate,
        canUseTerminal: true,
        canReadUsage: true,
        isPending: false,
        error: null,
      })) as never,
  };
});

const stamp = (iso: string) => ({ occurredAt: iso, recordedAt: iso });

function setup(canOperate: boolean) {
  paddock.canOperate = canOperate;
  paddock.stop.mockClear();
  paddock.held = [];
  paddock.tasks = [
    {
      id: "task_1",
      threadId: "agent_1",
      kind: "shell",
      command: "tail -f build.log",
      description: "Watch the build",
      state: "running",
      reason: null,
      exitCode: null,
      output: { text: "step 41\nstep 42\n", totalBytes: 9000, truncated: true },
      startedAt: stamp("2026-12-14T10:00:00.000Z"),
      endedAt: null,
      position: "0001",
    },
  ];
}

const pane = (
  <BackgroundTaskPane
    panelRef={{ environmentId: EnvironmentId.make("agt_1"), threadId: ThreadId.make("ses_1") }}
    surface={{
      id: "background-task:ses_1:task_1",
      kind: "background-task",
      threadId: ThreadId.make("ses_1"),
      itemId: "task_1",
      title: "Watch the build",
    }}
  />
);

it("shows the end of a Paddock task's output and stops it with the agent's access", async () => {
  setup(true);
  await using _screen = await render(pane);
  await expect.element(page.getByText("Earlier output not shown")).toBeVisible();
  await expect.element(page.getByText(/step 42/)).toBeVisible();
  await page.getByRole("button", { name: "Stop" }).click();
  expect(paddock.stop).toHaveBeenCalledWith({ taskId: "task_1" });
});

it("offers no Stop without access to operate the agent's threads", async () => {
  setup(false);
  await using _screen = await render(pane);
  await expect.element(page.getByText(/step 42/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop" })).not.toBeInTheDocument();
});

it("shows a finished task the session's view does not hold, read by its id", async () => {
  setup(true);
  paddock.tasks = [
    {
      ...(paddock.tasks[0] as Task),
      id: "task_1",
      state: "completed",
      exitCode: 0,
      output: { text: "built\n", totalBytes: 6, truncated: false },
      endedAt: stamp("2026-12-14T10:05:00.000Z"),
    },
  ];
  await using _screen = await render(pane);
  await expect.element(page.getByText("tail -f build.log")).toBeVisible();
  await expect.element(page.getByText(/built/)).toBeVisible();
  await expect
    .element(page.getByText("This background task is no longer available."))
    .not.toBeInTheDocument();
});
