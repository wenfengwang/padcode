import type { SessionSummary, Task, TaskOutput, Thread } from "@paddockai/client";
import type { M } from "gt-i18n";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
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
import { isFinishedSubagentStatus, promptTitle } from "./state/subagentRuntime.ts";
import { deadlineAfter, deadlineStore } from "./clock.ts";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  backgroundWorkStopFailure,
  backgroundWorkStopKey,
  backgroundWorkStopPlan,
  type BackgroundWorkStopRequest,
  type BackgroundWorkStopTarget,
} from "./state/threadExecution.ts";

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
    // A member still open when the workflow ends ends with it.
    settled: members.filter((member) => {
      const own = paddockThreadStatus(member.state);
      return isFinishedSubagentStatus(isOrchestrationV2WorkActive(own) ? status : own);
    }).length,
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
 * categories count their rows; what ended is every child thread and task the summary's `background`
 * counts, less the open ones, or the ended rows when more of them are loaded.
 */
export function paddockBackgroundTotals(
  summary: Pick<SessionSummary, "background">,
  background: ThreadBackground,
): ThreadBackgroundTotals {
  const started = summary.background.reduce((sum, work) => sum + (work.direct ? work.total : 0), 0);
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

type Stop = (target: { threadId: string } | { taskId: string }) => Promise<void>;
type StopRequests = ReadonlyMap<string, BackgroundWorkStopRequest>;
const NO_STOPS: StopRequests = new Map();

export function createPaddockBackgroundStops() {
  const threads = new Map<string, StopRequests>();
  const listeners = new Set<() => void>();
  const read = (scope: string) => threads.get(scope) ?? NO_STOPS;
  const publish = (scope: string, requests: StopRequests) => {
    if (requests.size === 0) threads.delete(scope);
    else threads.set(scope, requests);
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  function retain(
    scope: string,
    keep: (key: string, request: BackgroundWorkStopRequest) => boolean,
  ) {
    const current = read(scope);
    let next: Map<string, BackgroundWorkStopRequest> | undefined;
    for (const [key, request] of current) {
      if (!keep(key, request)) (next ??= new Map(current)).delete(key);
    }
    if (next) publish(scope, next);
  }

  async function send(
    scope: string,
    stop: Stop,
    work: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
    mode: "all" | "one" = "all",
  ) {
    const previous = read(scope);
    const requests = new Map(previous);
    const pending: BackgroundWorkStopRequest = { state: "pending" };
    const batch = [];
    for (const task of work) {
      const key = backgroundWorkStopKey(task);
      const request = requests.get(key);
      if (request && request.state !== "failed") continue;
      requests.set(key, pending);
      batch.push(task);
    }
    if (batch.length === 0) return null;
    publish(scope, requests);
    const results = await Promise.allSettled(
      batch.map(async ({ kind, taskId }) =>
        stop(kind === "subagent" ? { threadId: taskId } : { taskId }),
      ),
    );
    const next = new Map(read(scope));
    const accepted: BackgroundWorkStopRequest = { state: "accepted" };
    const failed: OrchestrationV2PendingBackgroundTask[] = [];
    let cause: unknown;
    for (const [index, result] of results.entries()) {
      const task = batch[index]!;
      const key = backgroundWorkStopKey(task);
      if (next.get(key) !== pending) continue;
      if (result.status === "fulfilled") {
        next.set(key, accepted);
      } else {
        if (failed.length === 0) cause = result.reason;
        failed.push(task);
        if (mode === "one" && !previous.has(key)) next.delete(key);
        else next.set(key, { state: "failed" });
      }
    }
    publish(scope, next);
    // Acceptance starts one retry window for these targets, without expiring another batch's stops.
    if ([...next.values()].includes(accepted)) {
      const release = deadlineStore(deadlineAfter(BACKGROUND_WORK_STOP_RETRY_AFTER_MS)).subscribe(
        () => {
          release();
          retain(scope, (_, request) => request !== accepted);
        },
      );
    }
    return failed.length === 0 ? null : { failed, total: batch.length, cause };
  }

  return { read, subscribe, send, retain };
}

export interface BackgroundStopAction {
  readonly stopping: boolean;
  readonly submit: () => Promise<{ readonly cause: unknown } | null>;
}

export function usePaddockBackgroundStops(
  scope: string | null,
  work: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  stop: Stop | null,
  resolve: M,
) {
  const [stops] = useState(createPaddockBackgroundStops);
  const read = () => (scope === null ? NO_STOPS : stops.read(scope));
  const requests = useSyncExternalStore(stops.subscribe, read, read);
  const plan = backgroundWorkStopPlan(work, requests, resolve);
  const roster = new Map(work.map((task) => [backgroundWorkStopKey(task), task]));
  const active = useRef<{ scope: string; stop: Stop; roster: typeof roster } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a native confirmation can outlive its sheet, its permissions or the displayed work
  useLayoutEffect(() => {
    if (scope !== null) stops.retain(scope, (key) => roster.has(key));
    active.current = scope !== null && stop !== null ? { scope, stop, roster } : null;
    return () => {
      active.current = null;
    };
  }, [scope, stop, roster, stops]);

  const submit = async (single?: OrchestrationV2PendingBackgroundTask) => {
    const current = active.current;
    if (!current || current.scope !== scope) return null;
    const selected = single ? [single] : plan.targets;
    const confirmed = selected.filter((task) => {
      const key = backgroundWorkStopKey(task);
      return current.roster.has(key) && requests.get(key) === stops.read(current.scope).get(key);
    });
    const result = await stops.send(current.scope, current.stop, confirmed, single ? "one" : "all");
    if (result === null || active.current?.scope !== scope) return null;
    return {
      cause: result.cause,
      partial:
        result.failed.length === result.total
          ? null
          : backgroundWorkStopFailure(result.failed, result.total, resolve),
    };
  };
  const one = (target: BackgroundWorkStopTarget): BackgroundStopAction | null => {
    const key = backgroundWorkStopKey(target);
    const task = roster.get(key);
    if (!task || !stop) return null;
    const request = requests.get(key);
    return {
      stopping: request !== undefined && request.state !== "failed",
      submit: () => submit(task),
    };
  };
  return { submit: () => submit(), one, stoppingAll: plan.stopping, retry: plan.retry };
}
