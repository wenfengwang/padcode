import "~/index.css";

import type { Session, Task, Thread } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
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
  threads: [] as unknown[],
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
  useThreadList: (() => list(paddock.threads, false, async () => {})) as never,
  useTaskList: (() => list([], paddock.tasksMore, paddock.loadMoreTasks)) as never,
  useTasks: () => paddock.tasks as readonly Task[],
}));
vi.mock(import("~/state/paddockThread"), async (original) => ({
  ...(await original()),
  usePaddockThread: (() => ({ session: { id: "ses_1" } })) as never,
  usePaddockThreadTimeline: () => null,
}));

it("counts what ended from the session's summary and loads older pages of it", async () => {
  paddock.session = {
    id: "ses_1",
    summary: {
      children: {
        threads: [{ kind: "subagent", direct: true, count: 1 }],
        tasks: [{ kind: "shell", count: 61 }],
      },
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
    summary: { children: { threads: [], tasks: [{ kind: "shell", count: 2 }] } },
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
