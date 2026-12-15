import type { Task, Thread } from "@paddockai/client";
import {
  paddockTaskStatus,
  paddockThreadStatus,
  stampTime,
} from "@t3tools/client-runtime/paddock-timeline";
import { paddockChildThreadId } from "@t3tools/client-runtime/paddock-child-threads";
import { promptTitle } from "@t3tools/client-runtime/state/subagentRuntime";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

type Status = OrchestrationV2Subagent["status"];

interface BackgroundTiming {
  readonly status: Status;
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

export interface BackgroundWorkflowAgent extends BackgroundTiming {
  readonly index: number;
  readonly label: string;
  readonly childThreadId: ThreadId | null;
  readonly phaseIndex: number | null;
  readonly model: string | null;
  readonly totalTokens: number | null;
  readonly result: string | null;
  readonly error: string | null;
}

export interface BackgroundWorkflowPhase {
  readonly index: number;
  readonly title: string;
  readonly agents: ReadonlyArray<BackgroundWorkflowAgent>;
  readonly settled: number;
}

export interface BackgroundWorkflowPhases {
  readonly phases: ReadonlyArray<BackgroundWorkflowPhase>;
  readonly current: number | null;
  readonly unphased: ReadonlyArray<BackgroundWorkflowAgent>;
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
}

export type BackgroundRow = BackgroundAgentRow | BackgroundWorkflowRow | BackgroundTaskRow;

export interface ThreadBackground {
  readonly agents: ReadonlyArray<BackgroundAgentRow>;
  readonly shells: ReadonlyArray<BackgroundTaskRow>;
  readonly monitors: ReadonlyArray<BackgroundTaskRow>;
  readonly workflows: ReadonlyArray<BackgroundWorkflowRow>;
  readonly completed: ReadonlyArray<BackgroundRow>;
}

export type BackgroundProjection = Pick<ThreadStructure, "subagents" | "turnItems"> & {
  readonly providerThreads: ReadonlyArray<
    Pick<ThreadStructure["providerThreads"][number], "pendingBackgroundTasks">
  >;
};

const iso = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));

const isoFromMillis = (value: number | undefined) =>
  value === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(value));

/** A workflow's agents. Those still open when the workflow ends end with it. */
export function workflowAgents(
  subagent: ThreadStructure["subagents"][number],
): ReadonlyArray<BackgroundWorkflowAgent> {
  const ended = !isOrchestrationV2WorkActive(subagent.status);
  return (subagent.workflow?.agents ?? []).map((agent) => {
    const open = agent.state === "queued" || agent.state === "running";
    const status =
      open && ended ? subagent.status : agent.state === "queued" ? "pending" : agent.state;
    const failed = status === "failed";
    return {
      index: agent.index,
      label: agent.label,
      childThreadId: agent.childThreadId ?? null,
      phaseIndex: agent.phaseIndex ?? null,
      model: agent.model ?? null,
      totalTokens: agent.totalTokens ?? null,
      result: failed ? null : (agent.result ?? null),
      error: failed ? (agent.result ?? null) : null,
      status,
      startedAt: isoFromMillis(agent.startedAt),
      completedAt:
        isoFromMillis(agent.completedAt) ?? (open && ended ? iso(subagent.completedAt) : null),
    };
  });
}

export function workflowPhases(
  subagent: ThreadStructure["subagents"][number],
): BackgroundWorkflowPhases {
  const agents = workflowAgents(subagent);
  const declared = subagent.workflow?.phases ?? [];
  const phases = declared.map((phase) => {
    const members = agents.filter((agent) => agent.phaseIndex === phase.index);
    return {
      index: phase.index,
      title: phase.title,
      agents: members,
      settled: members.filter((agent) => !isOrchestrationV2WorkActive(agent.status)).length,
    };
  });
  const started = phases.filter((phase) => phase.agents.length > 0);
  const current = isOrchestrationV2WorkActive(subagent.status)
    ? (phases.find((phase) => phase.index === subagent.workflow?.phase) ??
      started.findLast((phase) => phase.settled < phase.agents.length) ??
      started.at(-1))
    : undefined;
  return {
    phases,
    current: current?.index ?? null,
    unphased: agents.filter((agent) => !declared.some((phase) => phase.index === agent.phaseIndex)),
  };
}

function subagentRow(subagent: ThreadStructure["subagents"][number]): BackgroundRow {
  const timing = {
    status: subagent.status,
    startedAt: iso(subagent.startedAt),
    completedAt: iso(subagent.completedAt),
  };
  const description = subagent.title?.trim() || promptTitle(subagent.prompt);
  if (subagent.workflow !== undefined) {
    const agents = workflowAgents(subagent);
    return {
      ...timing,
      kind: "workflow",
      id: subagent.id,
      name: subagent.workflow.name?.trim() || subagent.agentType || description,
      settled: agents.filter((agent) => !isOrchestrationV2WorkActive(agent.status)).length,
      total: agents.length,
    };
  }
  return {
    ...timing,
    kind: "agent",
    id: subagent.id,
    agentType: subagent.agentType ?? null,
    description,
    childThreadId: subagent.childThreadId,
  };
}

/**
 * The thread's background work: its subagents and workflows, and the commands its provider runs
 * outside any turn, which carry no node. Ended work stays under Completed, newest first.
 */
export function deriveThreadBackground(projection: BackgroundProjection): ThreadBackground {
  const subagents = projection.subagents.filter((subagent) => subagent.remoteChild === undefined);
  const rows: BackgroundRow[] = subagents.map(subagentRow);
  const recorded = new Map<string, number>();
  subagents.forEach((subagent, index) => {
    if (subagent.nativeTaskRef?.nativeId) recorded.set(subagent.nativeTaskRef.nativeId, index);
    if (subagent.childThreadId) recorded.set(subagent.childThreadId, index);
  });
  const itemIds = new Set<string>();
  for (const item of projection.turnItems) {
    if (item.type !== "command_execution" || item.nodeId !== null) continue;
    itemIds.add(item.id);
    rows.push({
      kind: item.monitor ? "monitor" : "shell",
      id: item.id,
      itemId: item.id,
      taskId: item.nativeItemRef?.nativeId ?? item.id,
      label: item.title?.trim() || item.input,
      command: item.input,
      exitCode: item.exitCode ?? null,
      status: item.status,
      startedAt: iso(item.startedAt),
      completedAt: iso(item.completedAt),
    });
  }
  // The roster is what runs now. It holds work started before the loaded history, and subagents
  // the provider still runs after a server restart ended their records.
  for (const task of projection.providerThreads.flatMap(
    (thread) => thread.pendingBackgroundTasks ?? [],
  )) {
    if (task.kind === "subagent") {
      if (task.parentTaskId !== undefined) continue;
      const index =
        recorded.get(task.taskId) ??
        (task.childThreadId === undefined ? undefined : recorded.get(task.childThreadId));
      const row = index === undefined ? undefined : rows[index];
      if (index !== undefined && row !== undefined) {
        if (!isOrchestrationV2WorkActive(row.status))
          rows[index] = { ...row, status: "running", completedAt: null };
        continue;
      }
      rows.push({
        kind: "agent",
        id: task.taskId,
        agentType: null,
        description: task.description?.trim() || task.taskId,
        childThreadId: task.childThreadId ?? null,
        status: "running",
        startedAt: null,
        completedAt: null,
      });
      if (task.childThreadId !== undefined) recorded.set(task.childThreadId, rows.length - 1);
      continue;
    }
    if (task.kind !== "command" && task.kind !== "monitor" && task.kind !== "background_task")
      continue;
    if (task.itemId !== undefined && itemIds.has(task.itemId)) continue;
    rows.push({
      kind: task.kind === "monitor" ? "monitor" : "shell",
      id: task.itemId ?? task.taskId,
      itemId: task.itemId ?? null,
      taskId: task.taskId,
      label: task.description?.trim() || task.command || task.taskId,
      command: task.command ?? null,
      exitCode: null,
      status: "running",
      startedAt: null,
      completedAt: null,
    });
  }
  return groupThreadBackground(rows);
}

/**
 * A Paddock session's background work: its child threads as agents and the tasks of all its
 * threads as shells and monitors. Finer task kinds wait for Paddock to report them (paddock#731).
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
      status: paddockTaskStatus(task.state),
      startedAt: stamp(task.startedAt),
      completedAt: stamp(task.endedAt),
    });
  }
  return groupThreadBackground(rows);
}

function groupThreadBackground(rows: ReadonlyArray<BackgroundRow>): ThreadBackground {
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

/** Native subagents whose provider can stop one task without ending the session. */
export function stopsNativeSubagent(driver: string | undefined): boolean {
  return driver === "claudeAgent" || driver === "paddock";
}

export function canStopSubagent(
  subagent: Pick<
    OrchestrationV2Subagent,
    "origin" | "driver" | "runId" | "nativeTaskRef" | "status" | "startedAt"
  >,
): boolean {
  if (subagent.startedAt === null || !isOrchestrationV2WorkActive(subagent.status)) return false;
  if (subagent.origin === "app_owned") return true;
  return (
    stopsNativeSubagent(subagent.driver) &&
    subagent.runId !== null &&
    subagent.nativeTaskRef?.strength === "strong" &&
    subagent.nativeTaskRef.nativeId !== null
  );
}
