// @effect-diagnostics globalTimers:off - A page ends after the SDK flushes it, outside an Effect runtime.
import type { LiveFacts, Session, Thread, TurnHead } from "@paddockai/client";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  PlanId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { paddockChildThreadId } from "../paddockChildThreadRef.ts";
import { paddockChildThreadShell } from "../paddockChildThreads.ts";
import { paddockThreadShell, type PaddockPullRequestStatus } from "../paddockSessions.ts";
import {
  paddockTurnRun,
  paddockTurnRunStatus,
  type PaddockSubagentFacts,
  type PaddockTimelineNode,
  type PaddockTimelineSegment,
  type PaddockTimelineSnapshot,
} from "../paddockTimeline.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "../state/entities.ts";
import type { ThreadHistoryLoadEarlierResult } from "../state/threadHistoryController.ts";
import { EMPTY_THREAD_HISTORY_META } from "../state/threadHistoryMerge.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "../state/threadState.ts";
import type { AgentDirectory } from "./directory.ts";

/** An open Paddock thread: one snapshot of its timeline and the shell built from it. */
export interface PaddockThreadFacts extends PaddockTimelineSnapshot {
  readonly shell: OrchestrationV2ThreadShell;
}

/** What the shell of an open thread reads beside its session. */
/**
 * What the shell of an open thread reads beside its session: for the main thread, its live model
 * and pull requests; for one of the session's child threads, the child thread itself.
 */
export type PaddockThreadShellInputs =
  | {
      readonly liveModel: string | null;
      readonly liveEffort?: LiveFacts["effort"];
      readonly pullRequestStatuses: ReadonlyArray<PaddockPullRequestStatus>;
    }
  | { readonly thread: Thread };

function sameInputs(left: PaddockThreadShellInputs, right: PaddockThreadShellInputs): boolean {
  return "thread" in left
    ? "thread" in right && left.thread === right.thread
    : !("thread" in right) &&
        left.liveModel === right.liveModel &&
        left.liveEffort === right.liveEffort &&
        left.pullRequestStatuses === right.pullRequestStatuses;
}

const NONE: ReadonlyArray<never> = Object.freeze([]);

interface Derived<T> {
  readonly value: T;
  readonly deps: ReadonlyArray<unknown>;
}

function derived<K extends object, T>(
  cache: WeakMap<K, Derived<T>>,
  key: K,
  deps: ReadonlyArray<unknown>,
  build: () => T,
): T {
  const hit = cache.get(key);
  if (hit !== undefined && arrayElementsEqual(hit.deps, deps)) return hit.value;
  const value = build();
  cache.set(key, { value, deps });
  return value;
}

function kept<T>(previous: ReadonlyArray<T> | undefined, next: ReadonlyArray<T>) {
  if (next.length === 0) return NONE;
  return previous !== undefined && arrayElementsEqual(previous, next) ? previous : next;
}

const appThreads = new WeakMap<OrchestrationV2ThreadShell, OrchestrationV2AppThread>();
const plansByItem = new WeakMap<OrchestrationV2TurnItem, Derived<OrchestrationV2PlanArtifact>>();
const subagentsByItem = new WeakMap<OrchestrationV2TurnItem, Derived<OrchestrationV2Subagent>>();

type SubagentItem = Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;
type PlanItem = Extract<OrchestrationV2TurnItem, { readonly type: "todo_list" }>;

/** What one segment of the timeline holds for the projection, read once per segment. */
interface SegmentRows {
  readonly userMessageId: MessageId | null;
  readonly plans: ReadonlyArray<PlanItem>;
  readonly subagents: ReadonlyArray<SubagentItem>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}

const segmentRows = new WeakMap<PaddockTimelineSegment, SegmentRows>();

function rowsOf(segment: PaddockTimelineSegment): SegmentRows {
  let read = segmentRows.get(segment);
  if (read === undefined) {
    let userMessageId: MessageId | null = null;
    const plans: Array<PlanItem> = segment.clearedPlan ? [segment.clearedPlan] : [];
    const subagents: Array<SubagentItem> = [];
    const turnItems: Array<OrchestrationV2TurnItem> = [];
    for (const { item } of segment.rows) {
      turnItems.push(item);
      if (userMessageId === null && item.type === "user_message" && item.runId !== null) {
        userMessageId = item.messageId;
      }
      if (item.type === "todo_list") plans.push(item);
      if (item.type === "subagent") subagents.push(item);
    }
    read = {
      userMessageId,
      plans: plans.length === 0 ? NONE : plans,
      subagents: subagents.length === 0 ? NONE : subagents,
      turnItems,
    };
    segmentRows.set(segment, read);
  }
  return read;
}

/** Each flattened part with the per-segment arrays it was flattened from. */
const flattenedFrom = new WeakMap<ReadonlyArray<unknown>, ReadonlyArray<ReadonlyArray<unknown>>>();

/** `previous` itself while every segment's part is the one it was flattened from. */
function flattened<T>(
  previous: ReadonlyArray<T> | undefined,
  parts: ReadonlyArray<ReadonlyArray<T>>,
): ReadonlyArray<T> {
  const from = previous === undefined ? undefined : flattenedFrom.get(previous);
  if (previous !== undefined && from !== undefined && arrayElementsEqual(from, parts)) {
    return previous;
  }
  const next = kept(previous, parts.flat());
  flattenedFrom.set(next, parts);
  return next;
}

function appThread(shell: OrchestrationV2ThreadShell): OrchestrationV2AppThread {
  let thread = appThreads.get(shell);
  if (thread === undefined) {
    thread = {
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
    appThreads.set(shell, thread);
  }
  return thread;
}

function oldestTurnId(nodes: ReadonlyArray<PaddockTimelineNode>): string | null {
  const first = nodes.find((node) => node.kind === "turn");
  return first?.kind === "turn" ? first.turn.id : null;
}

interface RunEntry {
  readonly status: OrchestrationV2RunStatus;
  readonly userMessageId: MessageId;
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "providerInstanceId">;
  readonly instanceId: string;
  readonly model: string;
  readonly run: OrchestrationV2Run;
}

const runsByTurn = new WeakMap<TurnHead, RunEntry>();

function runs(
  thread: OrchestrationV2AppThread,
  facts: PaddockThreadFacts,
): ReadonlyArray<OrchestrationV2Run> {
  const { instanceId, model } = thread.modelSelection;
  const out: Array<OrchestrationV2Run> = [];
  for (const segment of facts.segments) {
    const turn = segment.turn;
    if (turn === null) continue;
    const status = paddockTurnRunStatus(turn, facts.openTurnId);
    const userMessageId = rowsOf(segment).userMessageId ?? MessageId.make(`${turn.id}:user`);
    const hit = runsByTurn.get(turn);
    if (
      hit !== undefined &&
      hit.status === status &&
      hit.userMessageId === userMessageId &&
      hit.thread.id === thread.id &&
      hit.thread.providerInstanceId === thread.providerInstanceId &&
      hit.instanceId === instanceId &&
      hit.model === model
    ) {
      out.push(hit.run);
      continue;
    }
    const run = paddockTurnRun(turn, facts.openTurnId);
    const built: OrchestrationV2Run = {
      id: run.runId,
      threadId: thread.id,
      ordinal: turn.index,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      userMessageId,
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: run.startedAt,
      startedAt: run.startedAt,
      completedAt: status === "running" ? null : run.completedAt,
      checkpointId: null,
      contextHandoffId: null,
    };
    runsByTurn.set(turn, { status, userMessageId, thread, instanceId, model, run: built });
    out.push(built);
  }
  return out;
}

/** A segment's parts are kept by its turn, which outlives the segment while the turn streams. */
const partKey = (segment: PaddockTimelineSegment): object => segment.turn ?? segment;

const plansBySegment = new WeakMap<
  object,
  {
    readonly threadId: ThreadId;
    readonly items: ReadonlyArray<PlanItem>;
    readonly plans: ReadonlyArray<OrchestrationV2PlanArtifact>;
  }
>();

function segmentPlans(
  thread: OrchestrationV2AppThread,
  segment: PaddockTimelineSegment,
): ReadonlyArray<OrchestrationV2PlanArtifact> {
  const items = rowsOf(segment).plans;
  const hit = plansBySegment.get(partKey(segment));
  if (hit !== undefined && hit.threadId === thread.id && arrayElementsEqual(hit.items, items)) {
    return hit.plans;
  }
  const plans =
    items.length === 0
      ? NONE
      : items.map((item) =>
          derived(plansByItem, item, [thread.id], (): OrchestrationV2PlanArtifact => ({
            id: PlanId.make(item.planId),
            threadId: thread.id,
            runId: item.runId,
            nodeId: NodeId.make(item.id),
            status: "active",
            kind: "todo_list",
            steps: item.steps,
          })),
        );
  plansBySegment.set(partKey(segment), { threadId: thread.id, items, plans });
  return plans;
}

interface SegmentSubagents {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "createdBy">;
  readonly items: ReadonlyArray<SubagentItem>;
  readonly children: ReadonlyArray<Thread | undefined>;
  readonly requested: ReadonlyArray<string | null>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
}

const subagentsBySegment = new WeakMap<object, SegmentSubagents>();

function segmentSubagents(
  thread: OrchestrationV2AppThread,
  segment: PaddockTimelineSegment,
  threads: ReadonlyMap<string, Thread>,
  known: ReadonlyMap<string, PaddockSubagentFacts>,
): ReadonlyArray<OrchestrationV2Subagent> {
  const items = rowsOf(segment).subagents;
  if (items.length === 0) return NONE;
  const hit = subagentsBySegment.get(partKey(segment));
  if (
    hit !== undefined &&
    hit.thread.id === thread.id &&
    hit.thread.createdBy === thread.createdBy &&
    arrayElementsEqual(hit.items, items) &&
    items.every(
      (item, index) =>
        hit.children[index] === threads.get(item.subagentId) &&
        hit.requested[index] === (known.get(item.subagentId)?.requestedModel ?? null),
    )
  ) {
    return hit.subagents;
  }
  const children = items.map((item) => threads.get(item.subagentId));
  const requested = items.map((item) => known.get(item.subagentId)?.requestedModel ?? null);
  const subagents = items.map((item, index) => {
    const child = children[index];
    const requestedModel = requested[index] ?? null;
    return derived(
      subagentsByItem,
      item,
      [thread.id, thread.createdBy, child, requestedModel],
      (): OrchestrationV2Subagent => ({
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
        ...(requestedModel
          ? { modelSelection: { instanceId: item.providerInstanceId, model: requestedModel } }
          : {}),
        ...(child?.totalTokens != null ? { totalTokens: child.totalTokens } : {}),
        status: item.status,
        ...(item.progress ? { progress: item.progress } : {}),
        result: item.result ?? null,
        startedAt: item.startedAt,
        completedAt: item.completedAt,
        updatedAt: item.updatedAt,
      }),
    );
  });
  subagentsBySegment.set(partKey(segment), { thread, items, children, requested, subagents });
  return subagents;
}

function turnItems(
  segments: ReadonlyArray<PaddockTimelineSegment>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const items = segments.flatMap((segment) => rowsOf(segment).turnItems);
  return items.length === 0 ? NONE : items;
}

/**
 * An open Paddock thread as T3's thread projection: turns as runs, todo lists and subagents, each
 * derived once per timeline segment, so a streamed delta costs its segment and an unchanged thread
 * is `previous` itself. For an agent thread the history cursor is the oldest loaded turn's id.
 */
export function paddockThreadState(
  facts: PaddockThreadFacts,
  previous: EnvironmentThreadState | null,
): EnvironmentThreadState {
  const before = previous === null ? null : Option.getOrNull(previous.data);
  const thread = appThread(facts.shell);
  const sameRows = before !== null && facts.visibleTurnItems === before.visibleTurnItems;
  const projection: OrchestrationV2ThreadProjection = {
    thread,
    runs: kept(before?.runs, runs(thread, facts)),
    attempts: NONE,
    nodes: NONE,
    subagents: flattened(
      before?.subagents,
      facts.segments.map((segment) =>
        segmentSubagents(thread, segment, facts.threads, facts.subagents),
      ),
    ),
    providerSessions: NONE,
    providerThreads: NONE,
    providerTurns: NONE,
    runtimeRequests: NONE,
    messages: NONE,
    plans: flattened(
      before?.plans,
      facts.segments.map((segment) => segmentPlans(thread, segment)),
    ),
    turnItems: sameRows ? before.turnItems : turnItems(facts.segments),
    checkpointScopes: NONE,
    checkpoints: NONE,
    contextHandoffs: NONE,
    contextTransfers: NONE,
    visibleTurnItems: sameRows
      ? before.visibleTurnItems
      : facts.visibleTurnItems.length === 0
        ? NONE
        : facts.visibleTurnItems,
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
  const historyCursor = facts.hasMore ? oldestTurnId(facts.nodes) : null;
  const history =
    previous !== null &&
    previous.history.hasMoreHistory === facts.hasMore &&
    previous.history.loading === facts.loadingMore &&
    previous.history.historyCursor === historyCursor
      ? previous.history
      : {
          ...EMPTY_THREAD_HISTORY_META,
          historyCursor,
          hasMoreHistory: facts.hasMore,
          loading: facts.loadingMore,
        };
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

interface OwnedFacts {
  readonly owner: object;
  readonly facts: PaddockThreadFacts;
  readonly loadEarlier: () => Promise<ThreadHistoryLoadEarlierResult>;
}

const NO_OWNERS: ReadonlyArray<OwnedFacts> = Object.freeze([]);
const NOOP: ThreadHistoryLoadEarlierResult = { _tag: "noop" };

/**
 * One open view of a Paddock thread, bound to the timeline sink of that view: a session's main
 * thread, or one of its child threads under that child thread's id. What it publishes stays until
 * it publishes again or releases; a page it loads resolves once a published snapshot holds it.
 */
export interface PaddockThreadFactsOwner {
  readonly publish: (snapshot: PaddockTimelineSnapshot, inputs: PaddockThreadShellInputs) => void;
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
      if (facts === null) return EMPTY_ENVIRONMENT_THREAD_STATE;
      return paddockThreadState(facts, Option.getOrNull(get.self<EnvironmentThreadState | null>()));
    }).pipe(Atom.withLabel(`${input.label}:state:${key}`));
  });

  const owner = (registry: AtomRegistry.AtomRegistry): PaddockThreadFactsOwner => {
    const self = {};
    let held: { readonly key: string; readonly unmount: () => void } | null = null;
    let published: {
      readonly snapshot: PaddockTimelineSnapshot;
      readonly inputs: PaddockThreadShellInputs;
      readonly facts: PaddockThreadFacts;
    } | null = null;
    let page: {
      readonly hasMore: boolean;
      readonly error: string | null;
      readonly oldest: string | null;
      loading: boolean;
      fetched: boolean;
      readonly resolve: (result: ThreadHistoryLoadEarlierResult) => void;
      readonly done: Promise<ThreadHistoryLoadEarlierResult>;
    } | null = null;

    const settle = (result: ThreadHistoryLoadEarlierResult) => {
      const waiting = page;
      page = null;
      waiting?.resolve(result);
    };

    const release = () => {
      settle(NOOP);
      published = null;
      if (held === null) return;
      const atom = ownersFamily(held.key);
      registry.set(
        atom,
        registry.get(atom).filter((entry) => entry.owner !== self),
      );
      held.unmount();
      held = null;
    };

    const loadEarlier = (): Promise<ThreadHistoryLoadEarlierResult> => {
      if (page !== null) return page.done;
      const facts = published?.facts;
      if (facts === undefined || !facts.hasMore) return Promise.resolve(NOOP);
      let resolve!: (result: ThreadHistoryLoadEarlierResult) => void;
      const done = new Promise<ThreadHistoryLoadEarlierResult>((settled) => {
        resolve = settled;
      });
      const current = {
        hasMore: facts.hasMore,
        error: facts.error,
        oldest: oldestTurnId(facts.nodes),
        loading: facts.loadingMore,
        fetched: false,
        resolve,
        done,
      };
      page = current;
      const fetched = () => {
        if (page !== current) return;
        current.fetched = true;
        setTimeout(() => {
          if (page === current) settle(result(published?.facts.error ?? null));
        }, 0);
      };
      void facts.loadMore().then(fetched, fetched);
      return done;
    };

    const result = (error: string | null): ThreadHistoryLoadEarlierResult =>
      error === null ? { _tag: "loaded" } : { _tag: "error", message: error };

    const observe = (facts: PaddockThreadFacts) => {
      if (page === null) return;
      if (facts.loadingMore) {
        page.loading = true;
        return;
      }
      if (
        page.loading ||
        page.fetched ||
        facts.hasMore !== page.hasMore ||
        facts.error !== page.error ||
        oldestTurnId(facts.nodes) !== page.oldest
      ) {
        settle(result(facts.error));
      }
    };

    const shellOf = (
      session: Session,
      snapshot: PaddockTimelineSnapshot,
      inputs: PaddockThreadShellInputs,
    ) => {
      const previous = published;
      if (
        previous !== null &&
        previous.snapshot.session === session &&
        previous.snapshot.locale === snapshot.locale &&
        sameInputs(previous.inputs, inputs)
      ) {
        return previous.facts.shell;
      }
      return "thread" in inputs
        ? paddockChildThreadShell(session, inputs.thread, snapshot.resolve)
        : paddockThreadShell(
            session,
            undefined,
            inputs.liveModel === null
              ? null
              : { model: inputs.liveModel, effort: inputs.liveEffort ?? null },
            snapshot.resolve,
            inputs.pullRequestStatuses,
          );
    };

    const publish: PaddockThreadFactsOwner["publish"] = (snapshot, inputs) => {
      const session = snapshot.session;
      const main = snapshot.threadId === "main";
      const childInputs = "thread" in inputs;
      if (session === null || snapshot.loading || main === childInputs) {
        release();
        return;
      }
      if (
        published !== null &&
        published.snapshot === snapshot &&
        sameInputs(published.inputs, inputs)
      ) {
        return;
      }
      const key = threadKey({
        environmentId: EnvironmentId.make(session.agentId),
        threadId: main
          ? ThreadId.make(session.id)
          : paddockChildThreadId({ sessionId: session.id, threadId: snapshot.threadId }),
      });
      if (held?.key !== key) {
        release();
        held = { key, unmount: registry.mount(ownersFamily(key)) };
      }
      const facts: PaddockThreadFacts = { ...snapshot, shell: shellOf(session, snapshot, inputs) };
      published = { snapshot, inputs, facts };
      const atom = ownersFamily(key);
      const owners = registry.get(atom);
      const owned: OwnedFacts = { owner: self, facts, loadEarlier };
      registry.set(
        atom,
        owners.some((entry) => entry.owner === self)
          ? owners.map((entry) => (entry.owner === self ? owned : entry))
          : [...owners, owned],
      );
      observe(facts);
    };

    return { publish, release };
  };

  /**
   * Pages the open agent thread one page further back, resolving once its published state holds
   * the page; null for a thread that is not an agent's. A page that brings nothing changes nothing
   * a view publishes, so a page also ends once its read is done and the SDK has flushed it.
   */
  const loadEarlier = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<ThreadHistoryLoadEarlierResult> | null => {
    if (!registry.get(input.directory.agentListAtom).entries.has(environmentId)) return null;
    const owned = registry.get(ownersFamily(threadKey({ environmentId, threadId }))).at(-1);
    return owned === undefined ? Promise.resolve(NOOP) : owned.loadEarlier();
  };

  return {
    factsAtom: factsFamily,
    stateAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      stateFamily(threadKey({ environmentId, threadId })),
    owner,
    loadEarlier,
  };
}
