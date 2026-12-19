import type { Task, Thread } from "@paddockai/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  derivePaddockThreadBackground,
  paddockBackgroundTotals,
  paddockPendingBackgroundWork,
  paddockTaskRow,
  stopPaddockBackgroundWork,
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
  it("counts the running rows, and what ended from the summary's children less the open work", () => {
    const background = derivePaddockThreadBackground(
      "ses_1",
      [thread({}), thread({ id: "agent_0", state: "completed" })],
      [task({}), task({ id: "task_2", state: "completed" })],
    );
    expect(
      paddockBackgroundTotals(
        {
          children: {
            threads: [
              { kind: "subagent", direct: true, count: 5 },
              { kind: "subagent", direct: false, count: 7 },
            ],
            tasks: [
              { kind: "shell", count: 40 },
              { kind: "monitor", count: 2 },
            ],
          },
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
    expect(
      paddockBackgroundTotals({ children: { threads: [], tasks: [] } }, background).completed,
    ).toBe(2);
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
      { kind: "workflow", id: "old", status: "interrupted", settled: 1, total: 1 },
    ]);
    expect(background.agents.map((row) => row.id)).toEqual(["ordinary"]);
    expect(paddockPendingBackgroundWork("ses_1", threads, [])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "subagent", taskId: "wf", childThreadId: "ses_1~wf" }),
      ]),
    );
  });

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

describe("stopPaddockBackgroundWork", () => {
  it("stops a subagent by its thread and a task by its id, and fails when one fails", async () => {
    const stop = vi.fn(async (_target: { threadId: string } | { taskId: string }) => {});
    await stopPaddockBackgroundWork(stop, [
      { kind: "subagent", taskId: "agent_1" },
      { kind: "shell", taskId: "task_1" },
    ]);
    expect(stop.mock.calls).toEqual([[{ threadId: "agent_1" }], [{ taskId: "task_1" }]]);
    stop.mockRejectedValueOnce(new Error("gone"));
    await expect(
      stopPaddockBackgroundWork(stop, [{ kind: "monitor", taskId: "task_2" }]),
    ).rejects.toThrow("gone");
  });
});
