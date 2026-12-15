import type { Task, Thread } from "@paddockai/client";
import {
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItemStatus,
  PlanId,
  type RunId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { PaddockSubagentFacts } from "../paddockTimeline.ts";
import { EMPTY_THREAD_HISTORY_META } from "../state/threadHistoryMerge.ts";
import type { EnvironmentThreadState } from "../state/threadState.ts";

/**
 * What the open session scope knows of a Paddock thread: its timeline as T3 rows, the child
 * threads its subagent rows name with their kind and models, the tasks of all the session's
 * threads, and its history paging.
 */
export interface PaddockThreadFacts {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly childThreads: ReadonlyMap<string, Thread>;
  readonly subagents: ReadonlyMap<string, PaddockSubagentFacts>;
  readonly tasks: ReadonlyArray<Task>;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
}

const RUN_STATUS: Record<OrchestrationV2TurnItemStatus, OrchestrationV2Run["status"]> = {
  idle: "completed",
  pending: "queued",
  running: "running",
  waiting: "waiting",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  interrupted: "interrupted",
};

function appThread(shell: OrchestrationV2ThreadShell): OrchestrationV2AppThread {
  return {
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    id: shell.id,
    projectId: shell.projectId,
    title: shell.title.trim() || shell.id,
    providerInstanceId: shell.providerInstanceId,
    modelSelection: shell.modelSelection,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    branch: shell.branch,
    worktreePath: shell.worktreePath,
    activeProviderThreadId: null,
    lineage: shell.lineage,
    forkedFrom: null,
    createdAt: shell.createdAt,
    updatedAt: shell.updatedAt,
    archivedAt: shell.archivedAt,
    settledOverride: shell.settledOverride,
    settledAt: shell.settledAt,
    snoozedUntil: shell.snoozedUntil ?? null,
    pinnedAt: shell.pinnedAt ?? null,
    lastVisitedAt: null,
    deletedAt: shell.deletedAt,
  };
}

function runs(
  shell: OrchestrationV2ThreadShell,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2Run> {
  const byId = new Map<RunId, OrchestrationV2Run>();
  for (const { item } of items) {
    if (item.runId === null) continue;
    const known = byId.get(item.runId);
    const running = shell.activeRunId === item.runId;
    if (known === undefined) {
      byId.set(item.runId, {
        id: item.runId,
        threadId: shell.id,
        ordinal: byId.size + 1,
        providerInstanceId: shell.providerInstanceId,
        modelSelection: shell.modelSelection,
        providerThreadId: null,
        userMessageId:
          item.type === "user_message" ? item.messageId : MessageId.make(`${item.runId}:user`),
        rootNodeId: null,
        activeAttemptId: null,
        status: running ? "running" : RUN_STATUS[item.status],
        requestedAt: item.startedAt ?? item.updatedAt,
        startedAt: item.startedAt,
        completedAt: running ? null : (item.completedAt ?? item.updatedAt),
        checkpointId: null,
        contextHandoffId: null,
      });
      continue;
    }
    byId.set(item.runId, {
      ...known,
      ...(item.type === "user_message" && known.userMessageId === `${item.runId}:user`
        ? { userMessageId: item.messageId }
        : {}),
      status: running
        ? "running"
        : known.status === "running"
          ? "running"
          : RUN_STATUS[item.status],
      completedAt: running ? null : (item.completedAt ?? item.updatedAt ?? known.completedAt),
    });
  }
  return [...byId.values()];
}

function plans(
  shell: OrchestrationV2ThreadShell,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2PlanArtifact> {
  return items.flatMap(({ item }) =>
    item.type === "todo_list"
      ? [
          {
            id: PlanId.make(item.planId),
            threadId: shell.id,
            runId: item.runId,
            nodeId: NodeId.make(item.id),
            status: "active" as const,
            kind: "todo_list" as const,
            steps: item.steps,
          },
        ]
      : [],
  );
}

function subagents(
  shell: OrchestrationV2ThreadShell,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  childThreads: ReadonlyMap<string, Thread>,
  facts: ReadonlyMap<string, PaddockSubagentFacts>,
): ReadonlyArray<OrchestrationV2Subagent> {
  return items.flatMap(({ item }): ReadonlyArray<OrchestrationV2Subagent> => {
    if (item.type !== "subagent") return [];
    const thread = childThreads.get(item.subagentId);
    const fact = facts.get(item.subagentId);
    return [
      {
        id: item.subagentId,
        threadId: shell.id,
        runId: item.runId,
        parentNodeId: NodeId.make(item.id),
        origin: item.origin,
        createdBy: shell.createdBy,
        driver: item.driver,
        providerInstanceId: item.providerInstanceId,
        providerThreadId: null,
        childThreadId: item.childThreadId,
        nativeTaskRef: null,
        prompt: item.prompt,
        title: item.title,
        ...(fact?.agentType ? { agentType: fact.agentType } : {}),
        model: fact?.model ?? null,
        ...(fact?.requestedModel
          ? {
              modelSelection: {
                instanceId: item.providerInstanceId,
                model: fact.requestedModel,
              },
            }
          : {}),
        ...(thread?.totalTokens != null ? { totalTokens: thread.totalTokens } : {}),
        status: item.status,
        ...(item.progress ? { progress: item.progress } : {}),
        result: item.result ?? null,
        startedAt: item.startedAt,
        completedAt: item.completedAt,
        updatedAt: item.updatedAt,
      },
    ];
  });
}

/**
 * A Paddock thread as T3's thread projection: the shell from the session list, and, while the
 * thread is open, the rows, runs, todo lists and subagents of its timeline. A thread that is only
 * listed has its shell and no rows.
 */
export function paddockThreadState(
  shell: OrchestrationV2ThreadShell,
  facts: PaddockThreadFacts | null,
): EnvironmentThreadState {
  const items = facts?.visibleTurnItems ?? [];
  const projection: OrchestrationV2ThreadProjection = {
    thread: appThread(shell),
    runs: runs(shell, items),
    attempts: [],
    nodes: [],
    subagents: subagents(
      shell,
      items,
      facts?.childThreads ?? new Map(),
      facts?.subagents ?? new Map(),
    ),
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: plans(shell, items),
    turnItems: items.map(({ item }) => item),
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [...items],
    updatedAt: shell.updatedAt,
  };
  return {
    data: Option.some(projection),
    status: facts === null ? "cached" : facts.loading ? "synchronizing" : "live",
    error: Option.fromNullishOr(facts?.error),
    history: {
      ...EMPTY_THREAD_HISTORY_META,
      hasMoreHistory: facts?.hasMore ?? false,
      loading: facts?.loadingMore ?? false,
    },
    sequence: 0,
  };
}

function sameFacts(left: PaddockThreadFacts, right: PaddockThreadFacts): boolean {
  return (
    left.loading === right.loading &&
    left.hasMore === right.hasMore &&
    left.loadingMore === right.loadingMore &&
    left.error === right.error &&
    left.visibleTurnItems.length === right.visibleTurnItems.length &&
    left.visibleTurnItems.every((item, index) => item === right.visibleTurnItems[index]) &&
    left.childThreads.size === right.childThreads.size &&
    [...left.childThreads].every(([id, thread]) => right.childThreads.get(id) === thread) &&
    left.subagents.size === right.subagents.size &&
    [...left.subagents].every(([id, fact]) => {
      const other = right.subagents.get(id);
      return (
        other !== undefined &&
        other.agentType === fact.agentType &&
        other.model === fact.model &&
        other.requestedModel === fact.requestedModel
      );
    }) &&
    left.tasks.length === right.tasks.length &&
    left.tasks.every((task, index) => task === right.tasks[index])
  );
}

/** The facts each open Paddock thread publishes, by thread key; null while it is not open. */
export function createPaddockThreadFactsAtoms(label: string) {
  const factsAtom = Atom.family((threadKey: string) =>
    Atom.make<PaddockThreadFacts | null>(null).pipe(
      Atom.keepAlive,
      Atom.withLabel(`${label}:${threadKey}`),
    ),
  );
  /** Publishes only a change, so a view may publish on every render. */
  const publish = (
    registry: AtomRegistry.AtomRegistry,
    threadKey: string,
    facts: PaddockThreadFacts | null,
  ): void => {
    const atom = factsAtom(threadKey);
    const current = registry.get(atom);
    if (facts === null ? current === null : current !== null && sameFacts(current, facts)) return;
    registry.set(atom, facts);
  };
  return { factsAtom, publish };
}
