import type { Task } from "@paddockai/client";
import {
  type BackgroundRow,
  type BackgroundTiming,
  groupThreadBackground,
  paddockTaskRow,
  type ThreadBackground,
} from "@t3tools/client-runtime/paddock-background";
import {
  isFinishedSubagentStatus,
  promptTitle,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { PADDOCK_DRIVER } from "@t3tools/client-runtime/provider-clients";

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
      settled: members.filter((agent) => isFinishedSubagentStatus(agent.status)).length,
    };
  });
  const started = phases.filter((phase) => phase.agents.length > 0);
  const current = isOrchestrationV2WorkActive(subagent.status)
    ? (phases.find((phase) => phase.index === subagent.workflow?.phase) ??
      started.findLast((phase) =>
        phase.agents.some((agent) => isOrchestrationV2WorkActive(agent.status)),
      ) ??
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
      settled: agents.filter((agent) => isFinishedSubagentStatus(agent.status)).length,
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
export function deriveThreadBackground(
  projection: BackgroundProjection,
  childTasks: ReadonlyArray<Task> | null = null,
): ThreadBackground {
  const subagents = projection.subagents.filter((subagent) => subagent.remoteChild === undefined);
  const rows: BackgroundRow[] = subagents.map(subagentRow);
  const recorded = new Map<string, number>();
  subagents.forEach((subagent, index) => {
    if (subagent.nativeTaskRef?.nativeId) recorded.set(subagent.nativeTaskRef.nativeId, index);
    if (subagent.childThreadId) recorded.set(subagent.childThreadId, index);
  });
  for (const task of childTasks ?? []) rows.push(paddockTaskRow(task));
  const itemIds = new Set<string>();
  for (const item of projection.turnItems) {
    if (item.type !== "command_execution" || item.nodeId !== null) continue;
    // An SDK task has its own id, distinct from the timeline item that launched it.
    if (childTasks !== null && item.nativeItemRef?.driver === PADDOCK_DRIVER) continue;
    itemIds.add(item.id);
    rows.push({
      kind: item.monitor ? "monitor" : "shell",
      id: item.id,
      itemId: item.id,
      taskId: item.nativeItemRef?.nativeId ?? item.id,
      description: item.title?.trim() || null,
      command: item.input,
      exitCode: item.exitCode ?? null,
      output: null,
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
      kind:
        task.kind === "monitor" ? "monitor" : task.kind === "background_task" ? "other" : "shell",
      id: task.itemId ?? task.taskId,
      itemId: task.itemId ?? null,
      taskId: task.taskId,
      description: task.description?.trim() || null,
      command: task.command ?? null,
      exitCode: null,
      output: null,
      status: "running",
      startedAt: null,
      completedAt: null,
    });
  }
  return groupThreadBackground(rows);
}

/** Native subagents whose provider can stop one task without ending the session. */
export function stopsNativeSubagent(driver: string | undefined): boolean {
  return driver === "claudeAgent" || driver === PADDOCK_DRIVER;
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
