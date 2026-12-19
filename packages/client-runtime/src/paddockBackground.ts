import type { SessionSummary, Task, TaskOutput, Thread } from "@paddockai/client";
import type { useSession } from "@paddockai/react";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Subagent,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { paddockChildThreadId, parsePaddockChildThreadId } from "./paddockChildThreadRef.ts";
import {
  paddockMainChildThreads,
  paddockWorkflowMembers,
  paddockWorkflowName,
} from "./paddockChildThreads.ts";
import {
  BACKGROUND_TASK_KIND,
  paddockTaskStatus,
  paddockThreadStatus,
  stampTime,
} from "./paddockTimeline.ts";
import { promptTitle } from "./state/subagentRuntime.ts";

export interface BackgroundTiming {
  readonly status: OrchestrationV2Subagent["status"];
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface BackgroundAgentRow extends BackgroundTiming {
  readonly kind: "agent";
  readonly id: string;
  readonly agentType: string | null;
  readonly description: string;
  readonly childThreadId: ThreadId | null;
}

export interface BackgroundWorkflowRow extends BackgroundTiming {
  readonly kind: "workflow";
  readonly id: string;
  readonly name: string;
  readonly settled: number;
  readonly total: number;
}

export interface BackgroundTaskRow extends BackgroundTiming {
  readonly kind: Task["kind"];
  /** The command item's id, or the task's id when only the roster knows it. */
  readonly id: string;
  readonly itemId: TurnItemId | null;
  readonly taskId: string;
  readonly description: string | null;
  readonly command: string | null;
  readonly exitCode: number | null;
  /** The end of what the task wrote, where its harness reports it. */
  readonly output: TaskOutput | null;
}

export type BackgroundRow = BackgroundAgentRow | BackgroundWorkflowRow | BackgroundTaskRow;

/** A thread's background work: what runs now by kind, oldest first, and what ended, newest first. */
export interface ThreadBackground {
  readonly agents: ReadonlyArray<BackgroundAgentRow>;
  readonly shells: ReadonlyArray<BackgroundTaskRow>;
  readonly monitors: ReadonlyArray<BackgroundTaskRow>;
  readonly workflows: ReadonlyArray<BackgroundWorkflowRow>;
  readonly completed: ReadonlyArray<BackgroundRow>;
}

export function groupThreadBackground(rows: ReadonlyArray<BackgroundRow>): ThreadBackground {
  const running = rows
    .filter((row) => isOrchestrationV2WorkActive(row.status))
    .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
  const of = <Kind extends BackgroundRow["kind"]>(kind: Kind) =>
    running.filter((row): row is Extract<BackgroundRow, { kind: Kind }> => row.kind === kind);
  return {
    agents: of("agent"),
    shells: running.filter(
      (row): row is BackgroundTaskRow => row.kind === "shell" || row.kind === "other",
    ),
    monitors: running.filter((row): row is BackgroundTaskRow => row.kind === "monitor"),
    workflows: of("workflow"),
    completed: rows
      .filter((row) => !isOrchestrationV2WorkActive(row.status))
      .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? "")),
  };
}

export function hasThreadBackground(background: ThreadBackground): boolean {
  return (
    background.agents.length +
      background.shells.length +
      background.monitors.length +
      background.workflows.length +
      background.completed.length >
    0
  );
}

const stamp = (value: Thread["startedAt"]) =>
  value === null ? null : DateTime.formatIso(stampTime(value));

/** A Paddock task as a background row. */
export function paddockTaskRow(task: Task): BackgroundTaskRow {
  return {
    kind: task.kind,
    id: task.id,
    itemId: null,
    taskId: task.id,
    description: task.description?.trim() || null,
    command: task.command,
    exitCode: task.exitCode,
    output: task.output,
    status: paddockTaskStatus(task.state),
    startedAt: stamp(task.startedAt),
    completedAt: stamp(task.endedAt),
  };
}

export function paddockWorkflowRow(
  thread: Thread,
  members: ReadonlyArray<Thread>,
): BackgroundWorkflowRow {
  const status = paddockThreadStatus(thread.state);
  return {
    kind: "workflow",
    id: thread.id,
    name: paddockWorkflowName(thread),
    status,
    startedAt: stamp(thread.startedAt),
    completedAt: stamp(thread.endedAt),
    total: members.length,
    settled: isOrchestrationV2WorkActive(status)
      ? members.filter((member) => !isOrchestrationV2WorkActive(paddockThreadStatus(member.state)))
          .length
      : members.length,
  };
}

function paddockAgentRow(sessionId: string, thread: Thread): BackgroundAgentRow {
  return {
    kind: "agent",
    id: thread.id,
    agentType: thread.agentType,
    description:
      thread.description?.trim() || (thread.prompt ? promptTitle(thread.prompt) : thread.id),
    childThreadId: paddockChildThreadId({ sessionId, threadId: thread.id }),
    status: paddockThreadStatus(thread.state),
    startedAt: stamp(thread.startedAt),
    completedAt: stamp(thread.endedAt),
  };
}

/** Only direct children get rows. A workflow's members count toward its progress instead. */
export function derivePaddockThreadBackground(
  sessionId: string,
  threads: ReadonlyArray<Thread>,
  tasks: ReadonlyArray<Task>,
): ThreadBackground {
  const members = paddockWorkflowMembers(threads);
  const rows: BackgroundRow[] = paddockMainChildThreads(threads).map((thread) =>
    thread.kind === "workflow"
      ? paddockWorkflowRow(thread, members.get(thread.id) ?? [])
      : paddockAgentRow(sessionId, thread),
  );
  for (const task of tasks) rows.push(paddockTaskRow(task));
  return groupThreadBackground(rows);
}

/** How many rows each category of a thread's background work has in all, loaded or not. */
export type ThreadBackgroundTotals = Readonly<Record<keyof ThreadBackground, number>>;

/**
 * The totals of a Paddock session's background work as `derivePaddockThreadBackground` groups its
 * main thread's child threads and every task. The open work is always loaded, so the running
 * categories count their rows; what ended is every child thread and task the summary's `children`
 * counts, less the open ones, or the ended rows when more of them are loaded.
 */
export function paddockBackgroundTotals(
  summary: Pick<SessionSummary, "children">,
  background: ThreadBackground,
): ThreadBackgroundTotals {
  const started =
    summary.children.threads.reduce((sum, group) => sum + (group.direct ? group.count : 0), 0) +
    summary.children.tasks.reduce((sum, group) => sum + group.count, 0);
  const open =
    background.agents.length +
    background.shells.length +
    background.monitors.length +
    background.workflows.length;
  return {
    agents: background.agents.length,
    shells: background.shells.length,
    monitors: background.monitors.length,
    workflows: background.workflows.length,
    completed: Math.max(background.completed.length, started - open),
  };
}

/**
 * A Paddock thread's pending background work: on the session's main thread, its background child
 * threads and every running task; on a child thread (`threadId` a child thread id), its own tasks.
 */
export function paddockPendingBackgroundWork(
  threadId: string,
  threads: Iterable<Thread>,
  tasks: ReadonlyArray<Task>,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  const child = parsePaddockChildThreadId(threadId);
  const background = groupThreadBackground(
    child === null
      ? [
          ...paddockMainChildThreads(threads)
            .filter((thread) => thread.background !== false)
            .map((thread) => paddockAgentRow(threadId, thread)),
          ...tasks.map(paddockTaskRow),
        ]
      : tasks.filter((task) => task.threadId === child.threadId).map(paddockTaskRow),
  );
  return [
    ...background.agents.map((row): OrchestrationV2PendingBackgroundTask => ({
      taskId: row.id,
      kind: "subagent",
      description: row.description,
      ...(row.childThreadId === null ? {} : { childThreadId: row.childThreadId }),
    })),
    ...[...background.shells, ...background.monitors].map(
      (row): OrchestrationV2PendingBackgroundTask => {
        const description = row.description ?? row.command;
        return {
          taskId: row.taskId,
          kind: BACKGROUND_TASK_KIND[row.kind],
          ...(description ? { description } : {}),
          ...(row.command === null ? {} : { command: row.command }),
        };
      },
    ),
  ];
}

/**
 * Stops pieces of a Paddock session's background work together: a subagent by its thread, the
 * rest by their task. Rejects with the first failure.
 */
export async function stopPaddockBackgroundWork(
  stop: ReturnType<typeof useSession>["stop"],
  work: ReadonlyArray<{
    readonly kind: OrchestrationV2PendingBackgroundTask["kind"] | BackgroundTaskRow["kind"];
    readonly taskId: string;
  }>,
): Promise<void> {
  await Promise.all(
    work.map(({ kind, taskId }) => stop(kind === "subagent" ? { threadId: taskId } : { taskId })),
  );
}
