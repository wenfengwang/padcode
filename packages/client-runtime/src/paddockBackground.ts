import type { Task, TaskOutput, Thread } from "@paddockai/client";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Subagent,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { paddockChildThreadId } from "./paddockChildThreadRef.ts";
import { paddockTaskStatus, paddockThreadStatus, stampTime } from "./paddockTimeline.ts";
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
  readonly kind: "shell" | "monitor";
  /** The command item's id, or the task's id when only the roster knows it. */
  readonly id: string;
  readonly itemId: TurnItemId | null;
  readonly taskId: string;
  readonly label: string;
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
    shells: of("shell"),
    monitors: of("monitor"),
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

/**
 * A Paddock session's background work: the child threads given as agents, and the tasks given,
 * whichever thread runs them, as shells and monitors. Finer task kinds wait for Paddock to report
 * them (paddock#731).
 */
export function derivePaddockThreadBackground(
  sessionId: string,
  threads: ReadonlyArray<Thread>,
  tasks: ReadonlyArray<Task>,
): ThreadBackground {
  const stamp = (value: Thread["startedAt"]) =>
    value === null ? null : DateTime.formatIso(stampTime(value));
  const rows: BackgroundRow[] = threads.map((thread) => ({
    kind: "agent",
    id: thread.id,
    agentType: thread.agentType,
    description:
      thread.description?.trim() || (thread.prompt ? promptTitle(thread.prompt) : thread.id),
    childThreadId: paddockChildThreadId({ sessionId, threadId: thread.id }),
    status: paddockThreadStatus(thread.state),
    startedAt: stamp(thread.startedAt),
    completedAt: stamp(thread.endedAt),
  }));
  for (const task of tasks) {
    rows.push({
      kind: task.kind === "monitor" ? "monitor" : "shell",
      id: task.id,
      itemId: null,
      taskId: task.id,
      label: task.description?.trim() || task.command || task.id,
      command: task.command,
      exitCode: task.exitCode,
      output: task.output,
      status: paddockTaskStatus(task.state),
      startedAt: stamp(task.startedAt),
      completedAt: stamp(task.endedAt),
    });
  }
  return groupThreadBackground(rows);
}

/**
 * What runs of a Paddock session's background, as the pending work a thread's status line and
 * Background work sheet list. A subagent's task id is its thread's id in the session.
 */
export function paddockPendingBackgroundWork(
  background: ThreadBackground,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return [
    ...background.agents.map((row): OrchestrationV2PendingBackgroundTask => ({
      taskId: row.id,
      kind: "subagent",
      description: row.description,
      ...(row.childThreadId === null ? {} : { childThreadId: row.childThreadId }),
    })),
    ...[...background.shells, ...background.monitors].map(
      (row): OrchestrationV2PendingBackgroundTask => ({
        taskId: row.taskId,
        kind: row.kind === "monitor" ? "monitor" : "command",
        description: row.label,
        ...(row.command === null ? {} : { command: row.command }),
      }),
    ),
  ];
}

/** What a Paddock session's Stop takes: one of its child threads by its id there, or a task. */
export type PaddockStopTarget = { readonly threadId: string } | { readonly taskId: string };

/**
 * Stops pieces of a Paddock session's background work together: a subagent by its thread, the
 * rest by their task. Rejects with the first failure.
 */
export async function stopPaddockBackgroundWork(
  stop: (target: PaddockStopTarget) => Promise<void>,
  work: ReadonlyArray<{
    readonly kind: OrchestrationV2PendingBackgroundTask["kind"] | BackgroundTaskRow["kind"];
    readonly taskId: string;
  }>,
): Promise<void> {
  await Promise.all(
    work.map(({ kind, taskId }) => stop(kind === "subagent" ? { threadId: taskId } : { taskId })),
  );
}
