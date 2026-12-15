import type { PaddockClient, PendingQuestion, Session, Thread, TurnHead } from "@paddockai/client";
import {
  isOrchestrationV2WorkActive,
  NodeId,
  type ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2Subagent,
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
import {
  PADDOCK_DRIVER,
  paddockThreadStatus,
  stampTime,
  subagentReport,
} from "./paddockTimeline.ts";
import { paddockThreadShell } from "./paddockSessions.ts";
import { promptTitle } from "./state/subagentRuntime.ts";
import { deriveThreadTurnSubagents, type ThreadTurnSubagents } from "./state/threadSubagents.ts";

export {
  paddockChildThreadId,
  paddockParentThreadId,
  paddockSessionIdOf,
  parsePaddockChildThreadId,
  type PaddockChildThreadRef,
} from "./paddockChildThreadRef.ts";

/** The child threads the session's main thread spawned, in the order they started. */
export function paddockMainChildThreads(threads: Iterable<Thread>): ReadonlyArray<Thread> {
  return [...threads]
    .filter(
      (thread) =>
        thread.kind !== "main" &&
        (thread.parentThreadId === null || thread.parentThreadId === "main"),
    )
    .sort((left, right) =>
      left.position < right.position ? -1 : left.position > right.position ? 1 : 0,
    );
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

/** The main thread's child threads, each group in the order they started. */
export function paddockLineage(threads: Iterable<Thread>): PaddockLineage {
  const children = paddockMainChildThreads(threads);
  const running = children.filter((thread) =>
    isOrchestrationV2WorkActive(paddockThreadStatus(thread.state)),
  );
  return {
    running,
    previous: children.filter((thread) => !running.includes(thread)),
  };
}

/** A child thread as a subagent row, for a thread whose spawn has no subagent row on the timeline. */
function paddockChildSubagent(
  sessionId: string,
  providerInstanceId: ProviderInstanceId,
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
    threadId: ThreadId.make(sessionId),
    runId: thread.spawnedBy === null ? null : RunId.make(thread.spawnedBy.turnId),
    parentNodeId: NodeId.make(thread.id),
    origin: "provider_native",
    createdBy: "agent",
    driver: PADDOCK_DRIVER,
    providerInstanceId,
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

/**
 * The session's subagents as the Agents pill and sheet read them: every child thread Lineage
 * lists, in its order, as its timeline row (else a row of its own). The pill keeps T3's rule for
 * when finished agents stop showing: until a later turn runs without any.
 */
export function paddockTurnSubagents(
  sessionId: string,
  providerInstanceId: ProviderInstanceId,
  threads: Iterable<Thread>,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
): ThreadTurnSubagents | null {
  const { running, previous } = paddockLineage(threads);
  if (running.length + previous.length === 0) return null;
  const rowById = new Map<string, OrchestrationV2Subagent>(
    projection.subagents.map((subagent) => [subagent.id, subagent]),
  );
  const row = (thread: Thread) =>
    rowById.get(thread.id) ?? paddockChildSubagent(sessionId, providerInstanceId, thread);
  const subagents = [...running.map(row), ...previous.map(row)];
  const turn = deriveThreadTurnSubagents({ runs: projection.runs, subagents });
  return {
    runId: turn?.runId ?? null,
    turnActive: turn?.turnActive ?? false,
    latestTurn: turn?.latestTurn ?? running.length > 0,
    subagents,
    liveCount: running.length,
    settledCount: previous.length,
  };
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

/**
 * Whether Stop ends this child thread now: it runs, and it is not one agent of a workflow, which
 * stops only as a whole.
 */
export function paddockThreadStoppable(thread: Pick<Thread, "state" | "kind">): boolean {
  return (
    (thread.state === "running" || thread.state === "unknown") && thread.kind !== "workflow_agent"
  );
}

/** The child thread a subagent row's Stop ends, while the subagent is still at work. */
export function paddockSubagentStopTarget(
  subagent: Pick<OrchestrationV2Subagent, "childThreadId" | "status">,
): PaddockChildThreadRef | null {
  return subagent.childThreadId === null || !isOrchestrationV2WorkActive(subagent.status)
    ? null
    : parsePaddockChildThreadId(subagent.childThreadId);
}

/** Stops one child thread of a session, a subagent or a whole workflow, from outside its scope. */
export async function stopPaddockChildThread(
  client: Pick<PaddockClient, "session">,
  ref: PaddockChildThreadRef,
): Promise<void> {
  await client.session(ref.sessionId).stop({ target: { threadId: ref.threadId } });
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
