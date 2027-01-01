import type { PendingQuestion, Session, Thread, TurnHead } from "@paddockai/client";
import {
  isOrchestrationV2WorkActive,
  NodeId,
  ProviderInstanceId,
  RunId,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentWorkflow,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, type M } from "gt-i18n";

import {
  paddockChildThreadId,
  paddockParentThreadId,
  parsePaddockChildThreadId,
  type PaddockChildThreadRef,
} from "./paddockChildThreadRef.ts";
import { paddockThreadStatus, stampTime, subagentReport } from "./paddockTimeline.ts";
import { paddockThreadShell } from "./paddockSessions.ts";
import { PADDOCK_DRIVER } from "./providerClients.ts";
import { promptTitle } from "./state/subagentRuntime.ts";
import { deriveThreadTurnSubagents } from "./state/threadSubagents.ts";

export {
  paddockChildThreadId,
  paddockParentThreadId,
  paddockSessionIdOf,
  parsePaddockChildThreadId,
  type PaddockChildThreadRef,
} from "./paddockChildThreadRef.ts";

const byPosition = (left: Thread, right: Thread) =>
  left.position < right.position ? -1 : left.position > right.position ? 1 : 0;

function directChildren(threads: Iterable<Thread>, parentThreadId: string) {
  return [...threads]
    .filter(
      (thread) =>
        thread.kind !== "main" &&
        (thread.parentThreadId ?? "main") === parentThreadId &&
        (parentThreadId !== "main" || thread.kind !== "workflow_agent"),
    )
    .sort(byPosition);
}

/** The child threads the session's main thread spawned, in the order they started. */
export function paddockMainChildThreads(threads: Iterable<Thread>): ReadonlyArray<Thread> {
  return directChildren(threads, "main");
}

export function paddockWorkflowMembers(threads: Iterable<Thread>) {
  const members = new Map<string, Thread[]>();
  for (const thread of threads) {
    if (thread.kind !== "workflow_agent" || thread.parentThreadId === null) continue;
    const group = members.get(thread.parentThreadId);
    if (group) group.push(thread);
    else members.set(thread.parentThreadId, [thread]);
  }
  for (const group of members.values()) group.sort(byPosition);
  return members;
}

export function paddockWorkflowName(thread: Thread) {
  return thread.agentType?.trim() || paddockChildThreadTitle(thread);
}

function paddockWorkflow(
  sessionId: string,
  thread: Thread,
  members: ReadonlyArray<Thread>,
): OrchestrationV2SubagentWorkflow {
  const phases = thread.phases ?? [];
  return {
    name: paddockWorkflowName(thread),
    phases,
    ...(thread.phase === null ? {} : { phase: thread.phase }),
    ...(thread.totalTokens === null ? {} : { totalTokens: thread.totalTokens }),
    agents: members.map((member, index) => {
      const status = paddockThreadStatus(member.state);
      const phase = phases.find((candidate) => candidate.index === member.phase);
      const result =
        member.error ?? (member.result === null ? null : subagentReport(member.result));
      return {
        index,
        label: paddockChildThreadTitle(member),
        childThreadId: paddockChildThreadId({ sessionId, threadId: member.id }),
        state:
          status === "completed" || status === "running" || status === "interrupted"
            ? status
            : "failed",
        ...(phase ? { phaseIndex: phase.index, phaseTitle: phase.title } : {}),
        ...(member.model ? { model: member.model } : {}),
        ...(member.totalTokens === null ? {} : { totalTokens: member.totalTokens }),
        ...(member.startedAt
          ? { startedAt: DateTime.toEpochMillis(stampTime(member.startedAt)) }
          : {}),
        ...(member.endedAt
          ? { completedAt: DateTime.toEpochMillis(stampTime(member.endedAt)) }
          : {}),
        ...(result ? { result } : {}),
      };
    }),
  };
}

/** What a child thread is called: its description, else its agent kind, else its prompt. */
export function paddockChildThreadTitle(thread: Thread): string {
  return (
    thread.description?.trim() ||
    thread.agentType ||
    (thread.prompt ? promptTitle(thread.prompt) : thread.id)
  );
}

const iso = (stamp: Thread["startedAt"]) =>
  stamp === null ? null : DateTime.formatIso(stampTime(stamp));

/**
 * A child thread's state and timing as a provider subagent's bar, tab header and rows show them
 * (a `ProviderSubagentStatus`, and a subagent's status and timing).
 */
export interface PaddockSubagentStatus {
  readonly status: OrchestrationV2TurnItemStatus;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

/**
 * Timed by the thread's latest turn, its latest run, where it has loaded: an idle subagent, which
 * a later message can resume, has no end of its own.
 */
export function paddockSubagentStatus(
  thread: Thread,
  latestTurn?: Pick<TurnHead, "startedAt" | "endedAt">,
): PaddockSubagentStatus {
  const status = paddockThreadStatus(thread.state);
  return {
    status,
    startedAt: iso(latestTurn?.startedAt ?? thread.startedAt),
    completedAt: status === "running" ? null : iso(latestTurn?.endedAt ?? thread.endedAt),
  };
}

/** A session's child threads as Lineage lists them: the running ones, then the ended ones. */
export interface PaddockLineage {
  readonly running: ReadonlyArray<Thread>;
  readonly previous: ReadonlyArray<Thread>;
}

/** The viewed thread's direct children, each group in the order they started. */
export function paddockLineage(threads: Iterable<Thread>, parentThreadId = "main"): PaddockLineage {
  const running: Thread[] = [];
  const previous: Thread[] = [];
  for (const child of directChildren(threads, parentThreadId)) {
    if (isOrchestrationV2WorkActive(paddockThreadStatus(child.state))) running.push(child);
    else previous.push(child);
  }
  return { running, previous };
}

/** A child thread as a subagent row, for a thread whose spawn has no subagent row on the timeline. */
function paddockChildSubagent(
  sessionId: string,
  harness: string,
  thread: Thread,
): OrchestrationV2Subagent {
  const startedAt = thread.startedAt === null ? null : stampTime(thread.startedAt);
  const status = paddockThreadStatus(thread.state);
  const completedAt =
    isOrchestrationV2WorkActive(status) || thread.endedAt === null
      ? null
      : stampTime(thread.endedAt);
  return {
    id: NodeId.make(thread.id),
    threadId: paddockParentThreadId(sessionId, thread),
    runId: thread.spawnedBy === null ? null : RunId.make(thread.spawnedBy.turnId),
    parentNodeId: NodeId.make(thread.id),
    origin: "provider_native",
    createdBy: "agent",
    driver: PADDOCK_DRIVER,
    providerInstanceId: ProviderInstanceId.make(harness),
    providerThreadId: null,
    childThreadId: paddockChildThreadId({ sessionId, threadId: thread.id }),
    nativeTaskRef: null,
    prompt: thread.prompt ?? "",
    title: paddockChildThreadTitle(thread),
    ...(thread.agentType ? { agentType: thread.agentType } : {}),
    model: thread.model,
    status,
    result: thread.result === null ? thread.error : subagentReport(thread.result),
    startedAt,
    completedAt,
    updatedAt: completedAt ?? startedAt ?? DateTime.makeUnsafe(0),
  };
}

export function paddockWorkflowSubagent(
  sessionId: string,
  harness: string,
  thread: Thread,
  members: ReadonlyArray<Thread>,
  projected?: OrchestrationV2Subagent,
): OrchestrationV2Subagent {
  return {
    ...(projected ?? paddockChildSubagent(sessionId, harness, thread)),
    workflow: paddockWorkflow(sessionId, thread, members),
  };
}

/** The sheet keeps every known direct child; the pill follows the current turn's scope. */
export function paddockThreadAgents(
  threadId: string,
  harness: string,
  threads: Iterable<Thread>,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
) {
  const child = parsePaddockChildThreadId(threadId);
  const sessionId = child?.sessionId ?? threadId;
  const loaded = [...threads];
  const { running, previous } = paddockLineage(loaded, child?.threadId);
  if (running.length + previous.length === 0) return null;
  const members = paddockWorkflowMembers(loaded);
  const rowById = new Map<string, OrchestrationV2Subagent>(
    projection.subagents.map((subagent) => [subagent.id, subagent]),
  );
  const row = (thread: Thread) => {
    const projected = rowById.get(thread.id);
    // An empty workflow rail can't open anything. Keep the child-thread link in that case.
    if (thread.kind === "workflow" && (thread.phases?.length || members.has(thread.id))) {
      return paddockWorkflowSubagent(
        sessionId,
        harness,
        thread,
        members.get(thread.id) ?? [],
        projected,
      );
    }
    return projected ?? paddockChildSubagent(sessionId, harness, thread);
  };
  const subagents = [...running.map(row), ...previous.map(row)];
  return { subagents, turn: deriveThreadTurnSubagents({ runs: projection.runs, subagents }) };
}

const SHELL_STATUS: Record<Thread["state"], OrchestrationV2ShellThreadStatus> = {
  running: "running",
  unknown: "running",
  idle: "idle",
  completed: "completed",
  failed: "failed",
  stopped: "interrupted",
  killed: "interrupted",
};

/**
 * A child thread as a T3 thread shell: a provider's own subagent of its parent thread, on the
 * session's agent and folder, with its own title, model, state and timing. It has no metadata of
 * its own (title, pins, tags, read state, branch, pull request), and no questions: those belong to
 * the session.
 */
export function paddockChildThreadShell(
  session: Session,
  thread: Thread,
  resolve: M = mFallback,
): OrchestrationV2ThreadShell {
  const main = paddockThreadShell(session, undefined, null, resolve);
  const startedAt = thread.startedAt === null ? main.createdAt : stampTime(thread.startedAt);
  const endedAt = thread.endedAt === null ? null : stampTime(thread.endedAt);
  const openTurnId = thread.openTurnId === null ? null : RunId.make(thread.openTurnId);
  const running = thread.state === "running" || thread.state === "unknown";
  return {
    ...main,
    creationSource: "provider",
    branch: null,
    linkedPullRequest: null,
    pullRequests: [],
    id: paddockChildThreadId({ sessionId: session.id, threadId: thread.id }),
    title: paddockChildThreadTitle(thread),
    modelSelection: {
      instanceId: main.providerInstanceId,
      model: thread.model ?? main.modelSelection.model,
    },
    lineage: {
      parentThreadId: paddockParentThreadId(session.id, thread),
      relationshipToParent: "subagent",
      rootThreadId: main.id,
    },
    latestRunId: openTurnId,
    latestRunStartedAt: openTurnId === null ? null : startedAt,
    latestRunCompletedAt: null,
    latestRunStopRequested: false,
    activeRunId: running ? openTurnId : null,
    activityRunStatus: running ? "running" : null,
    activityRunStartedAt: running ? startedAt : null,
    status: SHELL_STATUS[thread.state],
    lastError: thread.error,
    lastErrorClass: null,
    lastErrorCode: null,
    pendingRuntimeRequest: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    pendingBackgroundTasks: [],
    createdAt: startedAt,
    updatedAt: endedAt ?? startedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    tags: [],
    deletedAt: null,
  };
}

/** What a subagent's tab header shows: its name, state, model, token use and timing. */
export interface PaddockSubagentHeader {
  readonly title: string;
  readonly status: PaddockSubagentStatus;
  readonly model: string | null;
  readonly totalTokens: number | null;
}

export function paddockSubagentHeader(
  thread: Thread,
  status: PaddockSubagentStatus = paddockSubagentStatus(thread),
): PaddockSubagentHeader {
  const title = paddockChildThreadTitle(thread);
  return {
    title:
      thread.agentType && thread.agentType !== title ? `${thread.agentType} › ${title}` : title,
    status,
    model: thread.model,
    totalTokens: thread.totalTokens,
  };
}

/** What Stop on one of a session's child threads ends. */
export interface PaddockThreadStop {
  readonly ref: PaddockChildThreadRef;
  /** A workflow stops as a whole, every agent in it. */
  readonly workflow: boolean;
  /** The run Stop ends: a stop sent for it is in flight until the thread no longer runs it. */
  readonly run: string;
}

/**
 * Stop on a session's child thread while it runs: the thread, or a whole workflow. One agent of a
 * workflow has none; it stops with its workflow.
 */
export function paddockThreadStop(
  sessionId: string,
  thread: Pick<Thread, "id" | "kind" | "state" | "generation" | "openTurnId">,
): PaddockThreadStop | null {
  if (thread.state !== "running" && thread.state !== "unknown") return null;
  if (thread.kind === "workflow_agent") return null;
  return {
    ref: { sessionId, threadId: thread.id },
    workflow: thread.kind === "workflow",
    run: `${paddockChildThreadId({ sessionId, threadId: thread.id })}:${thread.generation}:${thread.openTurnId ?? ""}`,
  };
}

/**
 * The session's pending questions by the thread that asked each, "main" or a child thread's id:
 * the threads in the order of their first question, each thread's questions in the order asked.
 */
export function paddockQuestionsByThread(
  pending: ReadonlyArray<PendingQuestion>,
): ReadonlyMap<string, ReadonlyArray<PendingQuestion>> {
  const byThread = new Map<string, PendingQuestion[]>();
  for (const question of pending) {
    const asked = byThread.get(question.threadId);
    if (asked === undefined) byThread.set(question.threadId, [question]);
    else asked.push(question);
  }
  return byThread;
}

/** The child threads waiting for an answer, in the order they first asked. */
export function paddockChildThreadsAsking(
  pending: ReadonlyArray<PendingQuestion>,
): ReadonlyArray<string> {
  return [...paddockQuestionsByThread(pending).keys()].filter((threadId) => threadId !== "main");
}

/**
 * The child threads waiting for an answer as their thread shells, in the order they first asked,
 * for the main thread's "needs input" banner. `threads` are the child threads read so far; one not
 * read yet is left out until it is.
 */
export function paddockChildThreadInputs(
  session: Session,
  threads: ReadonlyMap<string, Thread>,
  resolve: M = mFallback,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return paddockChildThreadsAsking(session.summary.pendingQuestions).flatMap((threadId) => {
    const thread = threads.get(threadId);
    return thread === undefined ? [] : [paddockChildThreadShell(session, thread, resolve)];
  });
}
