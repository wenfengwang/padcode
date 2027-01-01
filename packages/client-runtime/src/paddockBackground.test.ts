import type { Task, Thread } from "@paddockai/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  derivePaddockThreadBackground,
  paddockBackgroundTotals,
  paddockPendingBackgroundWork,
  paddockTaskRow,
  paddockWorkflowRow,
  createPaddockBackgroundStops,
} from "./paddockBackground.ts";

const stamp = (iso: string) => ({ occurredAt: iso, recordedAt: iso });
const thread = (overrides: Partial<Thread>): Thread =>
  ({
    id: "agent_1",
    kind: "subagent",
    parentThreadId: "main",
    agentType: "general-purpose",
    description: "Sleep then report",
    prompt: "Run sleep 240",
    background: true,
    state: "running",
    reason: null,
    startedAt: stamp("2026-12-14T10:00:00.000Z"),
    endedAt: null,
    position: "0001",
    ...overrides,
  }) as Thread;
const task = (overrides: Partial<Task>): Task =>
  ({
    id: "task_1",
    threadId: "main",
    kind: "shell",
    command: "sleep 240",
    description: null,
    state: "running",
    reason: null,
    exitCode: null,
    output: null,
    startedAt: stamp("2026-12-14T10:00:05.000Z"),
    endedAt: null,
    position: "0002",
    ...overrides,
  }) as Task;

describe("paddockBackgroundTotals", () => {
  it("counts the running rows, and what ended from the summary's totals less the open work", () => {
    const background = derivePaddockThreadBackground(
      "ses_1",
      [thread({}), thread({ id: "agent_0", state: "completed" })],
      [task({}), task({ id: "task_2", state: "completed" })],
    );
    expect(
      paddockBackgroundTotals(
        {
          background: [
            { kind: "subagent", direct: true, running: 1, total: 5 },
            { kind: "subagent", direct: false, running: 0, total: 7 },
            { kind: "shell", direct: true, running: 1, total: 40 },
            { kind: "monitor", direct: true, running: 0, total: 2 },
          ],
        },
        background,
      ),
    ).toEqual({ agents: 1, shells: 1, monitors: 0, workflows: 0, completed: 45 });
  });

  it("never counts fewer ended than the rows loaded", () => {
    const background = derivePaddockThreadBackground(
      "ses_1",
      [],
      [task({ state: "completed" }), task({ id: "task_2", state: "failed" })],
    );
    expect(paddockBackgroundTotals({ background: [] }, background).completed).toBe(2);
  });
});

describe("paddockTaskRow", () => {
  it("is the row derivePaddockThreadBackground gives the task", () => {
    const ended = task({ state: "completed", exitCode: 0 });
    expect(paddockTaskRow(ended)).toEqual(
      derivePaddockThreadBackground("ses_1", [], [ended]).completed[0],
    );
  });
});

describe("derivePaddockThreadBackground", () => {
  it("lists running child threads as agents and tasks as shells, ended ones as completed", () => {
    const background = derivePaddockThreadBackground(
      "ses_1",
      [
        thread({}),
        thread({ id: "agent_0", state: "idle", endedAt: stamp("2026-12-14T09:00:00.000Z") }),
      ],
      [
        task({}),
        task({ id: "task_2", kind: "monitor", command: null, description: "watch logs" }),
        task({ id: "task_3", kind: "other", state: "completed", exitCode: 0 }),
      ],
    );
    expect(background.agents).toMatchObject([
      {
        kind: "agent",
        id: "agent_1",
        agentType: "general-purpose",
        description: "Sleep then report",
        childThreadId: "ses_1~agent_1",
        status: "running",
        startedAt: "2026-12-14T10:00:00.000Z",
      },
    ]);
    expect(background.shells).toMatchObject([
      { kind: "shell", taskId: "task_1", description: null, command: "sleep 240" },
    ]);
    expect(background.monitors).toMatchObject([{ kind: "monitor", description: "watch logs" }]);
    expect(background.completed.map((row) => row.id)).toEqual(["agent_0", "task_3"]);
  });

  it("counts only direct workflows, with their own members, and stops each as one thread", () => {
    const threads = [
      thread({ id: "wf", kind: "workflow", agentType: "Release" }),
      thread({ id: "old", kind: "workflow", state: "stopped" }),
      thread({ id: "planner", kind: "workflow_agent", parentThreadId: "wf", state: "completed" }),
      thread({ id: "builder", kind: "workflow_agent", parentThreadId: "wf" }),
      thread({ id: "reviewer", kind: "workflow_agent", parentThreadId: "old" }),
      thread({ id: "nested", parentThreadId: "wf" }),
      thread({ id: "ordinary", phase: 1, agentType: "Release" }),
    ];
    const background = derivePaddockThreadBackground("ses_1", threads, []);
    expect(background.workflows).toMatchObject([
      { id: "wf", name: "Release", settled: 1, total: 2 },
    ]);
    expect(background.completed).toMatchObject([
      { kind: "workflow", id: "old", status: "interrupted", settled: 0, total: 1 },
    ]);
    expect(background.agents.map((row) => row.id)).toEqual(["ordinary"]);
    expect(paddockPendingBackgroundWork("ses_1", threads, [])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "subagent", taskId: "wf", childThreadId: "ses_1~wf" }),
      ]),
    );
  });

  it.each([
    ["running", "running", ["completed", "stopped", "running"], 1],
    ["stopped", "interrupted", ["stopped", "killed"], 0],
    ["stopped", "interrupted", ["completed", "failed", "stopped", "running"], 2],
    ["completed", "completed", ["completed", "idle", "running"], 3],
  ] as const)(
    "a %s workflow is %s and counts only the members that finished: %j",
    (state, status, members, settled) => {
      const row = paddockWorkflowRow(
        thread({ id: "wf", kind: "workflow", state }),
        members.map((member, n) =>
          thread({ id: `m${n}`, kind: "workflow_agent", parentThreadId: "wf", state: member }),
        ),
      );
      expect(row).toMatchObject({ status, settled, total: members.length });
    },
  );

  it("carries the end of what each task wrote", () => {
    const output = { text: "tick 3\n", totalBytes: 2048, truncated: true };
    const background = derivePaddockThreadBackground("ses_1", [], [task({ output })]);
    expect(background.shells).toMatchObject([{ taskId: "task_1", output }]);
  });
});

describe("paddockPendingBackgroundWork", () => {
  it("lists the background subagents of the main thread and every running task by its kind", () => {
    const pending = paddockPendingBackgroundWork(
      "ses_1",
      [
        thread({}),
        thread({ id: "agent_fg", background: false }),
        thread({ id: "agent_nested", parentThreadId: "agent_1" }),
      ],
      [
        task({ id: "task_sub", threadId: "agent_1" }),
        task({ id: "task_mon", kind: "monitor", command: null, description: "watch logs" }),
        task({ id: "task_other", kind: "other", command: null }),
        task({ id: "task_done", state: "completed" }),
      ],
    );
    expect(pending).toEqual([
      {
        taskId: "agent_1",
        kind: "subagent",
        description: "Sleep then report",
        childThreadId: "ses_1~agent_1",
      },
      { taskId: "task_sub", kind: "command", description: "sleep 240", command: "sleep 240" },
      { taskId: "task_other", kind: "background_task" },
      { taskId: "task_mon", kind: "monitor", description: "watch logs" },
    ]);
  });

  it("lists only a child thread's own running tasks on the child thread", () => {
    const pending = paddockPendingBackgroundWork(
      "ses_1~agent_1",
      [thread({}), thread({ id: "agent_nested", parentThreadId: "agent_1" })],
      [task({ id: "task_sub", threadId: "agent_1" }), task({ id: "task_main" })],
    );
    expect(pending).toEqual([
      { taskId: "task_sub", kind: "command", description: "sleep 240", command: "sleep 240" },
    ]);
  });
});

describe("Paddock background stops", () => {
  const work = [
    { kind: "subagent", taskId: "same" },
    { kind: "command", taskId: "same" },
    { kind: "monitor", taskId: "logs" },
  ] as const;

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
  });

  it("claims each distinct stop target before sending and isolates synchronous failures", async () => {
    const stops = createPaddockBackgroundStops();
    const stop = vi.fn(async (_target: { threadId: string } | { taskId: string }) => {});
    const error = new Error("gone");
    stop.mockImplementationOnce(() => {
      throw error;
    });
    const result = await stops.send("session", stop, [
      ...work,
      work[0],
      { kind: "background_task", taskId: "same" },
    ]);
    expect(stop.mock.calls).toEqual([
      [{ threadId: "same" }],
      [{ taskId: "same" }],
      [{ taskId: "logs" }],
    ]);
    expect(result).toMatchObject({ failed: [work[0]], total: 3, cause: error });
    await stops.send("session", stop, work);
    expect(stop.mock.calls.slice(3)).toEqual([[{ threadId: "same" }]]);
    await stops.send("other", stop, [work[1]]);
    expect(stop.mock.calls.slice(4)).toEqual([[{ taskId: "same" }]]);
  });

  it("keeps a pending batch locked and gives accepted retries their own window", async () => {
    const stops = createPaddockBackgroundStops();
    const late = Promise.withResolvers<void>();
    const stop = vi.fn(async (_target: { threadId: string } | { taskId: string }) => {});
    stop
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("gone"));
    const first = stops.send("s", stop, work);
    await vi.advanceTimersByTimeAsync(10_000);
    await stops.send("s", stop, work);
    expect(stop).toHaveBeenCalledTimes(3);
    late.resolve();
    expect(await first).toMatchObject({ failed: [work[2]], total: 3 });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(9_999);
    await stops.send("s", stop, work);
    expect(stop.mock.calls.slice(3)).toEqual([[{ taskId: "logs" }]]);
    await vi.advanceTimersByTimeAsync(1);
    await stops.send("s", stop, work);
    expect(stop.mock.calls.slice(4)).toEqual([[{ threadId: "same" }], [{ taskId: "same" }]]);
  });

  it("forgets departed work and ignores older responses and deadlines for a reused id", async () => {
    const stops = createPaddockBackgroundStops();
    const late = Promise.withResolvers<void>();
    const stop = vi.fn(async () => {});
    stop.mockRejectedValueOnce(new Error("failed"));
    await stops.send("s", stop, work);
    stops.retain("s", () => false);
    expect(stops.read("s").size).toBe(0);
    stop.mockReturnValueOnce(late.promise);
    const pending = stops.send("s", stop, work);
    stops.retain("s", () => false);
    await vi.advanceTimersByTimeAsync(1);
    await stops.send("s", stop, work);
    late.reject(new Error("stale"));
    expect(await pending).toBeNull();
    await vi.advanceTimersByTimeAsync(9_999);
    await stops.send("s", stop, work);
    expect(stop).toHaveBeenCalledTimes(9);
  });
});
