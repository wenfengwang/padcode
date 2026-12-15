import type { Task, Thread } from "@paddockai/client";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  derivePaddockThreadBackground,
  type BackgroundProjection,
  canStopSubagent,
  deriveThreadBackground,
  hasThreadBackground,
  workflowAgents,
  workflowPhases,
} from "./threadDetailsBackground.logic";

type Subagent = BackgroundProjection["subagents"][number];
type TurnItem = BackgroundProjection["turnItems"][number];
type PendingTask = NonNullable<
  BackgroundProjection["providerThreads"][number]["pendingBackgroundTasks"]
>[number];

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-06T10:${String(minute).padStart(2, "0")}:00.000Z`);

type Overrides = { readonly id: string } & Record<string, unknown>;

function subagent(overrides: Overrides): Subagent {
  return {
    threadId: "thread-1",
    runId: "run-1",
    parentNodeId: "node-root",
    origin: "provider_native",
    driver: "paddock",
    providerInstanceId: "paddock",
    providerThreadId: null,
    childThreadId: `child-${overrides.id}`,
    nativeTaskRef: { driver: "paddock", nativeId: `native-${overrides.id}`, strength: "strong" },
    prompt: "Look around the repository",
    title: null,
    model: null,
    status: "running",
    result: null,
    startedAt: at(0),
    completedAt: null,
    updatedAt: at(0),
    ...overrides,
  } as Subagent;
}

function command(overrides: Overrides): TurnItem {
  return {
    type: "command_execution",
    threadId: "thread-1",
    runId: null,
    nodeId: null,
    nativeItemRef: { driver: "paddock", nativeId: `task-${overrides.id}`, strength: "strong" },
    title: null,
    input: "sleep 120",
    status: "running",
    startedAt: at(0),
    completedAt: null,
    updatedAt: at(0),
    ...overrides,
  } as TurnItem;
}

function projection(
  parts: Partial<{
    subagents: Subagent[];
    turnItems: TurnItem[];
    pending: PendingTask[];
  }>,
): BackgroundProjection {
  return {
    subagents: parts.subagents ?? [],
    turnItems: parts.turnItems ?? [],
    providerThreads: [{ pendingBackgroundTasks: parts.pending ?? [] }],
  } as BackgroundProjection;
}

describe("deriveThreadBackground", () => {
  it("is empty for a thread with no background work", () => {
    const background = deriveThreadBackground(projection({}));
    expect(hasThreadBackground(background)).toBe(false);
  });

  it("sorts running work into its category, oldest first, and ended work into Completed", () => {
    const background = deriveThreadBackground(
      projection({
        subagents: [
          subagent({ id: "late", agentType: "Explore", title: "Find tests", startedAt: at(5) }),
          subagent({ id: "early", title: "Read docs", startedAt: at(1) }),
          subagent({
            id: "done",
            status: "completed",
            startedAt: at(0),
            completedAt: at(3),
          }),
        ],
        turnItems: [
          command({ id: "shell", title: "Wait two minutes" }),
          command({ id: "monitor", monitor: true, input: "tail -f log" }),
          command({ id: "exited", status: "failed", exitCode: 2, completedAt: at(7) }),
        ],
      }),
    );

    expect(background.agents.map((row) => row.id)).toEqual(["early", "late"]);
    expect(background.agents[1]).toMatchObject({
      agentType: "Explore",
      description: "Find tests",
      childThreadId: "child-late",
    });
    expect(background.shells).toEqual([
      expect.objectContaining({ id: "shell", taskId: "task-shell", label: "Wait two minutes" }),
    ]);
    expect(background.monitors).toEqual([
      expect.objectContaining({ id: "monitor", label: "tail -f log", command: "tail -f log" }),
    ]);
    expect(background.completed.map((row) => row.id)).toEqual(["exited", "done"]);
    expect(background.completed[0]).toMatchObject({ kind: "shell", exitCode: 2 });
  });

  it("lists a workflow under Workflows, not Agents, with its settled agent count", () => {
    const background = deriveThreadBackground(
      projection({
        subagents: [
          subagent({
            id: "workflow",
            agentType: "review",
            workflow: {
              name: "review",
              phases: [],
              agents: [
                { index: 0, label: "critic-1", state: "completed" },
                { index: 1, label: "critic-2", state: "failed" },
                { index: 2, label: "judge", state: "running" },
              ],
            },
          }),
        ],
      }),
    );

    expect(background.agents).toEqual([]);
    expect(background.workflows).toEqual([
      expect.objectContaining({ id: "workflow", name: "review", settled: 2, total: 3 }),
    ]);
  });

  it("skips commands that belong to a turn and tasks that run in another environment", () => {
    const background = deriveThreadBackground(
      projection({
        subagents: [
          subagent({
            id: "remote",
            remoteChild: { environmentId: "env-2", threadId: "thread-2", label: "Other" },
          }),
        ],
        turnItems: [command({ id: "in-turn", nodeId: "node-1" })],
      }),
    );

    expect(hasThreadBackground(background)).toBe(false);
  });

  it("keeps a running task the loaded history no longer holds", () => {
    const background = deriveThreadBackground(
      projection({
        turnItems: [command({ id: "seen" })],
        pending: [
          { kind: "command", taskId: "task-seen", itemId: "seen", command: "sleep 120" },
          { kind: "monitor", taskId: "task-old", itemId: "old", description: "Watch CI" },
          { kind: "subagent", taskId: "agent-1" },
        ] as PendingTask[],
      }),
    );

    expect(background.shells.map((row) => [row.id, row.itemId])).toEqual([["seen", "seen"]]);
    expect(background.monitors).toEqual([
      expect.objectContaining({
        id: "old",
        itemId: "old",
        taskId: "task-old",
        label: "Watch CI",
        startedAt: null,
      }),
    ]);
  });

  it("lists a running subagent only the roster knows under Agents", () => {
    const background = deriveThreadBackground(
      projection({
        subagents: [subagent({ id: "recorded" })],
        pending: [
          { kind: "subagent", taskId: "native-recorded" },
          { kind: "subagent", taskId: "by-child", childThreadId: "child-recorded" },
          { kind: "subagent", taskId: "nested", parentTaskId: "native-recorded" },
          {
            kind: "subagent",
            taskId: "adopted",
            description: "Fix the daemon upgrade",
            childThreadId: "child-adopted",
          },
        ] as PendingTask[],
      }),
    );

    expect(background.agents.map((row) => row.id)).toEqual(["adopted", "recorded"]);
    expect(background.agents[0]).toMatchObject({
      kind: "agent",
      description: "Fix the daemon upgrade",
      childThreadId: "child-adopted",
      status: "running",
      startedAt: null,
    });
  });

  it("counts the roster's background tasks under Shells and its agents once per child thread", () => {
    const background = deriveThreadBackground(
      projection({
        pending: [
          { kind: "background_task", taskId: "task-build", description: "Build the app" },
          { kind: "subagent", taskId: "agent-1", childThreadId: "child-1" },
          { kind: "subagent", taskId: "agent-1-follow-up", childThreadId: "child-1" },
        ] as PendingTask[],
      }),
    );

    expect(background.shells).toEqual([
      expect.objectContaining({
        kind: "shell",
        id: "task-build",
        taskId: "task-build",
        label: "Build the app",
        status: "running",
      }),
    ]);
    expect(background.agents.map((row) => row.id)).toEqual(["agent-1"]);
  });

  it("keeps a subagent the roster still runs under Agents after a restart ended its record", () => {
    const background = deriveThreadBackground(
      projection({
        subagents: [
          subagent({ id: "cut", status: "cancelled", completedAt: at(2) }),
          subagent({ id: "done", status: "completed", completedAt: at(3) }),
        ],
        pending: [{ kind: "subagent", taskId: "native-cut" }] as PendingTask[],
      }),
    );

    expect(background.agents).toEqual([
      expect.objectContaining({ id: "cut", status: "running", completedAt: null }),
    ]);
    expect(background.completed.map((row) => row.id)).toEqual(["done"]);
  });
});

describe("workflowAgents", () => {
  it("ends the agents still open when their workflow ends, and keeps the settled ones", () => {
    const workflow = subagent({
      id: "workflow",
      status: "cancelled",
      completedAt: at(4),
      workflow: {
        name: "review",
        phases: [],
        agents: [
          { index: 0, label: "critic", state: "completed", startedAt: 0, completedAt: 60_000 },
          { index: 1, label: "judge", state: "running", startedAt: 0 },
          { index: 2, label: "summary", state: "queued" },
        ],
      },
    });

    expect(workflowAgents(workflow).map((agent) => [agent.status, agent.completedAt])).toEqual([
      ["completed", "1970-01-01T00:01:00.000Z"],
      ["cancelled", "2026-12-06T10:04:00.000Z"],
      ["cancelled", "2026-12-06T10:04:00.000Z"],
    ]);
    expect(deriveThreadBackground(projection({ subagents: [workflow] })).completed).toEqual([
      expect.objectContaining({ id: "workflow", settled: 3, total: 3 }),
    ]);
  });

  it("keeps a running workflow's agents as they are", () => {
    const workflow = subagent({
      id: "workflow",
      workflow: {
        name: "review",
        phases: [],
        agents: [
          { index: 0, label: "critic", state: "running", startedAt: 0 },
          { index: 1, label: "judge", state: "queued" },
        ],
      },
    });

    expect(workflowAgents(workflow).map((agent) => agent.status)).toEqual(["running", "pending"]);
  });
});

describe("workflowPhases", () => {
  const phases = [
    { index: 1, title: "Find" },
    { index: 2, title: "Review" },
    { index: 3, title: "Report" },
  ];
  const agents = [
    { index: 0, label: "finder", state: "completed", phaseIndex: 1, result: "found 3" },
    { index: 1, label: "critic", state: "failed", phaseIndex: 2, result: "API error" },
    {
      index: 2,
      label: "judge",
      state: "running",
      phaseIndex: 2,
      model: "claude-haiku-5-5",
      totalTokens: 1200,
    },
    { index: 3, label: "stray", state: "completed" },
  ];

  it("groups the agents by phase and marks the phase a running workflow is in", () => {
    const view = workflowPhases(
      subagent({ id: "workflow", workflow: { name: "review", phases, agents } }),
    );

    expect(view.phases.map((phase) => [phase.title, phase.settled, phase.agents.length])).toEqual([
      ["Find", 1, 1],
      ["Review", 1, 2],
      ["Report", 0, 0],
    ]);
    expect(view.current).toBe(2);
    expect(view.unphased.map((agent) => agent.label)).toEqual(["stray"]);
    expect(view.phases[1]!.agents).toEqual([
      expect.objectContaining({ label: "critic", result: null, error: "API error" }),
      expect.objectContaining({
        label: "judge",
        model: "claude-haiku-5-5",
        totalTokens: 1200,
        result: null,
      }),
    ]);
    expect(view.phases[0]!.agents[0]).toMatchObject({ result: "found 3", error: null });
  });

  it("takes the phase the provider reports the workflow is in", () => {
    const view = workflowPhases(
      subagent({ id: "workflow", workflow: { name: "review", phases, phase: 3, agents } }),
    );

    expect(view.current).toBe(3);
  });

  it("has no current phase once the workflow ends", () => {
    const view = workflowPhases(
      subagent({
        id: "workflow",
        status: "completed",
        completedAt: at(4),
        workflow: { name: "review", phases, agents },
      }),
    );

    expect(view.current).toBeNull();
  });
});

describe("canStopSubagent", () => {
  it("stops a running Paddock or Claude subagent that has a strong native ref", () => {
    expect(canStopSubagent(subagent({ id: "a" }))).toBe(true);
    expect(canStopSubagent(subagent({ id: "a", driver: "claudeAgent" }))).toBe(true);
  });

  it("does not stop ended work, other drivers, or subagents without a native ref", () => {
    expect(canStopSubagent(subagent({ id: "a", status: "completed" }))).toBe(false);
    expect(canStopSubagent(subagent({ id: "a", driver: "codex" }))).toBe(false);
    expect(canStopSubagent(subagent({ id: "a", nativeTaskRef: null }))).toBe(false);
    expect(canStopSubagent(subagent({ id: "a", runId: null }))).toBe(false);
  });

  it("does not stop a single workflow agent, which runs under no run of its own", () => {
    expect(canStopSubagent(subagent({ id: "a", threadId: "workflow-thread", runId: null }))).toBe(
      false,
    );
  });
});

describe("derivePaddockThreadBackground", () => {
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
      threadId: "agent_1",
      kind: "shell",
      command: "sleep 240",
      description: null,
      state: "running",
      reason: null,
      exitCode: null,
      startedAt: stamp("2026-12-14T10:00:05.000Z"),
      endedAt: null,
      position: "0002",
      ...overrides,
    }) as Task;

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
      { kind: "shell", taskId: "task_1", label: "sleep 240", status: "running" },
    ]);
    expect(background.monitors).toMatchObject([{ kind: "monitor", label: "watch logs" }]);
    expect(background.completed.map((row) => row.id)).toEqual(["agent_0", "task_3"]);
  });
});
