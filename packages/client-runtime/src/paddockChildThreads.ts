import type { Session, Thread, TurnHead } from "@paddockai/client";
import {
  isOrchestrationV2WorkActive,
  RunId,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, type M } from "gt-i18n";

import { paddockChildThreadId, paddockParentThreadId } from "./paddockChildThreadRef.ts";
import { paddockThreadStatus, stampTime } from "./paddockTimeline.ts";
import { paddockThreadShell } from "./paddockSessions.ts";
import { promptTitle } from "./state/subagentRuntime.ts";
import type { ThreadTurnSubagents } from "./state/threadSubagents.ts";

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

/**
 * The session's subagents as the Agents pill and sheet read them: the timeline's subagent rows of
 * its child threads, in Lineage order.
 */
export function paddockTurnSubagents(
  threads: Iterable<Thread>,
  subagents: ReadonlyArray<OrchestrationV2Subagent>,
): ThreadTurnSubagents | null {
  const { running, previous } = paddockLineage(threads);
  const rows = (group: ReadonlyArray<Thread>) =>
    group.flatMap((thread) => subagents.filter((subagent) => subagent.id === thread.id));
  const live = rows(running);
  const ended = rows(previous);
  if (live.length + ended.length === 0) return null;
  return {
    runId: null,
    turnActive: live.length > 0,
    latestTurn: true,
    subagents: [...live, ...ended],
    liveCount: live.length,
    settledCount: ended.length,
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
 * its own (title, pins, tags, read state), and no questions: those belong to the session.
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
