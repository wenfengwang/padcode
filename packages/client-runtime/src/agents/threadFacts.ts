import type { Task, Thread } from "@paddockai/client";
import {
  type EnvironmentId,
  MessageId,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  PlanId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import {
  paddockTurnRun,
  type PaddockSubagentFacts,
  type PaddockTimelineNode,
} from "../paddockTimeline.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "../state/entities.ts";
import type { ThreadHistoryLoadEarlierResult } from "../state/threadHistoryController.ts";
import { EMPTY_THREAD_HISTORY_META } from "../state/threadHistoryMerge.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "../state/threadState.ts";
import type { AgentDirectory } from "./directory.ts";

/**
 * What the open timeline of a Paddock thread (a session's main thread or one of its child threads)
 * knows, as its view reads it: the child threads its subagent rows name with their kind and models,
 * and the tasks of all the session's threads.
 */
export interface PaddockThreadTimelineFacts {
  readonly nodes: ReadonlyArray<PaddockTimelineNode>;
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly threads: ReadonlyMap<string, Thread>;
  readonly subagents: ReadonlyMap<string, PaddockSubagentFacts>;
  readonly tasks: ReadonlyArray<Task>;
  readonly openTurnId: string | null;
  readonly loading: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly loadMore: () => Promise<void>;
}

/** An open Paddock thread: its shell (the session's, or a child thread's) and its timeline. */
export interface PaddockThreadFacts extends PaddockThreadTimelineFacts {
  readonly shell: OrchestrationV2ThreadShell;
}

const NONE: ReadonlyArray<never> = Object.freeze([]);

const sameRow = Schema.toEquivalence(OrchestrationV2ProjectedTurnItem);
const sameRun = Schema.toEquivalence(OrchestrationV2Run);
const samePlan = Schema.toEquivalence(OrchestrationV2PlanArtifact);
const sameSubagent = Schema.toEquivalence(OrchestrationV2Subagent);
const sameThread = Schema.toEquivalence(OrchestrationV2AppThread);
const sameShell = Schema.toEquivalence(OrchestrationV2ThreadShell);

function reuse<T>(
  previous: ReadonlyArray<T> | undefined,
  next: ReadonlyArray<T>,
  same: (left: T, right: T) => boolean,
): ReadonlyArray<T> {
  if (next.length === 0) return NONE;
  if (previous === undefined) return next;
  let changed = previous.length !== next.length;
  const kept = next.map((value, index) => {
    const before = previous[index];
    if (before !== undefined && (before === value || same(before, value))) return before;
    changed = true;
    return value;
  });
  return changed ? kept : previous;
}

function appThread(shell: OrchestrationV2ThreadShell): OrchestrationV2AppThread {
  return {
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    id: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    providerInstanceId: shell.providerInstanceId,
    modelSelection: shell.modelSelection,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    branch: shell.branch,
    worktreePath: shell.worktreePath,
    activeProviderThreadId: shell.activeProviderThreadId,
    lineage: shell.lineage,
    forkedFrom: shell.forkedFrom,
    createdAt: shell.createdAt,
    updatedAt: shell.updatedAt,
    archivedAt: shell.archivedAt,
    settledOverride: shell.settledOverride,
    settledAt: shell.settledAt,
    snoozedUntil: shell.snoozedUntil ?? null,
    pinnedAt: shell.pinnedAt ?? null,
    lastVisitedAt: shell.lastVisitedAt ?? null,
    deletedAt: shell.deletedAt,
  };
}

function runs(
  thread: OrchestrationV2AppThread,
  facts: PaddockThreadFacts,
): ReadonlyArray<OrchestrationV2Run> {
  const userMessageIds = new Map<RunId, MessageId>();
  for (const { item } of facts.visibleTurnItems) {
    if (item.type === "user_message" && item.runId !== null && !userMessageIds.has(item.runId)) {
      userMessageIds.set(item.runId, item.messageId);
    }
  }
  return facts.nodes.flatMap((node): ReadonlyArray<OrchestrationV2Run> => {
    if (node.kind !== "turn") return NONE;
    const run = paddockTurnRun(node.turn, facts.openTurnId);
    return [
      {
        id: run.runId,
        threadId: thread.id,
        ordinal: node.turn.index,
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: userMessageIds.get(run.runId) ?? MessageId.make(`${run.runId}:user`),
        rootNodeId: null,
        activeAttemptId: null,
        status: run.status,
        requestedAt: run.startedAt,
        startedAt: run.startedAt,
        completedAt: run.status === "running" ? null : run.completedAt,
        checkpointId: null,
        contextHandoffId: null,
      },
    ];
  });
}

function plans(
  thread: OrchestrationV2AppThread,
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2PlanArtifact> {
  return rows.flatMap(({ item }): ReadonlyArray<OrchestrationV2PlanArtifact> =>
    item.type === "todo_list"
      ? [
          {
            id: PlanId.make(item.planId),
            threadId: thread.id,
            runId: item.runId,
            nodeId: NodeId.make(item.id),
            status: "active",
            kind: "todo_list",
            steps: item.steps,
          },
        ]
      : NONE,
  );
}

function subagents(
  thread: OrchestrationV2AppThread,
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  threads: ReadonlyMap<string, Thread>,
  known: ReadonlyMap<string, PaddockSubagentFacts>,
): ReadonlyArray<OrchestrationV2Subagent> {
  return rows.flatMap(({ item }): ReadonlyArray<OrchestrationV2Subagent> => {
    if (item.type !== "subagent") return NONE;
    const child = threads.get(item.subagentId);
    const facts = known.get(item.subagentId);
    return [
      {
        id: item.subagentId,
        threadId: thread.id,
        runId: item.runId,
        parentNodeId: NodeId.make(item.id),
        origin: item.origin,
        createdBy: thread.createdBy,
        driver: item.driver,
        providerInstanceId: item.providerInstanceId,
        providerThreadId: null,
        childThreadId: item.childThreadId,
        nativeTaskRef: null,
        prompt: item.prompt,
        title: item.title,
        ...(child?.agentType ? { agentType: child.agentType } : {}),
        model: child?.model ?? null,
        ...(facts?.requestedModel
          ? {
              modelSelection: {
                instanceId: item.providerInstanceId,
                model: facts.requestedModel,
              },
            }
          : {}),
        ...(child?.totalTokens != null ? { totalTokens: child.totalTokens } : {}),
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
 * An open Paddock thread as T3's thread projection: its session's shell and its timeline's rows,
 * turns as runs, todo lists and subagents. Each part equal to `previous`'s keeps its identity, and
 * an unchanged thread is `previous` itself.
 */
export function paddockThreadState(
  facts: PaddockThreadFacts,
  previous: EnvironmentThreadState | null,
): EnvironmentThreadState {
  const before = previous === null ? null : Option.getOrNull(previous.data);
  const next = appThread(facts.shell);
  const thread = before !== null && sameThread(before.thread, next) ? before.thread : next;
  const visibleTurnItems = reuse(before?.visibleTurnItems, facts.visibleTurnItems, sameRow);
  const projection: OrchestrationV2ThreadProjection = {
    thread,
    runs: reuse(before?.runs, runs(thread, facts), sameRun),
    attempts: NONE,
    nodes: NONE,
    subagents: reuse(
      before?.subagents,
      subagents(thread, visibleTurnItems, facts.threads, facts.subagents),
      sameSubagent,
    ),
    providerSessions: NONE,
    providerThreads: NONE,
    providerTurns: NONE,
    runtimeRequests: NONE,
    messages: NONE,
    plans: reuse(before?.plans, plans(thread, visibleTurnItems), samePlan),
    turnItems:
      before !== null && visibleTurnItems === before.visibleTurnItems
        ? before.turnItems
        : visibleTurnItems.map(({ item }) => item),
    checkpointScopes: NONE,
    checkpoints: NONE,
    contextHandoffs: NONE,
    contextTransfers: NONE,
    visibleTurnItems,
    updatedAt: facts.shell.updatedAt,
  };
  const data =
    before !== null &&
    projection.thread === before.thread &&
    projection.runs === before.runs &&
    projection.subagents === before.subagents &&
    projection.plans === before.plans &&
    projection.visibleTurnItems === before.visibleTurnItems &&
    DateTime.Equivalence(projection.updatedAt, before.updatedAt)
      ? before
      : projection;
  const history =
    previous !== null &&
    previous.history.hasMoreHistory === facts.hasMore &&
    previous.history.loading === facts.loadingMore
      ? previous.history
      : { ...EMPTY_THREAD_HISTORY_META, hasMoreHistory: facts.hasMore, loading: facts.loadingMore };
  const error =
    previous !== null && Option.getOrNull(previous.error) === facts.error
      ? previous.error
      : Option.fromNullishOr(facts.error);
  if (
    previous !== null &&
    previous.status === "live" &&
    data === before &&
    history === previous.history &&
    error === previous.error
  ) {
    return previous;
  }
  return {
    data: previous !== null && data === before ? previous.data : Option.some(data),
    status: "live",
    error,
    history,
    sequence: 0,
  };
}

function sameElements<T>(
  left: ReadonlyArray<T>,
  right: ReadonlyArray<T>,
  same: (left: T, right: T) => boolean,
): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every((value, index) => value === right[index] || same(value, right[index]!)))
  );
}

function sameFacts(left: PaddockThreadFacts, right: PaddockThreadFacts): boolean {
  return (
    left.loading === right.loading &&
    left.hasMore === right.hasMore &&
    left.loadingMore === right.loadingMore &&
    left.error === right.error &&
    left.openTurnId === right.openTurnId &&
    left.loadMore === right.loadMore &&
    left.threads === right.threads &&
    left.nodes === right.nodes &&
    arrayElementsEqual(left.tasks, right.tasks) &&
    sameElements(left.visibleTurnItems, right.visibleTurnItems, sameRow) &&
    left.subagents.size === right.subagents.size &&
    [...left.subagents].every(
      ([id, facts]) => right.subagents.get(id)?.requestedModel === facts.requestedModel,
    ) &&
    (left.shell === right.shell || sameShell(left.shell, right.shell))
  );
}

interface OwnedFacts {
  readonly owner: object;
  readonly facts: PaddockThreadFacts;
}

const NO_OWNERS: ReadonlyArray<OwnedFacts> = Object.freeze([]);

/** One open view of a Paddock thread: what it publishes stays until it publishes again or releases. */
export interface PaddockThreadFactsOwner {
  readonly publish: (
    environmentId: EnvironmentId,
    shell: OrchestrationV2ThreadShell,
    timeline: PaddockThreadTimelineFacts,
  ) => void;
  readonly release: () => void;
}

/**
 * The T3 thread state of Paddock agents' threads, from the views that have them open. A thread
 * open in more than one view reads the view that opened it last; a thread no view has open, or
 * whose timeline is still loading, has no state.
 */
export function createPaddockThreadFacts<E>(input: {
  readonly directory: Pick<AgentDirectory<E>, "agentListAtom">;
  readonly label: string;
}) {
  const ownersFamily = Atom.family((key: string) =>
    Atom.make(NO_OWNERS).pipe(Atom.withLabel(`${input.label}:${key}`)),
  );

  const factsFamily = Atom.family((key: string) =>
    Atom.make((get) => get(ownersFamily(key)).at(-1)?.facts ?? null).pipe(
      Atom.withLabel(`${input.label}:facts:${key}`),
    ),
  );

  const stateFamily = Atom.family((key: string) => {
    const { environmentId } = parseThreadKey(key);
    return Atom.make((get): EnvironmentThreadState | null => {
      if (!get(input.directory.agentListAtom).entries.has(environmentId)) return null;
      const facts = get(factsFamily(key));
      if (facts === null || facts.loading) return EMPTY_ENVIRONMENT_THREAD_STATE;
      return paddockThreadState(facts, Option.getOrNull(get.self<EnvironmentThreadState | null>()));
    }).pipe(Atom.withLabel(`${input.label}:state:${key}`));
  });

  const owner = (registry: AtomRegistry.AtomRegistry): PaddockThreadFactsOwner => {
    const self = {};
    let held: { readonly key: string; readonly unmount: () => void } | null = null;
    const release = () => {
      if (held === null) return;
      const atom = ownersFamily(held.key);
      registry.set(
        atom,
        registry.get(atom).filter((entry) => entry.owner !== self),
      );
      held.unmount();
      held = null;
    };
    const publish: PaddockThreadFactsOwner["publish"] = (environmentId, shell, timeline) => {
      const key = threadKey({ environmentId, threadId: shell.id });
      if (held?.key !== key) {
        release();
        held = { key, unmount: registry.mount(ownersFamily(key)) };
      }
      const facts: PaddockThreadFacts = {
        shell,
        nodes: timeline.nodes,
        visibleTurnItems: timeline.visibleTurnItems,
        threads: timeline.threads,
        subagents: timeline.subagents,
        tasks: timeline.tasks,
        openTurnId: timeline.openTurnId,
        loading: timeline.loading,
        hasMore: timeline.hasMore,
        loadingMore: timeline.loadingMore,
        error: timeline.error,
        loadMore: timeline.loadMore,
      };
      const atom = ownersFamily(key);
      const owners = registry.get(atom);
      const current = owners.find((entry) => entry.owner === self);
      if (current !== undefined && sameFacts(current.facts, facts)) return;
      const owned = { owner: self, facts };
      registry.set(
        atom,
        owners.some((entry) => entry.owner === self)
          ? owners.map((entry) => (entry.owner === self ? owned : entry))
          : [...owners, owned],
      );
    };
    return { publish, release };
  };

  /** Pages the open agent thread one page further back; null for a thread that is not an agent's. */
  const loadEarlier = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<ThreadHistoryLoadEarlierResult> | null => {
    if (!registry.get(input.directory.agentListAtom).entries.has(environmentId)) return null;
    const facts = registry.get(factsFamily(threadKey({ environmentId, threadId })));
    if (facts === null || !facts.hasMore) return Promise.resolve({ _tag: "noop" });
    return facts.loadMore().then(
      () => ({ _tag: "loaded" }),
      (cause: unknown) => ({
        _tag: "error",
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    );
  };

  return {
    factsAtom: factsFamily,
    stateAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      stateFamily(threadKey({ environmentId, threadId })),
    owner,
    loadEarlier,
  };
}
