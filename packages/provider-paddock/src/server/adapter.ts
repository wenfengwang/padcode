// @effect-diagnostics effectFnOpportunity:off
/**
 * The Paddock provider adapter (plan §2): a T3 thread is a Paddock session of the agent that holds
 * the project's sandbox, created on the first send (keyed by thread and harness) unless the
 * provider thread is already bound to one; a run is a send with a deterministic message id; events
 * come from the agent's stream filtered to the session.
 */
import type {
  Event as PaddockEvent,
  Paddock,
  Session as PaddockSession,
  StreamFrame,
  Task as PaddockTask,
  TaskOutput as PaddockTaskOutput,
  Thread as PaddockThread,
} from "@paddockai/server";
import {
  ProviderDriverKind,
  type MessageId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Notification,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2TurnItemStatus,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2WorkflowAgent,
  type PlanId,
  type ProviderInstanceId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type RuntimeRequestId,
  type ServerProviderModel,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  backgroundWorkNotification,
  type BackgroundWorkReport,
} from "@t3tools/provider-core/server/notification";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";

import type { PaddockSettings } from "../settings.ts";
import { type PaddockApiError, toPaddockApiError } from "./errors.ts";
import { readPaddockHistory } from "../history.ts";
import { deriveMessageId, paddockApi, parseSandboxPath } from "../sandbox.ts";
import {
  outputChunk,
  outputText,
  snapshotDelta,
  toPaddockAnswers,
  toPermissionMode,
  toPlanSteps,
  toT3Question,
  toolPresentation,
  type PaddockPermissionMode,
  type PaddockQuestion,
} from "./mapping.ts";

export const PADDOCK_PROVIDER = ProviderDriverKind.make("paddock");

const MAIN_THREAD = "main";
const LIVE_POLL_MS = 2_000;
const CALL_TIMEOUT = Duration.seconds(30);
const LONG_CALL_TIMEOUT = Duration.minutes(5);

/** Plan §2.5: the honest profile of Paddock 0.1. */
export const PaddockProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: true,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: true,
    // T3 owns the queue: a queued message is held by T3 and sent as the next run after turn.terminal.
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: true,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

/** Sandbox folder for composer attachments, outside the checkout (plan §3.2). */
export const ATTACHMENT_DIR = "/home/user/.paddock-code/attachments";

export interface PaddockAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: PaddockSettings;
  readonly modelCatalog: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  /** Tests inject a client; production uses the server's one client. */
  readonly client?: () => Paddock;
  readonly interruptTimeoutMs?: number;
}

type ItemKind = "assistant" | "reasoning" | "tool" | "system" | "error" | "compaction";

interface ItemState {
  readonly key: string;
  readonly kind: ItemKind;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  text: string;
  toolName?: string;
  rawName?: string;
  input?: unknown;
  output?: string;
  stored?: boolean;
  closed?: boolean;
  /** The Paddock thread this tool call started; the row shows that subagent instead. */
  subagent?: string;
}

/** The transcript rows of one T3 thread: the main turn of a run, or a child thread. */
interface Rows {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly rootNodeId: NodeId;
  readonly prefix: string;
  readonly items: Map<string, ItemState>;
  readonly progress: Map<string, string>;
  readonly cutOff: Map<ItemKind, string>;
  readonly aliases: Map<string, string>;
  nextOrdinal: number;
  lastAssistantText: string | undefined;
}

interface ActiveTurn extends Rows {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly sentMessageId: string;
  accepted: boolean;
  tookOther: boolean;
  cancelled: boolean;
  paddockTurnId: string | undefined;
  wakeTurnId: string | undefined;
  readonly errors: Map<string, string>;
  planId: PlanId | undefined;
  finished: boolean;
  readonly done: Deferred.Deferred<void>;
}

type ChildKind = "subagent" | "workflow" | "workflow_agent";

/** A Paddock child thread: a subagent, a workflow or a workflow's agent, shown as a T3 child thread. */
interface ChildThread {
  readonly id: string;
  readonly kind: ChildKind;
  readonly parent: ChildThread | undefined;
  readonly appThread: OrchestrationV2AppThread;
  readonly rows: Rows;
  readonly host: Rows;
  readonly hostItem: ItemState;
  subagent: OrchestrationV2Subagent;
  openTurn: string | undefined;
  ended: boolean;
  readonly agents: Array<OrchestrationV2WorkflowAgent>;
  readonly agentIndex: number;
  phase: number | null;
  result: string | null;
  error: string | null;
}

interface TaskRecord {
  readonly id: string;
  readonly kind: string;
  readonly command: string | null;
  readonly description: string | null;
  readonly threadId: string;
  readonly runId: RunId | null;
  startedAt: DateTime.Utc;
  state: "running" | "completed" | "failed" | "stopped";
  exitCode: number | null;
  endedAt: DateTime.Utc | null;
  output: PaddockTaskOutput | null;
  outputTruncated: boolean;
}

interface Wake {
  readonly turnId: string;
  readonly seq: number;
  readonly messageId: MessageId;
}

interface SystemNotice {
  readonly text: string;
  readonly reason: string;
}

interface HeldTurn {
  readonly turnId: string;
  readonly seq: number;
  readonly origin: "harness" | "system";
  readonly triggers: ReadonlyArray<PaddockTrigger>;
  readonly notice: SystemNotice | undefined;
}

const SYSTEM_SUMMARY: Record<string, string> = {
  interrupted: "Paddock continued an interrupted turn",
  rolled_back: "Paddock restored the sandbox from an older snapshot",
  recreated: "Paddock recreated the sandbox",
  conversation_lost: "Paddock lost the conversation and started a new one",
};

const systemNotification = (notice: SystemNotice | undefined): OrchestrationV2Notification => ({
  source: { kind: "system" },
  outcome: "updated",
  summary: (notice && SYSTEM_SUMMARY[notice.reason]) ?? "Paddock started a turn",
  ...(notice?.text ? { detail: notice.text } : {}),
});

const replayedDispatch = (result: unknown) =>
  typeof result === "object" && result !== null && "replayed" in result && result.replayed === true;

interface PaddockTrigger {
  readonly kind: string;
  readonly id: string;
  readonly outcome: string;
}

const triggerReport = (
  trigger: PaddockTrigger,
  live: PaddockSession["live"] | undefined,
  known: {
    readonly childThreadId?: ThreadId | undefined;
    readonly task?: TaskRecord | undefined;
  },
): BackgroundWorkReport => {
  const outcome =
    trigger.outcome === "completed"
      ? "completed"
      : trigger.outcome === "failed"
        ? "failed"
        : trigger.outcome === "stopped"
          ? "cancelled"
          : "unknown";
  if (trigger.kind === "thread") {
    const child = live?.threads?.find((candidate) => candidate.id === trigger.id);
    return {
      kind: "subagent",
      label: child?.description ?? undefined,
      outcome,
      ...(known.childThreadId ? { childThreadId: known.childThreadId } : {}),
    };
  }
  const task = live?.tasks?.find((candidate) => candidate.id === trigger.id) ?? known.task;
  const label = task?.description ?? task?.command ?? undefined;
  if (task?.kind === "shell")
    return { kind: "command", label, exitCode: task.exitCode ?? undefined, outcome };
  if (task?.kind === "monitor") return { kind: "monitor", label, outcome };
  return { kind: "background_task", label, outcome };
};

const subagentStatus = (outcome: string): "completed" | "failed" | "cancelled" =>
  outcome === "completed" ? "completed" : outcome === "failed" ? "failed" : "cancelled";

const totalTokens = (
  usage:
    | {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cacheReadTokens?: number;
        readonly cacheWriteTokens?: number;
      }
    | null
    | undefined,
) =>
  usage
    ? usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0)
    : undefined;

interface PendingQuestionEntry {
  readonly eventId: string;
  readonly questions: ReadonlyArray<PaddockQuestion>;
  readonly outlivesTurn: boolean;
  request: OrchestrationV2RuntimeRequest;
  node: OrchestrationV2ExecutionNode;
  item: OrchestrationV2TurnItem;
  answers?: Record<string, unknown>;
}

const nativeRef = (nativeId: string) => ({
  driver: PADDOCK_PROVIDER,
  nativeId,
  strength: "strong" as const,
});

const errorMessage = (cause: unknown): string => {
  if (cause instanceof Error && cause.message) return cause.message;
  const squashed = Cause.isCause(cause) ? Cause.squash(cause) : cause;
  if (squashed instanceof Error && squashed.message) return squashed.message;
  return String(squashed);
};

const isTerminal = (status: OrchestrationV2TurnItemStatus) =>
  status !== "running" && status !== "pending" && status !== "waiting";

export const makePaddockAdapterV2 = Effect.fn("makePaddockAdapterV2")(function* (
  options: PaddockAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const client = options.client ?? paddockApi;
  const harness = options.settings.harness || "claude-code";

  const protocolError = (detail: string, cause?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: PADDOCK_PROVIDER,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const call = <A>(
    detail: string,
    run: (api: Paddock) => Promise<A>,
    timeout: Duration.Duration = CALL_TIMEOUT,
  ) =>
    Effect.tryPromise({
      try: () => run(client()),
      catch: (cause) => protocolError(`${detail}: ${errorMessage(cause)}`, cause),
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(protocolError(`${detail}: no answer within ${Duration.format(timeout)}`)),
      }),
    );

  const resolveModel = Effect.fnUntraced(function* (selection: ModelSelection) {
    const catalog = yield* options.modelCatalog;
    if (catalog.some((model) => model.slug === selection.model)) return selection.model;
    return catalog.find((model) => model.isDefault)?.slug ?? catalog[0]?.slug ?? selection.model;
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: PADDOCK_PROVIDER,
    catchesUpMissedTurns: true,
    getCapabilities: () => Effect.succeed(PaddockProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    openSession: Effect.fn("PaddockAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (!options.settings.enabled)
        return yield* protocolError("The Paddock provider is disabled");
      const scope = yield* Effect.scope;
      const requestedCwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const location = parseSandboxPath(requestedCwd);
      if (!location)
        return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: PADDOCK_PROVIDER,
          providerSessionId: input.providerSessionId,
          cause: `Paddock threads run in a Paddock sandbox; ${requestedCwd} is not a /sandboxes/<agent>/ path.`,
        });
      const agentId = location.agentId;
      const sandboxCwd = location.path;
      const now = yield* DateTime.now;
      let session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: PADDOCK_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd: requestedCwd,
        model: input.modelSelection.model,
        capabilities: PaddockProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const commands = yield* Semaphore.make(1);
      const eventPermit = yield* Semaphore.make(1);
      let closed = false;
      let paddockSessionId: string | undefined;
      let thread: OrchestrationV2ProviderThread | undefined;
      let active: ActiveTurn | undefined;
      let lastTurn: ActiveTurn | undefined;
      let wake: Wake | undefined;
      const offeredWakes = new Set<string>();
      const held: Array<HeldTurn> = [];
      const known = new Map<string, HeldTurn>();
      const wakes = new Map<string, Wake>();
      const shown = new Set<string>();
      let caughtUpWaiters: Array<Deferred.Deferred<void>> = [];
      const shownErrors = new Set<string>();
      let headStart = 0;
      const turnStarts = new Map<string, number>();
      const turnEnds = new Map<string, number>();
      const raisedErrors = new Map<string, { readonly type: string; readonly message: string }>();
      let systemNotice: SystemNotice | undefined;
      let permissionMode: PaddockPermissionMode | null = null;
      let lastSeq = 0;
      let streamFiber: Fiber.Fiber<void, never> | undefined;
      let streamOpen = false;
      const steers = new Map<
        string,
        {
          readonly runId: ActiveTurn["input"]["runId"];
          readonly messageId: ActiveTurn["input"]["message"]["messageId"];
        }
      >();
      const pending = new Map<RuntimeRequestId, PendingQuestionEntry>();
      const pendingByEvent = new Map<string, RuntimeRequestId>();
      const children = new Map<string, ChildThread>();
      const tasks = new Map<string, TaskRecord>();
      const lostWork: Array<OrchestrationV2PendingBackgroundTask> = [];
      /** Top-level children with no rows: they started before this session attached, or outside the turns it shows. */
      const untracked = new Map<
        string,
        {
          readonly kind: string;
          readonly childThreadId: ThreadId | undefined;
          readonly description: string | undefined;
          running: boolean;
        }
      >();
      const nested = new Set<string>();

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const updateSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        session = {
          ...session,
          status,
          lastError:
            lastError === null ? null : makeProviderFailure({ message: lastError }).message,
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_session.updated",
          driver: PADDOCK_PROVIDER,
          providerSession: session,
        });
      });

      const taskItemId = (taskId: string) =>
        idAllocator.derive.turnItemFromProviderItem({
          driver: PADDOCK_PROVIDER,
          nativeItemId: `${options.instanceId}:${paddockSessionId}:task:${taskId}`,
        });

      /** Paddock's running tasks and top-level child threads, which keep the thread busy. */
      const roster = (threadId: ThreadId): Array<OrchestrationV2PendingBackgroundTask> => [
        ...[...tasks.values()]
          .filter((task) => task.state === "running")
          .map((task) => {
            const description = task.description?.trim() || task.command?.trim() || undefined;
            return {
              kind:
                task.kind === "shell"
                  ? ("command" as const)
                  : task.kind === "monitor"
                    ? ("monitor" as const)
                    : ("background_task" as const),
              taskId: task.id,
              itemId: taskItemId(task.id),
              ...(task.command ? { command: task.command } : {}),
              ...(description ? { description } : {}),
              sourceThreadId: threadId,
            };
          }),
        ...[...children.values()]
          .filter(
            (child) =>
              !child.parent &&
              (child.subagent.status === "running" || child.subagent.status === "pending"),
          )
          .map((child) => {
            const description = child.subagent.title?.trim() || undefined;
            return {
              kind: "subagent" as const,
              taskId: child.id,
              childThreadId: child.appThread.id,
              ...(description ? { description } : {}),
            };
          }),
        ...[...untracked]
          .filter(([, child]) => child.running)
          .map(([id, child]) => ({
            kind: "subagent" as const,
            taskId: id,
            ...(child.childThreadId ? { childThreadId: child.childThreadId } : {}),
            ...(child.description ? { description: child.description } : {}),
          })),
      ];

      const updateThread = Effect.fnUntraced(function* (
        patch: Partial<OrchestrationV2ProviderThread>,
        sessionScoped = false,
      ) {
        if (!thread) return;
        const stamped = new Map(
          (thread.pendingBackgroundTasks ?? []).map((entry) => [entry.taskId, entry]),
        );
        thread = {
          ...thread,
          ...patch,
          pendingBackgroundTasks: roster(thread.appThreadId ?? input.threadId).map((entry) => {
            const prior = stamped.get(entry.taskId);
            return {
              ...entry,
              ...(prior?.runId ? { runId: prior.runId } : {}),
              ...(prior?.awaited ? { awaited: prior.awaited } : {}),
            };
          }),
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_thread.updated",
          driver: PADDOCK_PROVIDER,
          providerThread: thread,
          ...(sessionScoped ? { sessionScoped: true } : {}),
        });
      });

      /**
       * Runs read the roster from their own events to know when background work is done. With no
       * turn running there may be no run to read it, so the thread record gets it directly too.
       */
      const refreshRoster = Effect.fnUntraced(function* () {
        yield* updateThread({});
        if (!active || active.finished) yield* updateThread({}, true);
      });

      const identity = (rows: Rows, key: string) => `${rows.prefix}:${key}`;

      const itemFor = (rows: Rows, key: string, kind: ItemKind, time: DateTime.Utc): ItemState => {
        const existing = rows.items.get(key);
        if (existing) return existing;
        const created: ItemState = {
          key,
          kind,
          ordinal: rows.nextOrdinal++,
          startedAt: time,
          text: "",
        };
        rows.items.set(key, created);
        return created;
      };

      const baseItem = (rows: Rows, item: ItemState, time: DateTime.Utc) => {
        const nativeItemId = identity(rows, item.key);
        return {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: PADDOCK_PROVIDER,
            nativeItemId,
          }),
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: PADDOCK_PROVIDER,
            nativeItemId,
          }),
          threadId: rows.threadId,
          runId: rows.runId,
          providerThreadId: rows.providerThreadId,
          providerTurnId: rows.providerTurnId,
          nativeItemRef: nativeRef(item.key),
          parentItemId: null,
          ordinal: item.ordinal,
          startedAt: item.startedAt,
          updatedAt: time,
        };
      };

      const publishNode = (
        rows: Rows,
        base: ReturnType<typeof baseItem>,
        kind: OrchestrationV2ExecutionNode["kind"],
        status: OrchestrationV2TurnItemStatus,
        completedAt: DateTime.Utc | null,
      ) =>
        emit({
          type: "node.updated",
          driver: PADDOCK_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: rows.rootNodeId,
            rootNodeId: rows.rootNodeId,
            kind,
            status,
            countsForRun: false,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: base.nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: base.startedAt,
            completedAt,
          },
        });

      const publishAssistant = Effect.fnUntraced(function* (
        turn: Rows,
        key: string,
        text: string,
        streaming: boolean,
        closedAs: "completed" | "interrupted" = "completed",
        finalAnswer = false,
      ) {
        const time = yield* DateTime.now;
        const item = itemFor(turn, key, "assistant", time);
        item.text = text;
        if (!streaming) item.stored = true;
        const base = baseItem(turn, item, time);
        const messageId = idAllocator.derive.messageFromProviderItem({
          driver: PADDOCK_PROVIDER,
          nativeItemId: identity(turn, key),
        });
        const status: OrchestrationV2TurnItemStatus = streaming ? "running" : closedAs;
        const message: OrchestrationV2ConversationMessage = {
          id: messageId,
          threadId: turn.threadId,
          runId: turn.runId,
          nodeId: base.nodeId,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: item.startedAt,
          updatedAt: time,
        };
        yield* emit({ type: "message.updated", driver: PADDOCK_PROVIDER, message });
        yield* publishNode(turn, base, "assistant_message", status, streaming ? null : time);
        yield* emit({
          type: "turn_item.updated",
          driver: PADDOCK_PROVIDER,
          turnItem: {
            ...base,
            type: "assistant_message",
            ...(finalAnswer ? { phase: "final_answer" as const } : {}),
            status,
            title: null,
            completedAt: streaming ? null : time,
            messageId,
            text,
            streaming,
          },
        });
        if (!streaming) turn.lastAssistantText = text;
      });

      const publishReasoning = Effect.fnUntraced(function* (
        turn: Rows,
        key: string,
        text: string,
        streaming: boolean,
        closedAs: "completed" | "interrupted" = "completed",
      ) {
        const time = yield* DateTime.now;
        const item = itemFor(turn, key, "reasoning", time);
        item.text = text;
        if (!streaming) item.stored = true;
        const base = baseItem(turn, item, time);
        const status: OrchestrationV2TurnItemStatus = streaming ? "running" : closedAs;
        yield* publishNode(turn, base, "reasoning", status, streaming ? null : time);
        yield* emit({
          type: "turn_item.updated",
          driver: PADDOCK_PROVIDER,
          turnItem: {
            ...base,
            type: "reasoning",
            status,
            title: null,
            completedAt: streaming ? null : time,
            text,
            streaming,
          },
        });
      });

      const publishTool = Effect.fnUntraced(function* (
        turn: Rows,
        item: ItemState,
        status: OrchestrationV2TurnItemStatus,
        exitFailed?: boolean,
      ) {
        if (item.subagent) return;
        const time = yield* DateTime.now;
        const base = baseItem(turn, item, time);
        const completedAt = isTerminal(status) ? time : null;
        const presentation = toolPresentation(
          item.toolName ?? "other",
          item.rawName ?? "",
          item.input,
        );
        const common = { ...base, status, title: item.rawName ?? null, completedAt };
        let turnItem: OrchestrationV2TurnItem;
        switch (presentation.type) {
          case "command_execution":
            turnItem = {
              ...common,
              type: "command_execution",
              input: presentation.input,
              ...(item.output === undefined ? {} : { output: item.output }),
              ...(exitFailed ? { outputIndicatesFailure: true } : {}),
            };
            break;
          case "file_change":
            turnItem = {
              ...common,
              type: "file_change",
              fileName: presentation.fileName,
              ...(presentation.oldStr === undefined ? {} : { oldStr: presentation.oldStr }),
              ...(presentation.newStr === undefined ? {} : { newStr: presentation.newStr }),
              ...(presentation.diffStr === undefined ? {} : { diffStr: presentation.diffStr }),
            };
            break;
          case "file_search":
            turnItem = {
              ...common,
              type: "file_search",
              ...(presentation.pattern === undefined ? {} : { pattern: presentation.pattern }),
            };
            break;
          case "web_search":
            turnItem = {
              ...common,
              type: "web_search",
              ...(presentation.patterns === undefined ? {} : { patterns: presentation.patterns }),
            };
            break;
          default:
            turnItem = {
              ...common,
              type: "dynamic_tool",
              toolName: presentation.toolName || null,
              input: presentation.input ?? null,
              ...(item.output === undefined ? {} : { output: item.output }),
            };
        }
        yield* publishNode(turn, base, "tool_call", status, completedAt);
        yield* emit({ type: "turn_item.updated", driver: PADDOCK_PROVIDER, turnItem });
      });

      const publishNotice = Effect.fnUntraced(function* (
        turn: Rows,
        key: string,
        message: string,
        level: "info" | "warning" | "error",
      ) {
        const time = yield* DateTime.now;
        const item = itemFor(turn, key, "system", time);
        const base = baseItem(turn, item, time);
        yield* publishNode(turn, base, "system", "completed", time);
        yield* emit({
          type: "turn_item.updated",
          driver: PADDOCK_PROVIDER,
          turnItem: {
            ...base,
            type: "system_notice",
            status: "completed",
            title: null,
            completedAt: time,
            message: message || "Notice",
            level,
          },
        });
      });

      const resolvePending = Effect.fnUntraced(function* (
        entry: PendingQuestionEntry,
        status: "resolved" | "cancelled" | "expired",
      ) {
        const time = yield* DateTime.now;
        entry.request = {
          ...entry.request,
          ...(status === "resolved" && entry.answers ? { answers: entry.answers } : {}),
          status,
          resolvedAt: time,
        };
        entry.node = {
          ...entry.node,
          status: status === "resolved" ? "completed" : "cancelled",
          completedAt: time,
        };
        entry.item = {
          ...entry.item,
          status: status === "resolved" ? "completed" : "cancelled",
          completedAt: time,
          updatedAt: time,
        };
        pending.delete(entry.request.id);
        pendingByEvent.delete(entry.eventId);
        yield* emit({
          type: "runtime_request.updated",
          driver: PADDOCK_PROVIDER,
          threadId: entry.node.threadId,
          runtimeRequest: entry.request,
        });
        yield* emit({ type: "node.updated", driver: PADDOCK_PROVIDER, node: entry.node });
        yield* emit({ type: "turn_item.updated", driver: PADDOCK_PROVIDER, turnItem: entry.item });
      });

      const headPatch = (turnId: string): Partial<OrchestrationV2ProviderThread> => {
        const start = turnStarts.get(turnId) ?? known.get(turnId)?.seq;
        if (start !== undefined && start < headStart) return {};
        if (start !== undefined) headStart = start;
        return { nativeConversationHeadRef: nativeRef(turnId) };
      };

      const closeRows = Effect.fnUntraced(function* (
        rows: Rows,
        closedAs: "completed" | "interrupted",
      ) {
        for (const item of rows.items.values()) {
          if (item.closed || item.subagent) continue;
          if (item.kind === "assistant" && !item.stored)
            yield* publishAssistant(rows, item.key, item.text, false, closedAs);
          else if (item.kind === "reasoning" && !item.stored)
            yield* publishReasoning(rows, item.key, item.text, false, closedAs);
          else if (item.kind === "tool" && item.output === undefined)
            yield* publishTool(rows, item, closedAs);
          item.closed = true;
        }
      });

      const finish = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        status: "completed" | "interrupted" | "cancelled" | "failed",
        detail?: { readonly message?: string | null; readonly rateLimited?: boolean },
        usage?: { readonly input: number; readonly output: number; readonly cacheRead: number },
      ) {
        if (turn.finished) return;
        turn.finished = true;
        const completedAt = yield* DateTime.now;
        yield* closeRows(turn, status === "completed" ? "completed" : "interrupted");
        const retained: Array<RuntimeRequestId> = [];
        for (const entry of Array.from(pending.values())) {
          if (entry.request.providerTurnId !== turn.providerTurn.id) continue;
          if (entry.outlivesTurn) retained.push(entry.request.id);
          else yield* resolvePending(entry, "cancelled");
        }
        const retains = retained.length === 0 ? {} : { retainedRuntimeRequestIds: retained };
        for (const [id, steer] of steers) if (steer.runId === turn.input.runId) steers.delete(id);
        turn.providerTurn = {
          ...turn.providerTurn,
          status,
          completedAt,
          ...(usage
            ? {
                tokenUsage: {
                  usedTokens: usage.input + usage.output + usage.cacheRead,
                  inputTokens: usage.input,
                  cachedInputTokens: usage.cacheRead,
                  outputTokens: usage.output,
                  updatedAt: DateTime.formatIso(completedAt),
                },
              }
            : {}),
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: PADDOCK_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
          ...retains,
        });
        yield* updateThread({
          status: "idle",
          ...(status !== "cancelled" && turn.paddockTurnId ? headPatch(turn.paddockTurnId) : {}),
        });
        yield* updateSession(pending.size > 0 ? "waiting" : "ready");
        if (active === turn) active = undefined;
        lastTurn = turn;
        for (const [id, message] of turn.errors) yield* publishNotice(turn, id, message, "error");
        if (status === "failed") {
          const failure = makeProviderFailure({
            class: detail?.rateLimited ? "usage_limit" : "provider_error",
            message: detail?.message ?? "The Paddock turn failed.",
          });
          const item = itemFor(
            turn,
            `failure:${turn.paddockTurnId ?? turn.sentMessageId}`,
            "error",
            completedAt,
          );
          const base = baseItem(turn, item, completedAt);
          yield* emit({
            type: "turn_item.updated",
            driver: PADDOCK_PROVIDER,
            turnItem: {
              ...base,
              type: "error",
              status: "failed",
              title: detail?.rateLimited ? "Usage limit reached" : null,
              completedAt,
              failure,
            },
          });
          yield* emit({
            type: "turn.terminal",
            driver: PADDOCK_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status: "failed",
            failure,
            failureItemOrdinal: item.ordinal,
            threadDisposition: "reusable",
            ...retains,
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: PADDOCK_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
            ...retains,
          });
        }
        if (thread && lostWork.length > 0)
          yield* emit({
            type: "background_work.lost",
            driver: PADDOCK_PROVIDER,
            threadId: thread.appThreadId ?? input.threadId,
            providerThreadId: thread.id,
            tasks: lostWork.splice(0),
          });
        yield* Deferred.succeed(turn.done, undefined);
        yield* offerNext();
      });

      const rowKey = (turn: Rows, id: string, kind: ItemKind) => {
        const alias = turn.aliases.get(id);
        if (alias !== undefined) return alias;
        const cut = turn.cutOff.get(kind);
        if (cut === undefined || turn.items.has(id)) return id;
        turn.cutOff.delete(kind);
        turn.aliases.set(id, cut);
        return cut;
      };

      const turnFor = (event: PaddockEvent): ActiveTurn | undefined => {
        const turn = active;
        if (!turn || turn.finished || !turn.paddockTurnId) return undefined;
        if (event.threadId !== MAIN_THREAD || event.turnId !== turn.paddockTurnId) return undefined;
        return turn;
      };

      const rowsFor = (event: PaddockEvent): Rows | undefined =>
        event.threadId === MAIN_THREAD
          ? turnFor(event)
          : event.threadId
            ? children.get(event.threadId)?.rows
            : undefined;

      const handleMessage = Effect.fnUntraced(function* (event: PaddockEvent) {
        const turn = rowsFor(event);
        if (!turn) return;
        const data = event.data as {
          message?: { id: string; kind: string; content: unknown; replyTo: string | null };
        };
        const message = data.message;
        if (!message) return;
        const content = (message.content ?? {}) as Record<string, unknown>;
        switch (message.kind) {
          case "assistant.text": {
            const key = rowKey(turn, message.id, "assistant");
            yield* publishAssistant(turn, key, String(content.text ?? ""), false);
            return;
          }
          case "assistant.result": {
            // Claude Code may stream its final answer as the result itself (the partial's id is the
            // result's), or repeat the last text; show it only when it says something new.
            const text = String(content.text ?? "");
            const streamed = turn.items.has(message.id) || turn.aliases.has(message.id);
            if (!text.trim() || (!streamed && text.trim() === turn.lastAssistantText?.trim()))
              return;
            const key = rowKey(turn, message.id, "assistant");
            yield* publishAssistant(turn, key, text, false, "completed", true);
            return;
          }
          case "assistant.reason": {
            const key = rowKey(turn, message.id, "reasoning");
            yield* publishReasoning(turn, key, String(content.text ?? ""), false);
            return;
          }
          case "assistant.tool_call": {
            const time = yield* DateTime.now;
            const item = itemFor(turn, message.id, "tool", time);
            if (item.subagent) return;
            item.toolName = String(content.tool ?? "other");
            item.rawName = String(content.rawName ?? content.tool ?? "tool");
            item.input = content.input;
            yield* publishTool(turn, item, "running");
            return;
          }
          case "assistant.tool_result": {
            const callId = message.replyTo;
            if (!callId) return;
            const time = yield* DateTime.now;
            const item = itemFor(turn, callId, "tool", time);
            if (item.toolName === undefined) {
              item.toolName = String(content.tool ?? "other");
              item.rawName = String(content.tool ?? "tool");
            }
            item.output = outputText(content.output);
            const failed = content.isError === true;
            turn.progress.delete(callId);
            yield* publishTool(turn, item, failed ? "failed" : "completed", failed);
            return;
          }
          case "assistant.plan": {
            const main = turnFor(event);
            if (!main) return;
            const items = Array.isArray(content.items)
              ? (content.items as Array<{ text: string; status: string }>)
              : [];
            const steps = toPlanSteps(message.id, items);
            const time = yield* DateTime.now;
            const item = itemFor(main, "plan", "system", time);
            const base = baseItem(main, item, time);
            const planId =
              main.planId ??
              (yield* idAllocator.allocate
                .plan({
                  threadId: main.input.threadId,
                  runId: main.input.runId,
                  driver: PADDOCK_PROVIDER,
                })
                .pipe(
                  Effect.mapError((cause) => protocolError("Cannot allocate a plan id", cause)),
                ));
            main.planId = planId;
            yield* emit({
              type: "plan.updated",
              driver: PADDOCK_PROVIDER,
              plan: {
                id: planId,
                threadId: main.input.threadId,
                runId: main.input.runId,
                nodeId: base.nodeId,
                kind: "todo_list",
                status:
                  steps.length > 0 && steps.every((step) => step.status === "completed")
                    ? "completed"
                    : "active",
                steps,
              },
            });
            yield* publishNode(main, base, "todo_list", "completed", time);
            return;
          }
          case "system": {
            yield* publishNotice(
              turn,
              message.id,
              String(content.text ?? content.reason ?? ""),
              content.reason === "conversation_lost" ? "warning" : "info",
            );
            return;
          }
          default:
            return;
        }
      });

      const handleLive = Effect.fnUntraced(function* (event: PaddockEvent) {
        const turn = rowsFor(event);
        if (!turn) return;
        if (event.type === "message.partial") {
          const data = event.data as { messageId: string; kind: string; text: string };
          const kind =
            data.kind === "assistant.text"
              ? "assistant"
              : data.kind === "assistant.reason"
                ? "reasoning"
                : undefined;
          if (!kind) return;
          const key = rowKey(turn, data.messageId, kind);
          if (turn.items.get(key)?.stored) return;
          if (kind === "assistant") yield* publishAssistant(turn, key, data.text, true);
          else yield* publishReasoning(turn, key, data.text, true);
          return;
        }
        if (event.type === "message.progress") {
          const data = event.data as { callId: string; text: string };
          const item = turn.items.get(data.callId);
          if (!item || item.subagent) return;
          const chunk = snapshotDelta(turn.progress.get(data.callId), data.text);
          turn.progress.set(data.callId, data.text);
          if (!chunk) return;
          const time = yield* DateTime.now;
          yield* emit({
            type: "command_output.delta",
            driver: PADDOCK_PROVIDER,
            threadId: turn.threadId,
            itemId: baseItem(turn, item, time).id as TurnItemId,
            chunk,
          });
        }
      });

      const publishChild = Effect.fnUntraced(function* (child: ChildThread) {
        const time = yield* DateTime.now;
        const working = child.subagent.status === "running" || child.subagent.status === "pending";
        child.subagent = {
          ...child.subagent,
          ...(child.kind === "workflow" && child.subagent.workflow
            ? { workflow: { ...child.subagent.workflow, agents: [...child.agents] } }
            : {}),
          completedAt: working ? null : (child.subagent.completedAt ?? time),
          updatedAt: time,
        };
        const subagent = child.subagent;
        const base = {
          ...baseItem(child.host, child.hostItem, time),
          nativeItemRef: nativeRef(child.id),
        };
        yield* publishNode(child.host, base, "subagent", subagent.status, subagent.completedAt);
        yield* emit({ type: "subagent.updated", driver: PADDOCK_PROVIDER, subagent });
        yield* emit({
          type: "node.updated",
          driver: PADDOCK_PROVIDER,
          node: {
            id: child.rows.rootNodeId,
            threadId: child.rows.threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: child.rows.rootNodeId,
            kind: "root_turn",
            status: subagent.status,
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: subagent.nativeTaskRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: subagent.startedAt,
            completedAt: subagent.completedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: PADDOCK_PROVIDER,
          turnItem: {
            ...base,
            type: "subagent",
            status: subagent.status,
            title: subagent.title,
            completedAt: subagent.completedAt,
            subagentId: subagent.id,
            origin: "provider_native",
            driver: PADDOCK_PROVIDER,
            providerInstanceId: options.instanceId,
            childThreadId: subagent.childThreadId,
            prompt: subagent.prompt,
            result: subagent.result,
          },
        });
      });

      const syncAgent = (child: ChildThread): ChildThread | undefined => {
        const coordinator = child.parent;
        if (child.kind !== "workflow_agent" || coordinator?.kind !== "workflow") return undefined;
        const agent = coordinator.agents[child.agentIndex];
        if (!agent) return undefined;
        const { status, completedAt, model, totalTokens: tokens } = child.subagent;
        const open = status === "running" || status === "pending";
        const failed = status !== "completed" && !open;
        const phaseTitle = coordinator.subagent.workflow?.phases.find(
          (phase) => phase.index === child.phase,
        )?.title;
        const result = (failed ? child.error : null) ?? child.result ?? child.subagent.result;
        coordinator.agents[child.agentIndex] = {
          ...agent,
          state: status === "completed" ? "completed" : open ? "running" : "failed",
          ...(completedAt ? { completedAt: DateTime.toEpochMillis(completedAt) } : {}),
          ...(model ? { model } : {}),
          ...(tokens === undefined ? {} : { totalTokens: tokens }),
          ...(child.phase === null ? {} : { phaseIndex: child.phase }),
          ...(phaseTitle ? { phaseTitle } : {}),
          ...(result?.trim() ? { result } : {}),
        };
        return coordinator;
      };

      const titlePhases = (workflow: ChildThread) => {
        const phases = workflow.subagent.workflow?.phases ?? [];
        workflow.agents.forEach((agent, index) => {
          const title = phases.find((phase) => phase.index === agent.phaseIndex)?.title;
          if (title && title !== agent.phaseTitle)
            workflow.agents[index] = { ...agent, phaseTitle: title };
        });
      };

      /** Publishes a child and, for a workflow's agent, the workflow's view of it. */
      const updateChild = Effect.fnUntraced(function* (child: ChildThread) {
        if (child.kind === "workflow") titlePhases(child);
        yield* publishChild(child);
        const coordinator = syncAgent(child);
        if (coordinator) yield* publishChild(coordinator);
      });

      const takeChildFacts = (child: ChildThread, live: PaddockThread): boolean => {
        const tokens = live.totalTokens ?? totalTokens(live.usage) ?? child.subagent.totalTokens;
        const model = live.model ?? child.subagent.model;
        const workflow = child.subagent.workflow;
        const phases =
          workflow && live.phases
            ? live.phases.flatMap((phase) => {
                const title = phase.title.trim();
                return phase.index >= 0 && title ? [{ index: phase.index, title }] : [];
              })
            : workflow?.phases;
        const phase = live.phase !== null && live.phase >= 0 ? live.phase : child.phase;
        const result = live.result?.trim() ? live.result : child.result;
        const error = live.error?.trim() ? live.error : child.error;
        if (
          tokens === child.subagent.totalTokens &&
          model === child.subagent.model &&
          phase === child.phase &&
          result === child.result &&
          error === child.error &&
          JSON.stringify(phases) === JSON.stringify(workflow?.phases)
        )
          return false;
        child.phase = phase;
        child.result = result;
        child.error = error;
        child.subagent = {
          ...child.subagent,
          model,
          ...(tokens === undefined ? {} : { totalTokens: tokens }),
          ...(workflow
            ? {
                workflow: {
                  ...workflow,
                  phases: phases ?? workflow.phases,
                  ...(phase === null ? {} : { phase }),
                  ...(tokens === undefined ? {} : { totalTokens: tokens }),
                },
              }
            : {}),
        };
        return true;
      };

      const readSession = (sessionId: string) =>
        call("read the Paddock session", (api) => api.sessions.get(sessionId)).pipe(
          Effect.timeout(5_000),
          Effect.orElseSucceed(() => undefined),
        );

      /**
       * Settles a top-level child's stored records where they are when no running turn's run
       * reads its updates, such as one that ends between turns.
       */
      const endOutsideRun = Effect.fnUntraced(function* (child: ChildThread) {
        const { status, result, completedAt } = child.subagent;
        if (status !== "completed" && status !== "failed" && status !== "cancelled") return;
        if (completedAt === null) return;
        if (active && !active.finished && active.input.runId === child.subagent.runId) return;
        yield* emit({
          type: "native_subagent.ended",
          driver: PADDOCK_PROVIDER,
          threadId: child.subagent.threadId,
          childThreadId: child.appThread.id,
          nativeTaskId: child.id,
          status,
          result,
          completedAt,
        });
      });

      /**
       * Reads the model and token use Paddock reports for a child after its state is out, then
       * refreshes the roster: subagent updates only reach a run, and the roster keeps it open.
       */
      const settleChild = (child: ChildThread) => {
        const sessionId = paddockSessionId;
        const facts = sessionId
          ? readSession(sessionId).pipe(
              Effect.map((paddock) =>
                paddock?.live?.threads?.find((candidate) => candidate.id === child.id),
              ),
            )
          : Effect.undefined;
        return facts.pipe(
          Effect.flatMap((live) =>
            eventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (closed) return;
                if (live && takeChildFacts(child, live)) yield* updateChild(child);
                if (child.parent) return;
                yield* endOutsideRun(child);
                yield* refreshRoster();
              }),
            ),
          ),
          Effect.ignoreCause,
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      };

      const childThreadIdOf = (id: string) =>
        idAllocator.derive.subagentThread({
          driver: PADDOCK_PROVIDER,
          providerInstanceId: options.instanceId,
          nativeThreadId: `${paddockSessionId}:${id}`,
        });

      const endDetached = (
        id: string,
        outcome: string,
        live: PaddockThread | undefined,
        time: DateTime.Utc,
      ) =>
        emit({
          type: "native_subagent.ended",
          driver: PADDOCK_PROVIDER,
          threadId: thread?.appThreadId ?? input.threadId,
          childThreadId: childThreadIdOf(id),
          nativeTaskId: id,
          status: subagentStatus(outcome),
          result: live?.result?.trim() ? live.result : null,
          completedAt: live?.endedAt ? DateTime.makeUnsafe(live.endedAt) : time,
        });

      const resumeDetached = (id: string) =>
        emit({
          type: "native_subagent.resumed",
          driver: PADDOCK_PROVIDER,
          threadId: thread?.appThreadId ?? input.threadId,
          childThreadId: childThreadIdOf(id),
          nativeTaskId: id,
        });

      const settleDetached = (id: string, outcome: string, time: DateTime.Utc) => {
        const sessionId = paddockSessionId;
        const facts = sessionId
          ? readSession(sessionId).pipe(
              Effect.map((paddock) =>
                paddock?.live?.threads?.find((candidate) => candidate.id === id),
              ),
            )
          : Effect.undefined;
        return facts.pipe(
          Effect.flatMap((live) =>
            eventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (closed || untracked.get(id)?.running) return;
                yield* endDetached(id, outcome, live, time);
                yield* refreshRoster();
              }),
            ),
          ),
          Effect.ignoreCause,
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      };

      const takeOutput = Effect.fnUntraced(function* (task: TaskRecord, output: PaddockTaskOutput) {
        if (!thread) return;
        const chunk = outputChunk(task.output, output);
        task.output = output;
        if (chunk.text)
          yield* emit({
            type: "command_output.delta",
            driver: PADDOCK_PROVIDER,
            threadId: thread.appThreadId ?? input.threadId,
            itemId: taskItemId(task.id),
            chunk: chunk.text,
          });
        if (chunk.gap && !task.outputTruncated) {
          task.outputTruncated = true;
          yield* publishTask(task);
        }
      });

      const applyLive = Effect.fnUntraced(function* (paddock: PaddockSession) {
        for (const live of paddock.live?.tasks ?? []) {
          const task = tasks.get(live.id);
          if (task?.state === "running" && live.output) yield* takeOutput(task, live.output);
        }
        const workflows = new Set<ChildThread>();
        for (const live of paddock.live?.threads ?? []) {
          const child = children.get(live.id);
          if (!child || !takeChildFacts(child, live)) continue;
          if (child.kind === "workflow") {
            workflows.add(child);
            continue;
          }
          yield* publishChild(child);
          const coordinator = syncAgent(child);
          if (coordinator) workflows.add(coordinator);
        }
        for (const workflow of workflows) {
          titlePhases(workflow);
          yield* publishChild(workflow);
        }
      });

      const liveOf = Effect.fnUntraced(function* (paddock: PaddockSession) {
        if (paddock.live)
          return { tasks: paddock.live.tasks, threads: paddock.live.threads, asleep: false };
        const agent = yield* call("read the Paddock agent", (api) => api.agents.get(agentId)).pipe(
          Effect.timeout(5_000),
          Effect.orElseSucceed(() => undefined),
        );
        return agent && agent.sandbox !== "awake"
          ? { tasks: [], threads: [], asleep: true }
          : { tasks: null, threads: null, asleep: false };
      });

      let missing = new Set<string>();

      const settleGone = Effect.fnUntraced(function* (
        known: ReadonlySet<string>,
        liveTasks: ReadonlyArray<PaddockTask> | null,
        liveThreads: ReadonlyArray<PaddockThread> | null,
        asleep: boolean,
      ) {
        const now = yield* DateTime.now;
        const absent = new Set<string>();
        const graced = (id: string, listed: boolean) => {
          if (listed || asleep || missing.has(id)) return false;
          absent.add(id);
          return true;
        };
        let changed = false;
        for (const task of liveTasks ? tasks.values() : []) {
          if (task.state !== "running" || !known.has(task.id)) continue;
          const live = liveTasks?.find((candidate) => candidate.id === task.id);
          if (live?.state === "running" || graced(task.id, !!live)) continue;
          task.state = live?.state ?? "stopped";
          if (live?.startedAt) task.startedAt = DateTime.makeUnsafe(live.startedAt);
          task.exitCode = live?.exitCode ?? task.exitCode;
          task.endedAt = live?.endedAt ? DateTime.makeUnsafe(live.endedAt) : now;
          if (live?.output) {
            task.output = live.output;
            task.outputTruncated = live.output.truncated;
          }
          yield* publishTask(task);
          changed = true;
        }
        const ordered = [...(liveThreads ? children.values() : [])].sort(
          (a, b) => Number(a.kind === "workflow") - Number(b.kind === "workflow"),
        );
        for (const child of ordered) {
          if (child.ended || !known.has(child.id)) continue;
          const live = liveThreads?.find((candidate) => candidate.id === child.id);
          if (live?.state === "running" || live?.state === "idle" || graced(child.id, !!live))
            continue;
          if (live) takeChildFacts(child, live);
          const { status } = child.subagent;
          const reported =
            child.kind === "subagent" &&
            child.openTurn === undefined &&
            (status === "completed" || status === "failed" || status === "cancelled");
          yield* closeChild(
            child,
            reported ? status : (live?.state ?? "stopped"),
            live?.endedAt ? DateTime.makeUnsafe(live.endedAt) : now,
          );
          if (!child.parent && !reported) yield* endOutsideRun(child);
          changed = true;
        }
        for (const [id, detached] of liveThreads ? untracked : []) {
          if (!detached.running || !known.has(id)) continue;
          const live = liveThreads?.find((candidate) => candidate.id === id);
          if (live?.state === "running" || graced(id, !!live)) continue;
          detached.running = false;
          yield* endDetached(
            id,
            live?.state === "idle" ? "completed" : (live?.state ?? "stopped"),
            live,
            now,
          );
          changed = true;
        }
        missing = absent;
        if (changed) yield* refreshRoster();
      });

      const runningWork = () =>
        new Set([
          ...[...tasks.values()].filter((task) => task.state === "running").map((task) => task.id),
          ...[...children.values()].filter((child) => !child.ended).map((child) => child.id),
          ...[...untracked].filter(([, detached]) => detached.running).map(([id]) => id),
        ]);

      const liveWork = () => runningWork().size > 0;

      let watching = false;
      const watchLive = () => {
        const sessionId = paddockSessionId;
        if (watching || closed || !sessionId || !liveWork()) return Effect.void;
        watching = true;
        const step = Effect.gen(function* () {
          yield* Effect.sleep(LIVE_POLL_MS);
          const known = runningWork();
          const paddock = yield* readSession(sessionId);
          const live = paddock ? yield* liveOf(paddock) : undefined;
          return yield* eventPermit.withPermits(1)(
            Effect.gen(function* () {
              if (paddock && live && !closed)
                yield* Effect.gen(function* () {
                  yield* applyLive(paddock);
                  yield* settleGone(known, live.tasks, live.threads, live.asleep);
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Paddock live state handling failed", Cause.pretty(cause)),
                  ),
                );
              if (closed || !liveWork()) watching = false;
              return watching;
            }),
          );
        });
        const loop = (): Effect.Effect<void> =>
          step.pipe(Effect.flatMap((more) => (more ? loop() : Effect.void)));
        return loop().pipe(Effect.forkIn(scope), Effect.asVoid);
      };

      /** The turn a top-level child started in: the one holding its spawning call, else the one whose Paddock turn spans the event. */
      const spawningTurn = (event: PaddockEvent, spawnedBy: string | undefined) => {
        const turns = [active, lastTurn].filter((turn) => turn !== undefined);
        return (
          (spawnedBy ? turns.find((turn) => turn.items.has(spawnedBy)) : undefined) ??
          turns.find((turn) => {
            if (!turn.paddockTurnId) return false;
            if (!event.seq) return true;
            const start = turnStarts.get(turn.paddockTurnId) ?? known.get(turn.paddockTurnId)?.seq;
            const end = turnEnds.get(turn.paddockTurnId);
            return (
              (start === undefined || start < event.seq) && (end === undefined || event.seq < end)
            );
          })
        );
      };

      const startChild = Effect.fnUntraced(function* (event: PaddockEvent) {
        const id = event.threadId;
        if (!id || id === MAIN_THREAD || children.has(id) || !thread || !paddockSessionId) return;
        const data = event.data as {
          kind?: string;
          parentThreadId?: string | null;
          spawnedBy?: string | null;
          agentType?: string | null;
          description?: string | null;
          prompt?: string | null;
        };
        const kind = data.kind;
        if (kind !== "subagent" && kind !== "workflow" && kind !== "workflow_agent") return;
        const parentId = data.parentThreadId ?? MAIN_THREAD;
        const parent = parentId === MAIN_THREAD ? undefined : children.get(parentId);
        if (parentId !== MAIN_THREAD && !parent) {
          nested.add(id);
          return;
        }
        const spawnedBy = parent ? undefined : (data.spawnedBy ?? undefined);
        const hostTurn = parent ? undefined : spawningTurn(event, spawnedBy);
        if (!parent && !hostTurn) {
          untracked.set(id, {
            kind,
            childThreadId: untracked.get(id)?.childThreadId,
            description: (data.description ?? data.agentType)?.trim() || undefined,
            running: true,
          });
          yield* refreshRoster();
          return yield* watchLive();
        }
        const host: Rows | undefined = parent?.rows ?? hostTurn;
        const hostApp = parent?.appThread ?? hostTurn?.input.appThread;
        if (!host || !hostApp) return;
        const time = DateTime.makeUnsafe(event.occurredAt);
        const hostItem = itemFor(host, spawnedBy ?? `thread:${id}`, "tool", time);
        hostItem.subagent = id;
        const agentType = data.agentType?.trim() || undefined;
        const description = data.description?.trim() || undefined;
        const prompt = data.prompt ?? description ?? "";
        const title = subagentThreadTitle({
          parentTitle: hostApp.title,
          title:
            kind === "workflow" && agentType ? `Workflow · ${agentType}` : (description ?? null),
          prompt,
          ordinal: [...children.values()].filter((sibling) => sibling.parent === parent).length + 1,
        });
        const childThreadId = childThreadIdOf(id);
        const prefix = `${options.instanceId}:${paddockSessionId}:thread:${id}`;
        const hostBase = baseItem(host, hostItem, time);
        const appThread = makeSubagentChildThread({
          parentThread: hostApp,
          childThreadId,
          parentNodeId: hostBase.nodeId,
          activeProviderThreadId: null,
          providerInstanceId: options.instanceId,
          modelSelection: hostApp.modelSelection,
          title,
          now: time,
          createdBy: "agent",
          creationSource: "provider",
        });
        const coordinator = parent?.kind === "workflow" ? parent : undefined;
        const agentIndex = coordinator?.agents.length ?? 0;
        const child: ChildThread = {
          id,
          kind,
          parent,
          appThread,
          rows: {
            threadId: childThreadId,
            runId: null,
            providerThreadId: null,
            providerTurnId: null,
            rootNodeId: idAllocator.derive.nodeFromProviderItem({
              driver: PADDOCK_PROVIDER,
              nativeItemId: `${prefix}:thread-root`,
            }),
            prefix,
            items: new Map(),
            progress: new Map(),
            cutOff: new Map(),
            aliases: new Map(),
            nextOrdinal: 101,
            lastAssistantText: undefined,
          },
          host,
          hostItem,
          subagent: {
            id: hostBase.nodeId,
            threadId: host.threadId,
            runId: host.runId,
            parentNodeId: host.rootNodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver: PADDOCK_PROVIDER,
            providerInstanceId: options.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: nativeRef(id),
            prompt,
            title,
            ...(agentType ? { agentType } : {}),
            model: null,
            status: "running",
            ...(kind === "workflow"
              ? { workflow: { ...(agentType ? { name: agentType } : {}), phases: [], agents: [] } }
              : {}),
            result: null,
            startedAt: time,
            completedAt: null,
            updatedAt: time,
          },
          openTurn: undefined,
          ended: false,
          agents: [],
          agentIndex,
          phase: null,
          result: null,
          error: null,
        };
        children.set(id, child);
        untracked.delete(id);
        if (coordinator) {
          coordinator.agents.push({
            index: agentIndex,
            label: description ?? `Agent ${agentIndex + 1}`,
            childThreadId,
            state: "running",
            startedAt: DateTime.toEpochMillis(time),
          });
          yield* publishChild(coordinator);
        }
        yield* emit({ type: "app_thread.created", driver: PADDOCK_PROVIDER, appThread });
        yield* publishChild(child);
        if (prompt) {
          const artifacts = makeSubagentConversationArtifacts({
            messageId: idAllocator.derive.messageFromProviderItem({
              driver: PADDOCK_PROVIDER,
              nativeItemId: `${prefix}:prompt`,
            }),
            senderThreadId: host.threadId,
            turnItemId: idAllocator.derive.turnItemFromProviderItem({
              driver: PADDOCK_PROVIDER,
              nativeItemId: `${prefix}:prompt`,
            }),
            threadId: childThreadId,
            rootNodeId: child.rows.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: nativeRef(id),
            role: "user",
            text: prompt,
            ordinal: 100,
            now: time,
          });
          yield* emit({
            type: "message.updated",
            driver: PADDOCK_PROVIDER,
            message: artifacts.message,
          });
          yield* emit({
            type: "turn_item.updated",
            driver: PADDOCK_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        }
        if (!parent) yield* refreshRoster();
        yield* watchLive();
      });

      const adoptThread = (id: string) => {
        const sessionId = paddockSessionId;
        if (!sessionId) return Effect.void;
        return readSession(sessionId).pipe(
          Effect.flatMap((paddock) =>
            eventPermit.withPermits(1)(
              Effect.gen(function* () {
                const live = paddock?.live?.threads?.find((candidate) => candidate.id === id);
                if (closed || !live || live.kind === "main") return;
                if (children.has(id) || untracked.has(id) || nested.has(id)) return;
                if (live.parentThreadId !== null && live.parentThreadId !== MAIN_THREAD) {
                  nested.add(id);
                  return;
                }
                untracked.set(id, {
                  kind: live.kind,
                  childThreadId: undefined,
                  description: (live.description ?? live.agentType)?.trim() || undefined,
                  running: true,
                });
                yield* refreshRoster();
                yield* watchLive();
              }),
            ),
          ),
          Effect.ignoreCause,
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      };

      const childTurnStarted = Effect.fnUntraced(function* (
        event: PaddockEvent,
        replayed: boolean,
      ) {
        const id = event.threadId;
        if (!id || !event.turnId || !thread) return;
        const child = children.get(id);
        if (!child) {
          const detached = untracked.get(id);
          if (replayed || detached?.running) return;
          if (!detached) {
            if (!nested.has(id)) yield* adoptThread(id);
            return;
          }
          detached.running = true;
          if (detached.kind === "subagent") yield* resumeDetached(id);
          yield* refreshRoster();
          return yield* watchLive();
        }
        if (child.ended && (child.parent || replayed)) return;
        child.ended = false;
        child.openTurn = event.turnId;
        const run = !child.parent && active && !active.finished ? active.input.runId : undefined;
        if (child.subagent.status === "running" && (!run || child.subagent.runId === run)) return;
        child.subagent = {
          ...child.subagent,
          status: "running",
          completedAt: null,
          ...(run ? { runId: run } : {}),
        };
        yield* updateChild(child);
        if (!child.parent) yield* refreshRoster();
        yield* watchLive();
      });

      const childTurnEnded = Effect.fnUntraced(function* (event: PaddockEvent, replayed: boolean) {
        const child = event.threadId ? children.get(event.threadId) : undefined;
        const detached = event.threadId ? untracked.get(event.threadId) : undefined;
        if (event.threadId && detached?.kind === "subagent") {
          if (replayed || !detached.running) return;
          detached.running = false;
          return yield* settleDetached(
            event.threadId,
            (event.data as { outcome?: string }).outcome ?? "completed",
            DateTime.makeUnsafe(event.occurredAt),
          );
        }
        if (!child || child.ended || !event.turnId || child.openTurn !== event.turnId) return;
        const outcome = (event.data as { outcome?: string }).outcome ?? "completed";
        child.openTurn = undefined;
        yield* closeRows(child.rows, outcome === "completed" ? "completed" : "interrupted");
        if (child.kind !== "subagent") return;
        child.subagent = {
          ...child.subagent,
          status: subagentStatus(outcome),
          result: child.rows.lastAssistantText ?? child.subagent.result,
          completedAt: DateTime.makeUnsafe(event.occurredAt),
        };
        yield* updateChild(child);
        yield* settleChild(child);
      });

      const endChild = Effect.fnUntraced(function* (event: PaddockEvent, replayed: boolean) {
        const child = event.threadId ? children.get(event.threadId) : undefined;
        const detached = event.threadId ? untracked.get(event.threadId) : undefined;
        if (event.threadId && detached) {
          if (replayed || !detached.running) return;
          detached.running = false;
          return yield* settleDetached(
            event.threadId,
            (event.data as { outcome?: string }).outcome ?? "completed",
            DateTime.makeUnsafe(event.occurredAt),
          );
        }
        if (!child || child.ended) return;
        yield* closeChild(
          child,
          (event.data as { outcome?: string }).outcome ?? "completed",
          DateTime.makeUnsafe(event.occurredAt),
        );
        yield* settleChild(child);
      });

      const closeChild = Effect.fnUntraced(function* (
        child: ChildThread,
        outcome: string,
        time: DateTime.Utc,
      ) {
        child.ended = true;
        child.openTurn = undefined;
        yield* closeRows(child.rows, outcome === "completed" ? "completed" : "interrupted");
        const keep = child.kind === "subagent" && child.subagent.status === "completed";
        child.subagent = {
          ...child.subagent,
          status: keep ? "completed" : subagentStatus(outcome),
          result: child.rows.lastAssistantText ?? child.subagent.result,
          completedAt: child.subagent.completedAt ?? time,
        };
        yield* updateChild(child);
        if (child.kind === "workflow") yield* endWorkflowAgents(child);
      });

      /**
       * Paddock sends no end for the agents a stopped workflow cuts short. They end with the
       * workflow; its own agent list keeps their last state, which readers settle by its status.
       */
      const endWorkflowAgents = Effect.fnUntraced(function* (workflow: ChildThread) {
        for (const agent of children.values()) {
          if (agent.parent !== workflow || agent.ended) continue;
          agent.ended = true;
          agent.openTurn = undefined;
          yield* closeRows(agent.rows, "interrupted");
          agent.subagent = { ...agent.subagent, status: workflow.subagent.status };
          yield* publishChild(agent);
        }
      });

      const publishTask = Effect.fnUntraced(function* (task: TaskRecord) {
        if (!thread) return;
        const time = yield* DateTime.now;
        const status: OrchestrationV2TurnItemStatus =
          task.state === "running"
            ? "running"
            : task.state === "completed"
              ? "completed"
              : task.state === "failed"
                ? "failed"
                : "cancelled";
        yield* emit({
          type: "turn_item.updated",
          driver: PADDOCK_PROVIDER,
          // Tasks outlive the run that started them, so they persist outside run subscriptions.
          sessionScoped: true,
          turnItem: {
            id: taskItemId(task.id),
            threadId: thread.appThreadId ?? input.threadId,
            runId: task.runId,
            nodeId: null,
            providerThreadId: thread.id,
            providerTurnId: null,
            nativeItemRef: nativeRef(task.id),
            parentItemId: null,
            ordinal: 0,
            status,
            title: task.description,
            startedAt: task.startedAt,
            completedAt: task.endedAt,
            updatedAt: time,
            type: "command_execution",
            input: task.command ?? task.description ?? task.id,
            ...(task.kind === "monitor" ? { monitor: true } : {}),
            ...(task.exitCode === null ? {} : { exitCode: task.exitCode }),
            ...(task.state === "failed" ? { outputIndicatesFailure: true } : {}),
            ...(task.state !== "running" && task.output ? { output: task.output.text } : {}),
            ...(task.outputTruncated ? { outputTruncated: true } : {}),
          },
        });
      });

      const startTask = Effect.fnUntraced(function* (event: PaddockEvent) {
        const data = event.data as {
          taskId?: string;
          kind?: string;
          command?: string | null;
          description?: string | null;
        };
        if (!data.taskId || !thread) return;
        const taskId = data.taskId;
        const task: TaskRecord = tasks.get(taskId) ?? {
          id: taskId,
          kind: data.kind ?? "other",
          command: data.command ?? null,
          description: data.description ?? null,
          threadId: event.threadId ?? MAIN_THREAD,
          runId:
            (active && !active.finished ? active.input.runId : undefined) ??
            thread.pendingBackgroundTasks?.find((entry) => entry.taskId === taskId)?.runId ??
            lastTurn?.input.runId ??
            null,
          startedAt: DateTime.makeUnsafe(event.occurredAt),
          state: "running",
          exitCode: null,
          endedAt: null,
          output: null,
          outputTruncated: false,
        };
        tasks.set(taskId, task);
        yield* publishTask(task);
        yield* refreshRoster();
        yield* watchLive();
      });

      const endTask = Effect.fnUntraced(function* (event: PaddockEvent) {
        const data = event.data as {
          taskId?: string;
          outcome?: string;
          exitCode?: number | null;
          output?: PaddockTaskOutput | null;
        };
        const task = data.taskId ? tasks.get(data.taskId) : undefined;
        if (!task) return;
        task.state =
          data.outcome === "completed" || data.outcome === "failed" || data.outcome === "stopped"
            ? data.outcome
            : "completed";
        task.exitCode = data.exitCode ?? task.exitCode;
        task.endedAt = DateTime.makeUnsafe(event.occurredAt);
        task.output = data.output ?? null;
        if (data.output) task.outputTruncated = data.output.truncated;
        yield* publishTask(task);
        yield* refreshRoster();
      });

      const handleQuestionAsked = Effect.fnUntraced(function* (event: PaddockEvent) {
        const subagent = !!event.threadId && event.threadId !== MAIN_THREAD;
        const turn = subagent ? (active && !active.finished ? active : undefined) : turnFor(event);
        if (!thread || !event.id) return;
        if (pendingByEvent.has(event.id)) return;
        const questions = (
          (event.data as { questions?: Array<PaddockQuestion> }).questions ?? []
        ).filter((question) => question && typeof question.id === "string");
        if (questions.length === 0) return;
        const providerTurnId = turn?.providerTurn.id ?? null;
        const requestId = yield* idAllocator.allocate
          .runtimeRequest({
            driver: PADDOCK_PROVIDER,
            ...(providerTurnId ? { providerTurnId } : {}),
            nativeRequestId: event.id,
          })
          .pipe(Effect.mapError((cause) => protocolError("Cannot allocate a question id", cause)));
        const time = yield* DateTime.now;
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const threadId = turn?.input.threadId ?? thread.appThreadId ?? input.threadId;
        const request: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: nativeRef(event.id),
          kind: "user_input",
          status: "pending",
          // Paddock closes a question unanswered with `dismiss: true` (respondToRuntimeRequest).
          responseCapability: {
            type: "live",
            providerSessionId: input.providerSessionId,
            supportsDismiss: true,
          },
          createdAt: time,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId,
          runId: turn?.input.runId ?? null,
          parentNodeId: turn?.input.rootNodeId ?? null,
          rootNodeId: turn?.input.rootNodeId ?? nodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: thread.id,
          providerTurnId,
          nativeItemRef: nativeRef(event.id),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: time,
          completedAt: null,
        };
        const ordinal = turn
          ? itemFor(turn, `question:${event.id}`, "system", time).ordinal
          : ((lastTurn?.providerTurn.ordinal ?? 0) + 1) * 100;
        const item: OrchestrationV2TurnItem = {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          threadId,
          runId: turn?.input.runId ?? null,
          nodeId,
          providerThreadId: thread.id,
          providerTurnId,
          nativeItemRef: nativeRef(event.id),
          parentItemId: null,
          ordinal,
          status: "waiting",
          title: null,
          startedAt: time,
          completedAt: null,
          updatedAt: time,
          type: "user_input_request",
          requestId,
          questions: questions.map(toT3Question),
        };
        const entry: PendingQuestionEntry = {
          eventId: event.id,
          questions,
          outlivesTurn: subagent && turn !== undefined,
          request,
          node,
          item,
        };
        pending.set(requestId, entry);
        pendingByEvent.set(event.id, requestId);
        yield* emit({
          type: "runtime_request.updated",
          driver: PADDOCK_PROVIDER,
          threadId,
          runtimeRequest: request,
        });
        yield* emit({ type: "node.updated", driver: PADDOCK_PROVIDER, node });
        yield* emit({ type: "turn_item.updated", driver: PADDOCK_PROVIDER, turnItem: item });
        yield* updateSession("waiting");
      });

      const offerWake = Effect.fnUntraced(function* (next: HeldTurn) {
        if (!thread?.appThreadId || !paddockSessionId || offeredWakes.has(next.turnId)) return;
        const sessionId = paddockSessionId;
        const live =
          next.triggers.length === 0
            ? undefined
            : yield* call("read the Paddock session", (api) => api.sessions.get(sessionId)).pipe(
                Effect.map((paddock) => paddock.live),
                Effect.timeout(5_000),
                Effect.orElseSucceed(() => undefined),
              );
        const offered: Wake = {
          turnId: next.turnId,
          seq: next.seq,
          messageId: idAllocator.derive.messageFromProviderItem({
            driver: PADDOCK_PROVIDER,
            nativeItemId: `${options.instanceId}:${sessionId}:wake:${next.turnId}`,
          }),
        };
        wake = offered;
        wakes.set(offered.messageId, offered);
        const release = (passed: boolean) =>
          Effect.suspend(() => {
            if (wake !== offered) return Effect.void;
            wake = undefined;
            return eventPermit
              .withPermits(1)(
                Effect.gen(function* () {
                  if (passed) yield* updateThread(headPatch(offered.turnId));
                  yield* offerNext();
                }),
              )
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Offering a Paddock turn failed", Cause.pretty(cause)),
                ),
                Effect.forkIn(scope),
                Effect.asVoid,
              );
          });
        const notification =
          next.origin === "system"
            ? systemNotification(next.notice)
            : backgroundWorkNotification(
                next.triggers.map((trigger) =>
                  triggerReport(trigger, live, {
                    childThreadId: children.get(trigger.id)?.appThread.id,
                    task: tasks.get(trigger.id),
                  }),
                ),
              );
        yield* continuationRequests.offer({
          threadId: thread.appThreadId,
          providerThreadId: thread.id,
          driver: PADDOCK_PROVIDER,
          detail: null,
          messageId: offered.messageId,
          ...(notification ? { notification } : {}),
          dispatchIfCurrent: (dispatch) =>
            wake === offered
              ? Effect.asSome(
                  dispatch.pipe(
                    Effect.tap((result) =>
                      replayedDispatch(result) ? release(false) : Effect.void,
                    ),
                  ),
                )
              : Effect.succeedNone,
          clearIfCurrent: () => release(false),
          onRunEndedWithoutStarting: () => release(true),
        });
        offeredWakes.add(next.turnId);
      });

      const settleCaughtUp = Effect.suspend(() => {
        if (!closed && (wake || held.length > 0 || (active && !active.finished)))
          return Effect.void;
        const waiters = caughtUpWaiters;
        caughtUpWaiters = [];
        return Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), {
          discard: true,
        });
      });

      const offerNext: () => Effect.Effect<void> = Effect.fnUntraced(function* () {
        for (;;) {
          if (closed || wake || (active && !active.finished)) break;
          const next = held.shift();
          if (!next) break;
          yield* offerWake(next);
        }
        yield* settleCaughtUp;
      });

      const hold = (next: HeldTurn) => {
        if (!known.has(next.turnId)) known.set(next.turnId, next);
        if (
          shown.has(next.turnId) ||
          offeredWakes.has(next.turnId) ||
          held.some((entry) => entry.turnId === next.turnId)
        )
          return;
        held.push(next);
      };

      const show = (turnId: string) => {
        shown.add(turnId);
        const index = held.findIndex((entry) => entry.turnId === turnId);
        if (index >= 0) held.splice(index, 1);
        if (wake?.turnId === turnId) wake = undefined;
      };

      const heldTurnOf = (event: PaddockEvent): HeldTurn | undefined => {
        const data = event.data as {
          origin?: string | null;
          triggers?: ReadonlyArray<PaddockTrigger> | null;
        };
        if (
          event.threadId !== MAIN_THREAD ||
          !event.turnId ||
          !event.seq ||
          (data.origin !== "harness" && data.origin !== "system")
        )
          return undefined;
        return {
          turnId: event.turnId,
          seq: event.seq,
          origin: data.origin,
          triggers: data.triggers ?? [],
          notice: data.origin === "system" ? systemNotice : undefined,
        };
      };

      const noticeOf = (event: PaddockEvent): SystemNotice | undefined => {
        if (event.threadId !== null && event.threadId !== MAIN_THREAD) return undefined;
        const message = (
          event.data as {
            message?: { kind?: string; content?: { text?: unknown; reason?: unknown } };
          }
        ).message;
        if (message?.kind !== "system") return undefined;
        return {
          text: typeof message.content?.text === "string" ? message.content.text : "",
          reason: typeof message.content?.reason === "string" ? message.content.reason : "",
        };
      };

      const replayTurn = (turn: ActiveTurn, turnId: string, seq: number): Effect.Effect<void> =>
        eventPermit
          .withPermits(1)(
            Effect.suspend(() =>
              active === turn &&
              !turn.finished &&
              turn.wakeTurnId === turnId &&
              turn.paddockTurnId !== turnId
                ? startStream(seq - 1)
                : Effect.void,
            ),
          )
          .pipe(Effect.forkIn(scope), Effect.asVoid);

      /** No more events come for the running turn: it fails with the reason. */
      const stopped = Effect.fnUntraced(function* (status: "error" | "stopped", message: string) {
        if (active && !active.finished) yield* finish(active, "failed", { message });
        yield* updateSession(status, message);
      });

      const handleEvent = Effect.fnUntraced(function* (event: PaddockEvent, replayed: boolean) {
        switch (event.type) {
          case "session.thread.started":
            return yield* startChild(event);
          case "session.thread.ended":
            return yield* endChild(event, replayed);
          case "session.task.started":
            return yield* startTask(event);
          case "session.task.ended":
            return yield* endTask(event);
          case "session.turn.started": {
            if (event.threadId !== MAIN_THREAD) return yield* childTurnStarted(event, replayed);
            if (!event.turnId) return;
            if (event.seq) turnStarts.set(event.turnId, event.seq);
            const started = heldTurnOf(event);
            systemNotice = undefined;
            const turn = active;
            const data = event.data as { origin?: string | null };
            if (
              turn &&
              !turn.finished &&
              !turn.paddockTurnId &&
              (event.turnId === turn.wakeTurnId ||
                (data.origin === "user" &&
                  turn.wakeTurnId === undefined &&
                  !shown.has(event.turnId)))
            ) {
              turn.paddockTurnId = event.turnId;
              show(event.turnId);
              return;
            }
            if (started) {
              hold(started);
              yield* offerNext();
            }
            return;
          }
          case "message.queued": {
            const notice = noticeOf(event);
            if (notice) systemNotice = notice;
            return;
          }
          case "message.accepted": {
            const messageId = (event.data as { messageId: string }).messageId;
            const turn = active;
            if (turn && !turn.finished && messageId === turn.sentMessageId) turn.accepted = true;
            else if (
              turn &&
              !turn.finished &&
              event.turnId === turn.paddockTurnId &&
              steers.get(messageId)?.runId !== turn.input.runId
            )
              turn.tookOther = true;
            if (
              turn &&
              !turn.finished &&
              messageId === turn.sentMessageId &&
              event.turnId &&
              turn.paddockTurnId !== event.turnId &&
              turn.wakeTurnId !== event.turnId
            ) {
              if (shown.has(event.turnId)) return yield* finish(turn, "completed");
              const startSeq = turnStarts.get(event.turnId) ?? known.get(event.turnId)?.seq;
              show(event.turnId);
              if (startSeq === undefined) turn.paddockTurnId = event.turnId;
              else {
                turn.paddockTurnId = undefined;
                turn.wakeTurnId = event.turnId;
                yield* replayTurn(turn, event.turnId, startSeq);
              }
            }
            const steer = steers.get(messageId);
            const replaying =
              active !== undefined &&
              !active.finished &&
              active.wakeTurnId === event.turnId &&
              active.paddockTurnId !== event.turnId;
            if (steer && thread?.appThreadId && !replaying) {
              steers.delete(messageId);
              if (turnFor(event)?.input.runId === steer.runId)
                yield* emit({
                  type: "steer.updated",
                  driver: PADDOCK_PROVIDER,
                  threadId: thread.appThreadId,
                  runId: steer.runId,
                  messageId: steer.messageId,
                  status: "completed",
                  atPromptStart: true,
                });
            }
            return;
          }
          case "message.cancelled": {
            const messageId = (event.data as { messageId: string }).messageId;
            const turn = active;
            if (turn && !turn.finished && messageId === turn.sentMessageId && !turn.accepted) {
              if (turn.paddockTurnId) turn.cancelled = true;
              else yield* finish(turn, "interrupted");
            }
            const steer = steers.get(messageId);
            if (steer && thread?.appThreadId) {
              steers.delete(messageId);
              yield* emit({
                type: "steer.updated",
                driver: PADDOCK_PROVIDER,
                threadId: thread.appThreadId,
                runId: steer.runId,
                messageId: steer.messageId,
                status: "cancelled",
              });
            }
            return;
          }
          case "message.created":
            return yield* handleMessage(event);
          case "session.turn.ended": {
            if (event.threadId !== MAIN_THREAD) return yield* childTurnEnded(event, replayed);
            if (event.turnId && event.seq) turnEnds.set(event.turnId, event.seq);
            const data = event.data as {
              outcome: string;
              reason: string | null;
              error: string | null;
              summary: {
                usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
              } | null;
            };
            const raised = data.error ? raisedErrors.get(data.error) : undefined;
            raisedErrors.clear();
            const turn = active;
            if (!turn || turn.finished || !event.turnId || turn.paddockTurnId !== event.turnId)
              return;
            const usage = data.summary?.usage
              ? {
                  input: data.summary.usage.inputTokens,
                  output: data.summary.usage.outputTokens,
                  cacheRead: data.summary.usage.cacheReadTokens,
                }
              : undefined;
            if (
              data.outcome === "completed" &&
              !turn.accepted &&
              turn.tookOther &&
              !turn.cancelled
            ) {
              turn.paddockTurnId = undefined;
              turn.tookOther = false;
              return;
            }
            if (data.outcome === "completed" && !turn.cancelled)
              return yield* finish(turn, "completed", undefined, usage);
            if (data.outcome === "failed") {
              if (data.error) turn.errors.delete(`error:${data.error}`);
              return yield* finish(
                turn,
                "failed",
                {
                  message:
                    raised?.message ||
                    (data.reason ? `The Paddock turn failed (${data.reason}).` : null),
                  rateLimited: data.reason === "rate_limited" || raised?.type === "rate_limited",
                },
                usage,
              );
            }
            return yield* finish(turn, "interrupted", undefined, usage);
          }
          case "session.question.asked":
            return yield* handleQuestionAsked(event);
          case "session.question.answered": {
            const data = event.data as { questionId: string; by: string };
            const requestId = pendingByEvent.get(data.questionId);
            const entry = requestId ? pending.get(requestId) : undefined;
            if (!entry) return;
            yield* resolvePending(
              entry,
              data.by === "timeout"
                ? "expired"
                : data.by === "dismissed"
                  ? "cancelled"
                  : "resolved",
            );
            if (active && !active.finished) yield* updateSession("running");
            else if (pending.size === 0 && session.status === "waiting")
              yield* updateSession("ready");
            return;
          }
          case "session.error.raised": {
            if (!event.id) return;
            const data = event.data as { type: string; message: string; retrying: boolean };
            raisedErrors.set(event.id, { type: data.type, message: data.message });
            const child = event.threadId ? children.get(event.threadId) : undefined;
            if (child) {
              if (shownErrors.has(event.id)) return;
              shownErrors.add(event.id);
              yield* publishNotice(
                child.rows,
                `error:${event.id}`,
                data.retrying ? `${data.message} (retrying)` : data.message,
                data.retrying ? "warning" : "error",
              );
              return;
            }
            const own = turnFor(event);
            const subagent = event.threadId !== MAIN_THREAD;
            const turn =
              own ??
              (active && !active.finished && active.paddockTurnId && (subagent || !event.turnId)
                ? active
                : undefined);
            if (shownErrors.has(event.id)) return;
            if (!turn) {
              if (subagent || event.turnId || data.retrying) return;
              shownErrors.add(event.id);
              return yield* updateSession(session.status, data.message);
            }
            shownErrors.add(event.id);
            if (own && data.retrying)
              for (const item of turn.items.values())
                if ((item.kind === "assistant" || item.kind === "reasoning") && !item.stored)
                  turn.cutOff.set(item.kind, item.key);
            const key = `error:${event.id}`;
            if (own && !data.retrying) {
              itemFor(turn, key, "system", yield* DateTime.now);
              turn.errors.set(key, data.message);
              return;
            }
            const message = data.retrying ? `${data.message} (retrying)` : data.message;
            yield* publishNotice(
              turn,
              key,
              subagent ? `Subagent: ${message}` : message,
              data.retrying ? "warning" : "error",
            );
            return;
          }
          case "session.context.compacted": {
            const turn = turnFor(event);
            if (!turn || !event.id) return;
            const data = event.data as { tokensBefore: number | null; tokensAfter: number | null };
            const time = yield* DateTime.now;
            const item = itemFor(turn, `compaction:${event.id}`, "compaction", time);
            const base = baseItem(turn, item, time);
            yield* emit({
              type: "turn_item.updated",
              driver: PADDOCK_PROVIDER,
              turnItem: {
                ...base,
                type: "compaction",
                status: "completed",
                title: null,
                completedAt: time,
                driver: PADDOCK_PROVIDER,
                ...(data.tokensBefore === null ? {} : { beforeTokenCount: data.tokensBefore }),
                ...(data.tokensAfter === null ? {} : { afterTokenCount: data.tokensAfter }),
              },
            });
            return;
          }
          case "agent.sandbox.lost": {
            const message =
              (event.data as { message?: string }).message ?? "The Paddock sandbox was lost.";
            if (active && !active.finished && !active.paddockTurnId)
              yield* finish(active, "failed", { message });
            yield* updateSession("error", message);
            return;
          }
          case "session.lifecycle.deleted": {
            if (event.sessionId === paddockSessionId)
              yield* stopped("stopped", "The Paddock session was deleted.");
            return;
          }
          default:
            return;
        }
      });

      const handleFrame = (frame: StreamFrame) =>
        eventPermit.withPermits(1)(
          Effect.gen(function* () {
            if (closed) return;
            switch (frame.type) {
              case "event": {
                const replayed = !!frame.event.seq && frame.event.seq <= lastSeq;
                if (frame.event.seq) lastSeq = Math.max(lastSeq, frame.event.seq);
                return yield* handleEvent(frame.event, replayed);
              }
              case "live":
                return yield* handleLive(frame.event);
              case "end":
                streamOpen = false;
                return yield* stopped("stopped", `The Paddock stream ended: ${frame.reason}`);
              default:
                return;
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Paddock event handling failed", Cause.pretty(cause)),
            ),
          ),
        );

      /** (Re)starts the session stream after `after`; replayed events are idempotent upserts. */
      const startStream = Effect.fnUntraced(function* (after: number) {
        if (!paddockSessionId) return;
        if (streamFiber) yield* Fiber.interrupt(streamFiber);
        const sessionId = paddockSessionId;
        streamOpen = true;
        const stream = Stream.suspend(() => {
          const es = client().agents.stream(agentId, { session: sessionId, after });
          return Stream.fromAsyncIterable(es, (cause) => cause).pipe(
            Stream.ensuring(Effect.sync(() => es.close())),
          );
        });
        streamFiber = yield* stream.pipe(
          Stream.runForEach(handleFrame),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : eventPermit.withPermits(1)(
                  Effect.suspend(() => {
                    streamOpen = false;
                    return stopped(
                      "error",
                      `The Paddock event stream failed: ${errorMessage(cause)}`,
                    );
                  }),
                ),
          ),
          Effect.forkIn(scope),
        );
      });

      const headSeq = Effect.fnUntraced(function* (sessionId: string) {
        const page = yield* call("read the session log", (api) =>
          api.agents.events(agentId, { session: sessionId, before: "head", limit: 1 }),
        );
        return page.data[0]?.seq ?? 0;
      });

      const turnsAfter = Effect.fnUntraced(function* (sessionId: string, headTurnId: string) {
        const newestFirst: Array<PaddockEvent> = [];
        let before: number | "head" = "head";
        for (let page = 0; page < 10; page++) {
          const result = yield* call("read the session log", (api) =>
            api.agents.events(agentId, {
              session: sessionId,
              before,
              types: ["session.turn.started", "message.queued"],
              limit: 200,
            }),
          );
          for (const event of result.data.toReversed()) {
            if (event.type === "session.turn.started" && event.turnId === headTurnId)
              return { headStart: event.seq ?? 0, missed: newestFirst.toReversed() };
            newestFirst.push(event);
          }
          if (result.nextCursor === null) return undefined;
          before = Number(result.nextCursor);
        }
        return undefined;
      });

      const latestTurnStart = (sessionId: string) =>
        call("read the session log", (api) =>
          api.agents.events(agentId, {
            session: sessionId,
            before: "head",
            types: ["session.turn.started"],
            limit: 1,
          }),
        ).pipe(Effect.map((page) => page.data[0]));

      /** Where to resume a session's stream: its running turn's start, else its head. */
      const resumePoint = Effect.fnUntraced(function* (paddock: PaddockSession) {
        const started = paddock.running ? (yield* latestTurnStart(paddock.id))?.seq : undefined;
        if (started) return started - 1;
        return yield* headSeq(paddock.id);
      });

      const runningTurn = Effect.fnUntraced(function* (sessionId: string) {
        const paddock = yield* call("read the Paddock session", (api) =>
          api.sessions.get(sessionId),
        );
        if (!paddock.running) return undefined;
        const started = yield* latestTurnStart(sessionId);
        return started?.threadId === MAIN_THREAD && started.turnId && started.seq
          ? { turnId: started.turnId, seq: started.seq }
          : undefined;
      });

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          wake = undefined;
          held.length = 0;
          if (streamFiber) yield* Fiber.interrupt(streamFiber);
          if (active) yield* finish(active, "cancelled");
          yield* settleCaughtUp;
          yield* Queue.shutdown(events);
        }).pipe(eventPermit.withPermits(1)),
      );

      const loggedWork = Effect.fnUntraced(function* (
        sessionId: string,
        entries: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
      ) {
        const wanted = new Set(entries.map((entry) => entry.taskId));
        const latest = new Map<string, PaddockEvent>();
        const starts = new Map<string, PaddockEvent>();
        let before: number | "head" = "head";
        for (let page = 0; page < 10; page++) {
          const result = yield* call("read the session log", (api) =>
            api.agents.events(agentId, {
              session: sessionId,
              before,
              types: [
                "session.task.started",
                "session.task.ended",
                "session.turn.started",
                "session.turn.ended",
                "session.thread.ended",
              ],
              limit: 1000,
            }),
          );
          for (const event of result.data.toReversed()) {
            const id = event.type.startsWith("session.task.")
              ? (event.data as { taskId?: string }).taskId
              : event.threadId;
            if (!id || !wanted.has(id)) continue;
            if (!latest.has(id)) latest.set(id, event);
            if (event.type === "session.task.started" && !starts.has(id)) starts.set(id, event);
          }
          const complete = entries.every((entry) =>
            entry.kind === "subagent" ? latest.has(entry.taskId) : starts.has(entry.taskId),
          );
          if (complete || result.nextCursor === null) break;
          before = Number(result.nextCursor);
        }
        return { latest, starts };
      });

      const loggedOutcome = (event: PaddockEvent | undefined) =>
        event?.type === "session.task.ended" ||
        event?.type === "session.turn.ended" ||
        event?.type === "session.thread.ended"
          ? ((event.data as { outcome?: string }).outcome ?? "completed")
          : undefined;

      /** Rebuilds the roster from Paddock's live view: work that ended while detached leaves it. */
      const adoptLive = Effect.fnUntraced(function* (
        paddock: PaddockSession,
        listed: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
      ) {
        const now = yield* DateTime.now;
        const { tasks: liveTasks, threads: liveThreads } = yield* liveOf(paddock);
        const factsOf = (entry: OrchestrationV2PendingBackgroundTask) =>
          entry.kind === "subagent"
            ? liveThreads?.find((live) => live.id === entry.taskId)
            : liveTasks?.find((live) => live.id === entry.taskId);
        const listsOf = (entry: OrchestrationV2PendingBackgroundTask) =>
          entry.kind === "subagent" ? liveThreads : liveTasks;
        const topLevel = listed.filter((entry) => entry.parentTaskId === undefined);
        const gone = topLevel.filter(
          (entry) => listsOf(entry) !== null && factsOf(entry)?.state !== "running",
        );
        const unknown = topLevel.filter((entry) => listsOf(entry) === null);
        const log =
          gone.length === 0 && unknown.length === 0
            ? undefined
            : yield* loggedWork(paddock.id, [...gone, ...unknown]).pipe(
                Effect.orElseSucceed(() => undefined),
              );
        const endLogged = (entry: OrchestrationV2PendingBackgroundTask) =>
          log?.latest.get(entry.taskId)?.type ===
          (entry.kind === "subagent" ? "session.thread.ended" : "session.task.ended");
        const ended = [...gone, ...unknown.filter(endLogged)];
        const kept = unknown.filter((entry) => !endLogged(entry));
        const loggedTask = (
          entry: OrchestrationV2PendingBackgroundTask,
          ending: Pick<TaskRecord, "state" | "exitCode" | "endedAt" | "output" | "outputTruncated">,
        ): TaskRecord => {
          const start = log?.starts.get(entry.taskId);
          const started = start?.data as
            | { kind?: string; command?: string | null; description?: string | null }
            | undefined;
          return {
            id: entry.taskId,
            kind:
              started?.kind ??
              (entry.kind === "command" ? "shell" : entry.kind === "monitor" ? "monitor" : "other"),
            command: started?.command ?? entry.command ?? null,
            description: started?.description ?? entry.description ?? null,
            threadId: start?.threadId ?? MAIN_THREAD,
            runId: entry.runId ?? null,
            startedAt: start ? DateTime.makeUnsafe(start.occurredAt) : now,
            ...ending,
          };
        };
        const killed = (entry: OrchestrationV2PendingBackgroundTask) => {
          const state = factsOf(entry)?.state;
          return (
            log !== undefined &&
            ended.includes(entry) &&
            loggedOutcome(log.latest.get(entry.taskId)) === undefined &&
            state !== "completed" &&
            state !== "idle"
          );
        };
        for (const live of liveTasks ?? []) {
          const entry = listed.find((candidate) => candidate.taskId === live.id);
          if (tasks.has(live.id) || (live.state !== "running" && !entry)) continue;
          if (entry && killed(entry)) lostWork.push(entry);
          const task: TaskRecord = {
            id: live.id,
            kind: live.kind,
            command: live.command,
            description: live.description,
            threadId: live.threadId,
            runId: entry?.runId ?? null,
            startedAt: live.startedAt ? DateTime.makeUnsafe(live.startedAt) : now,
            state: live.state,
            exitCode: live.exitCode,
            endedAt: live.endedAt ? DateTime.makeUnsafe(live.endedAt) : null,
            output: live.output ?? null,
            outputTruncated:
              live.state === "running"
                ? (live.output?.totalBytes ?? 0) > 0
                : !!live.output?.truncated,
          };
          tasks.set(live.id, task);
          yield* publishTask(task);
        }
        for (const live of liveThreads ?? []) {
          if (live.kind === "main" || children.has(live.id)) continue;
          if (live.parentThreadId !== null && live.parentThreadId !== MAIN_THREAD) {
            nested.add(live.id);
            continue;
          }
          const entry = listed.find((candidate) => candidate.taskId === live.id);
          untracked.set(live.id, {
            kind: live.kind,
            childThreadId: entry?.kind === "subagent" ? entry.childThreadId : undefined,
            description: (live.description ?? live.agentType)?.trim() || undefined,
            running: live.state === "running",
          });
          if (live.state === "running" || entry?.kind !== "subagent") continue;
          if (killed(entry)) lostWork.push(entry);
          yield* endDetached(live.id, live.state === "idle" ? "completed" : live.state, live, now);
        }
        for (const entry of ended) {
          if (factsOf(entry) || !log) continue;
          const end = log.latest.get(entry.taskId);
          const outcome = loggedOutcome(end);
          if (outcome === undefined) lostWork.push(entry);
          const endedAt = end && outcome !== undefined ? DateTime.makeUnsafe(end.occurredAt) : now;
          if (entry.kind === "subagent") {
            yield* endDetached(entry.taskId, outcome ?? "stopped", undefined, endedAt);
            continue;
          }
          if (tasks.has(entry.taskId)) continue;
          const result =
            outcome === undefined
              ? undefined
              : (end?.data as { exitCode?: number | null; output?: PaddockTaskOutput | null });
          const task = loggedTask(entry, {
            state:
              outcome === "completed" || outcome === "failed" || outcome === "stopped"
                ? outcome
                : outcome === undefined
                  ? "stopped"
                  : "completed",
            exitCode: result?.exitCode ?? null,
            endedAt,
            output: result?.output ?? null,
            outputTruncated: !!result?.output?.truncated,
          });
          tasks.set(task.id, task);
          yield* publishTask(task);
        }
        // Without Paddock's lists there is no evidence either way: the work stays running until a
        // live poll that answers settles it. The entry may be a workflow, whose turn ending does
        // not end it, so its kind stays unknown.
        for (const entry of kept) {
          if (entry.kind === "subagent") {
            if (!children.has(entry.taskId) && !untracked.has(entry.taskId))
              untracked.set(entry.taskId, {
                kind: "unknown",
                childThreadId: entry.childThreadId,
                description: entry.description,
                running: true,
              });
            continue;
          }
          if (tasks.has(entry.taskId)) continue;
          tasks.set(
            entry.taskId,
            loggedTask(entry, {
              state: "running",
              exitCode: null,
              endedAt: null,
              output: null,
              outputTruncated: false,
            }),
          );
        }
        if (
          listed.length > 0 ||
          tasks.size > 0 ||
          [...untracked.values()].some((detached) => detached.running)
        )
          yield* updateThread({}, true);
        yield* watchLive();
      });

      const register = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        if (closed) return yield* protocolError("The Paddock session is closed");
        const existing = args.existingProviderThread;
        if (
          existing &&
          (existing.driver !== PADDOCK_PROVIDER ||
            existing.providerInstanceId !== options.instanceId)
        )
          return yield* protocolError("The thread belongs to another provider instance");
        const requestedId = args.forceNewNativeThread
          ? undefined
          : (existing?.nativeThreadRef?.nativeId ?? input.initialNativeThreadId ?? undefined);
        if (
          thread &&
          (!requestedId || requestedId === paddockSessionId) &&
          thread.appThreadId === args.threadId
        )
          return thread;
        if (thread)
          return yield* protocolError("This Paddock session already serves another thread");
        const model = yield* resolveModel(args.modelSelection);
        let paddock: PaddockSession;
        if (requestedId) {
          paddock = yield* call("read the Paddock session", (api) => api.sessions.get(requestedId));
          if (paddock.deleted) return yield* protocolError("The Paddock session was deleted");
          if (paddock.agentId !== agentId)
            return yield* protocolError(
              `The Paddock session ${paddock.id} belongs to agent ${paddock.agentId}, not ${agentId}`,
            );
        } else {
          // The key makes creation idempotent: a retry adopts the session the first made.
          paddock = yield* Effect.tryPromise({
            try: () =>
              client().sessions.create(agentId, {
                key: `${args.threadId}:${harness}`,
                harness,
                cwd: sandboxCwd,
                config: {
                  model,
                  permissionMode: toPermissionMode(args.runtimePolicy.runtimeMode, harness),
                } as never,
                metadata: { app: "paddock-code", threadId: args.threadId },
              }),
            catch: toPaddockApiError("create a session"),
          }).pipe(
            Effect.catch((error) => {
              const sessionId = (error.cause as { details?: { sessionId?: unknown } } | undefined)
                ?.details?.sessionId;
              return error.code === "session_key_exists" && typeof sessionId === "string"
                ? call("read the Paddock session", (api) => api.sessions.get(sessionId))
                : Effect.fail(
                    protocolError(`create a Paddock session: ${errorMessage(error.cause)}`, error),
                  );
            }),
            Effect.timeoutOrElse({
              duration: CALL_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  protocolError(
                    `create a Paddock session: no answer within ${Duration.format(CALL_TIMEOUT)}`,
                  ),
                ),
            }),
          );
        }
        if (paddock.harness !== harness)
          return yield* protocolError(
            `The Paddock session ${paddock.id} runs ${paddock.harness}, not ${harness}. Pick a ${paddock.harness} model for this thread or start a new thread.`,
          );
        paddockSessionId = paddock.id;
        return yield* Effect.gen(function* () {
          const createdAt = yield* DateTime.now;
          thread = existing
            ? {
                ...existing,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: nativeRef(paddock.id),
                status: "idle",
                updatedAt: createdAt,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver: PADDOCK_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: paddock.id,
                }),
                driver: PADDOCK_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: nativeRef(paddock.id),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              };
          session = { ...session, model: paddock.config?.model ?? model };
          permissionMode = paddock.config?.permissionMode ?? null;
          yield* emit({
            type: "provider_thread.updated",
            driver: PADDOCK_PROVIDER,
            providerThread: thread,
          });
          yield* eventPermit.withPermits(1)(
            adoptLive(paddock, existing?.pendingBackgroundTasks ?? []),
          );
          const head = existing?.nativeConversationHeadRef?.nativeId;
          const caught = head
            ? yield* turnsAfter(paddock.id, head).pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
          if (caught) {
            yield* eventPermit.withPermits(1)(
              Effect.gen(function* () {
                headStart = caught.headStart;
                for (const event of caught.missed) {
                  if (event.type === "message.queued") {
                    const notice = noticeOf(event);
                    if (notice) systemNotice = notice;
                    continue;
                  }
                  const missedTurn = heldTurnOf(event);
                  if (event.threadId === MAIN_THREAD && event.turnId && event.seq)
                    turnStarts.set(event.turnId, event.seq);
                  if (event.threadId === MAIN_THREAD) systemNotice = undefined;
                  if (missedTurn) hold(missedTurn);
                }
                yield* offerNext();
              }),
            );
          }
          const after = yield* resumePoint(paddock);
          lastSeq = after;
          yield* startStream(after);
          return thread;
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Effect.suspend(() => {
                  const stream = streamFiber;
                  thread = undefined;
                  paddockSessionId = undefined;
                  streamFiber = undefined;
                  streamOpen = false;
                  return stream === undefined ? Effect.void : Fiber.interrupt(stream);
                }),
          ),
        );
      });

      /** Writes composer attachments into the sandbox and returns the text with their paths. */
      const messageText = Effect.fnUntraced(function* (
        message: ProviderAdapter.ProviderAdapterV2TurnMessage,
      ) {
        const lines: Array<string> = [];
        for (const attachment of message.attachments) {
          const local = providerHost.resolveAttachmentPath(attachment);
          if (!local) continue;
          const bytes = yield* fileSystem
            .readFile(local)
            .pipe(Effect.mapError((cause) => protocolError("Cannot read an attachment", cause)));
          const extension = /\.([A-Za-z0-9]{1,8})$/.exec(attachment.name)?.[1] ?? "bin";
          const target = `${ATTACHMENT_DIR}/${attachment.id}.${extension}`;
          yield* call(
            "write an attachment to the sandbox",
            (api) => api.files.write(agentId, target, bytes),
            LONG_CALL_TIMEOUT,
          );
          lines.push(`Attached file: ${target}`);
        }
        const text = message.text;
        return lines.length ? `${text}${text ? "\n\n" : ""}${lines.join("\n")}` : text;
      });

      const applyConfig = Effect.fnUntraced(function* (changes: Record<string, unknown>) {
        if (!paddockSessionId) return;
        const sessionId = paddockSessionId;
        yield* call("update the Paddock session config", (api) =>
          api.sessions.updateConfig(sessionId, { changes }),
        );
      });

      const validateThread = (candidate: OrchestrationV2ProviderThread) =>
        thread !== undefined &&
        candidate.driver === PADDOCK_PROVIDER &&
        candidate.providerInstanceId === options.instanceId &&
        candidate.nativeThreadRef?.nativeId === paddockSessionId;

      const beginTurn = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        sentMessageId: string,
      ) {
        const startedAt = yield* DateTime.now;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: PADDOCK_PROVIDER,
            nativeTurnId: `${options.instanceId}:${paddockSessionId}:${sentMessageId}`,
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: nativeRef(sentMessageId),
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
        };
        const turn: ActiveTurn = {
          threadId: turnInput.threadId,
          runId: turnInput.runId,
          providerThreadId: turnInput.providerThread.id,
          providerTurnId: providerTurn.id,
          rootNodeId: turnInput.rootNodeId,
          prefix: `${options.instanceId}:${paddockSessionId}:${turnInput.runId}`,
          input: turnInput,
          providerTurn,
          sentMessageId,
          accepted: false,
          tookOther: false,
          cancelled: false,
          paddockTurnId: undefined,
          wakeTurnId: undefined,
          items: new Map(),
          errors: new Map(),
          progress: new Map(),
          cutOff: new Map(),
          aliases: new Map(),
          nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          lastAssistantText: undefined,
          planId: undefined,
          finished: false,
          done: yield* Deferred.make<void>(),
        };
        thread = turnInput.providerThread;
        active = turn;
        yield* emit({
          type: "provider_turn.updated",
          driver: PADDOCK_PROVIDER,
          threadId: turnInput.threadId,
          providerTurn,
        });
        yield* updateThread({
          status: "active",
          firstRunOrdinal: thread.firstRunOrdinal ?? turnInput.runOrdinal,
          lastRunOrdinal: turnInput.runOrdinal,
        });
        yield* updateSession("running");
        return turn;
      });

      const showTurn = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        pick: () => { readonly turnId: string; readonly seq: number } | undefined,
      ) {
        const picked = pick();
        const next = picked && !shown.has(picked.turnId) ? picked : undefined;
        const turn = yield* beginTurn(turnInput, next?.turnId ?? turnInput.message.messageId);
        if (!next) return yield* finish(turn, "completed");
        turn.accepted = true;
        show(next.turnId);
        turn.wakeTurnId = next.turnId;
        yield* startStream(next.seq - 1);
      });

      const start = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        if (!validateThread(turnInput.providerThread) || closed || !paddockSessionId)
          return yield* protocolError("The Paddock thread is not attached to this session");
        if (active && !active.finished)
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: PADDOCK_PROVIDER,
            detail: "Paddock already runs a turn on this thread",
            reason: "previous_turn_active",
          });
        if (turnInput.runtimePolicy.interactionMode === "plan")
          return yield* protocolError("Paddock has no plan mode");
        const sessionId = paddockSessionId;
        if (
          turnInput.message.createdBy === "agent" &&
          turnInput.message.creationSource === "provider"
        ) {
          yield* eventPermit.withPermits(1)(
            showTurn(turnInput, () => wakes.get(turnInput.message.messageId)),
          );
          return;
        }
        const model = yield* resolveModel(turnInput.modelSelection);
        const wantedMode = toPermissionMode(turnInput.runtimePolicy.runtimeMode, harness);
        const changes: Record<string, unknown> = {};
        if (model && model !== session.model) changes.model = model;
        if (wantedMode !== permissionMode) changes.permissionMode = wantedMode;
        if (Object.keys(changes).length) {
          yield* applyConfig(changes);
          if (changes.model) session = { ...session, model };
          permissionMode = wantedMode;
        }
        // T3's restart recovery assumes a cut-short turn died with the server and continues it with
        // a new prompt. A Paddock turn outlives this server, so the continuation re-attaches to the
        // turn that took the cut-short run's message instead of sending the prompt.
        const continuesRestart =
          turnInput.restartContinuationOfRunId !== undefined && !turnInput.resume;
        if (continuesRestart) {
          const original = yield* findQueued(
            (queued) =>
              queued.metadata?.t3RunId === turnInput.restartContinuationOfRunId &&
              queued.metadata?.t3Steer !== true,
          );
          if (original) {
            yield* eventPermit.withPermits(1)(
              Effect.gen(function* () {
                yield* beginTurn(turnInput, original.id);
                yield* startStream(original.seq - 1);
              }),
            );
            return;
          }
          const running = yield* runningTurn(sessionId);
          yield* eventPermit.withPermits(1)(
            showTurn(turnInput, () =>
              running && !shown.has(running.turnId)
                ? running
                : [...known.values()]
                    .filter((candidate) => !shown.has(candidate.turnId))
                    .reduce<HeldTurn | undefined>(
                      (oldest, candidate) =>
                        oldest && oldest.seq < candidate.seq ? oldest : candidate,
                      undefined,
                    ),
            ),
          );
          return;
        }
        const text = turnInput.resume ? "" : yield* messageText(turnInput.message);
        const messageId = deriveMessageId(turnInput.message.messageId, 0);
        const turn = yield* eventPermit.withPermits(1)(beginTurn(turnInput, messageId));
        if (turnInput.resume) {
          // A restart re-attaches to the message it sent before: find it and replay from it.
          const seq = yield* findQueuedSeq(messageId);
          if (seq === undefined) {
            yield* eventPermit.withPermits(1)(finish(turn, "interrupted"));
            return yield* new ProviderAdapter.ProviderResumeUnsupportedError({
              driver: PADDOCK_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
            });
          }
          yield* eventPermit.withPermits(1)(startStream(seq - 1));
          return;
        }
        const sendFailed = (error: PaddockApiError) =>
          protocolError(`send the message to Paddock: ${errorMessage(error.cause)}`, error);
        const seq = yield* Effect.tryPromise({
          try: () =>
            client().sessions.send(agentId, {
              session: { id: sessionId },
              message: {
                id: messageId,
                text: text || "(empty message)",
                metadata: {
                  app: "paddock-code",
                  t3MessageId: turnInput.message.messageId,
                  t3RunId: turnInput.runId,
                },
              },
            }),
          catch: toPaddockApiError("send the message"),
        }).pipe(
          Effect.map((receipt) => receipt.seq),
          Effect.catch((error) =>
            error.code === "message_id_exists"
              ? findQueuedSeq(messageId).pipe(
                  Effect.filterOrFail(
                    (found): found is number => found !== undefined,
                    () => sendFailed(error),
                  ),
                )
              : Effect.fail(sendFailed(error)),
          ),
          Effect.tapError((error) =>
            eventPermit.withPermits(1)(finish(turn, "failed", { message: error.detail })),
          ),
        );
        yield* eventPermit.withPermits(1)(
          Effect.suspend(() =>
            seq <= lastSeq ? startStream(seq - 1) : streamOpen ? Effect.void : startStream(lastSeq),
          ),
        );
      });

      /** The newest message.queued of the session whose message matches, with its seq. */
      const findQueued = Effect.fnUntraced(function* (
        matches: (message: {
          readonly id?: string;
          readonly metadata?: Record<string, unknown>;
        }) => boolean,
      ) {
        if (!paddockSessionId) return undefined;
        const sessionId = paddockSessionId;
        let before: number | "head" = "head";
        for (let page = 0; page < 50; page++) {
          const result = yield* call("read the session log", (api) =>
            api.agents.events(agentId, {
              session: sessionId,
              before,
              types: ["message.queued"],
              limit: 200,
            }),
          );
          for (const event of result.data.toReversed()) {
            const queued = (
              event.data as { message?: { id?: string; metadata?: Record<string, unknown> } }
            ).message;
            if (queued?.id && event.seq && matches(queued))
              return { id: queued.id, seq: event.seq };
          }
          if (result.nextCursor === null) return undefined;
          before = Number(result.nextCursor);
        }
        return undefined;
      });
      const findQueuedSeq = (messageId: string) =>
        findQueued((queued) => queued.id === messageId).pipe(Effect.map((found) => found?.seq));

      const snapshot = Effect.fnUntraced(function* (current: OrchestrationV2ProviderThread) {
        if (!paddockSessionId) return yield* protocolError("The Paddock thread is not attached");
        const sessionId = paddockSessionId;
        const messages: Array<OrchestrationV2ConversationMessage> = [];
        const reasoningMessageIds: Array<OrchestrationV2ConversationMessage["id"]> = [];
        const threadId = current.appThreadId ?? input.threadId;
        const history = yield* call(
          "read the session log",
          (api) => readPaddockHistory(api, agentId, sessionId),
          LONG_CALL_TIMEOUT,
        );
        for (const message of history) {
          const role = message.role === "user" ? "user" : "assistant";
          const at = DateTime.makeUnsafe(message.occurredAt);
          const id = idAllocator.derive.messageFromProviderItem({
            driver: PADDOCK_PROVIDER,
            nativeItemId: `${options.instanceId}:${sessionId}:snapshot:${message.id}`,
          });
          messages.push({
            id,
            threadId,
            runId: null,
            nodeId: null,
            role,
            text: message.text,
            attachments: [],
            streaming: false,
            createdBy: role === "user" ? "user" : "agent",
            creationSource: "provider",
            createdAt: at,
            updatedAt: at,
          });
          if (message.role === "reasoning") reasoningMessageIds.push(id);
        }
        return {
          providerThread: current,
          messages,
          reasoningMessageIds,
          runtimeRequests: [...pending.values()].map((entry) => entry.request),
        } satisfies ProviderAdapter.ProviderAdapterV2ThreadSnapshot;
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: PADDOCK_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        canResumeAfterRestart: true,
        backgroundWorkOutlivesSession: true,
        missedTurnsCaughtUp: Effect.gen(function* () {
          const waiter = yield* Deferred.make<void>();
          caughtUpWaiters.push(waiter);
          yield* settleCaughtUp;
          yield* Deferred.await(waiter);
        }),
        events: Stream.fromQueue(events),
        hasPendingBackgroundWork: Effect.suspend(() => {
          if (wake || held.length > 0) return Effect.succeed(true);
          const sessionId = paddockSessionId;
          if (!sessionId) return Effect.succeed(false);
          return call("read the Paddock session", (api) => api.sessions.get(sessionId)).pipe(
            Effect.map(
              (paddock) =>
                paddock.running ||
                (paddock.live?.tasks ?? []).some((task) => task.state === "running") ||
                (paddock.live?.threads ?? []).some(
                  (child) => child.kind !== "main" && child.state === "running",
                ),
            ),
            Effect.orElseSucceed(() => true),
          );
        }),
        startsTurnsOnItsOwn: Effect.suspend(() => {
          const sessionId = paddockSessionId;
          if (!sessionId) return Effect.succeed(false);
          return call("read the Paddock session", (api) => api.sessions.get(sessionId)).pipe(
            Effect.flatMap((paddock) =>
              call("read the Paddock agent's schedules", (api) =>
                api.inbox.schedules(agentId).then((page) => page.data),
              ).pipe(
                Effect.map((schedules) =>
                  schedules.some(
                    ({ router, session }) =>
                      router !== null ||
                      (session !== null &&
                        session.new !== true &&
                        (session.id === paddock.id ||
                          (session.key !== undefined && session.key === paddock.key))),
                  ),
                ),
              ),
            ),
            Effect.orElseSucceed(() => true),
          );
        }),
        ensureThread: (args) =>
          register(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: PADDOCK_PROVIDER,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (args) =>
          register({
            threadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
            modelSelection: args.modelSelection ?? input.modelSelection,
            runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
            existingProviderThread: args.providerThread,
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: PADDOCK_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        startTurn: (args) =>
          start(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: PADDOCK_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        resumeTurn: (args) =>
          start(ProviderAdapter.resumeTurnInput(args)).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: PADDOCK_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: Effect.fn("PaddockAdapter.steerTurn")(
          function* (args) {
            const turn = active;
            if (
              !turn ||
              turn.finished ||
              turn.providerTurn.id !== args.providerTurnId ||
              !paddockSessionId
            )
              return yield* protocolError("This Paddock turn cannot be steered");
            const sessionId = paddockSessionId;
            const text = yield* messageText(args.message);
            const messageId = deriveMessageId(args.message.messageId, 0);
            steers.set(messageId, { runId: args.runId, messageId: args.message.messageId });
            yield* emit({
              type: "steer.updated",
              driver: PADDOCK_PROVIDER,
              threadId: args.threadId,
              runId: args.runId,
              messageId: args.message.messageId,
              status: "pending",
            });
            // A send during a running turn goes into that turn (264 §3.4).
            yield* call("steer the Paddock turn", (api) =>
              api.sessions.send(agentId, {
                session: { id: sessionId },
                message: {
                  id: messageId,
                  text: text || "(empty message)",
                  metadata: {
                    app: "paddock-code",
                    t3MessageId: args.message.messageId,
                    t3RunId: args.runId,
                    t3Steer: true,
                  },
                },
              }),
            );
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: PADDOCK_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        applyModelSelection: Effect.fn("PaddockAdapter.applyModelSelection")(
          function* ({ modelSelection }) {
            const model = yield* resolveModel(modelSelection);
            if (!model || model === session.model) return;
            yield* applyConfig({ model });
            session = { ...session, model };
          },
          Effect.mapError((cause) => protocolError("Cannot switch the Paddock model", cause)),
        ),
        applyRuntimeMode: Effect.fn("PaddockAdapter.applyRuntimeMode")(
          function* ({ runtimeMode }) {
            const wanted = toPermissionMode(runtimeMode, harness);
            if (wanted === permissionMode) return;
            yield* applyConfig({ permissionMode: wanted });
            permissionMode = wanted;
          },
          Effect.mapError((cause) =>
            protocolError("Cannot switch the Paddock permission mode", cause),
          ),
        ),
        stopSubagent: Effect.fn("PaddockAdapter.stopSubagent")(function* ({ nativeTaskId }) {
          if (!paddockSessionId) return yield* protocolError("The Paddock thread is not attached");
          const sessionId = paddockSessionId;
          yield* call("stop the Paddock subagent", (api) =>
            api.sessions.stopThread(sessionId, nativeTaskId),
          );
        }),
        stopTask: Effect.fn("PaddockAdapter.stopTask")(function* ({ taskId }) {
          if (!paddockSessionId) return yield* protocolError("The Paddock thread is not attached");
          const sessionId = paddockSessionId;
          if (tasks.has(taskId))
            yield* call("stop the Paddock task", (api) => api.sessions.stopTask(sessionId, taskId));
          else
            yield* call("stop the Paddock thread", (api) =>
              api.sessions.stopThread(sessionId, taskId),
            );
        }),
        interruptTurn: Effect.fn("PaddockAdapter.interruptTurn")(
          function* (args) {
            const turn = active;
            if (!turn || turn.finished) return;
            if (turn.providerTurn.id !== args.providerTurnId)
              return yield* protocolError("This Paddock turn is no longer active");
            if (!paddockSessionId) return;
            const sessionId = paddockSessionId;
            yield* call("stop the Paddock turn", (api) => api.sessions.stop(sessionId));
            yield* Deferred.await(turn.done).pipe(
              Effect.timeout(options.interruptTimeoutMs ?? 30_000),
              Effect.mapError(
                () =>
                  new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                    driver: PADDOCK_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    timeoutMs: options.interruptTimeoutMs ?? 30_000,
                  }),
              ),
            );
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterInterruptTimeoutError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterInterruptError({
                      driver: PADDOCK_PROVIDER,
                      providerThreadId: args.providerThread.id,
                      providerTurnId: args.providerTurnId,
                      cause,
                    }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("PaddockAdapter.respondToRuntimeRequest")(
          function* (args) {
            const entry = pending.get(args.requestId);
            if (!entry || !paddockSessionId)
              return yield* protocolError("This Paddock question is no longer pending");
            const sessionId = paddockSessionId;
            const dismiss = args.decision === "cancel" || args.decision === "decline";
            const body = dismiss
              ? { dismiss: true }
              : {
                  answers: toPaddockAnswers(
                    entry.questions,
                    args.answers as Record<string, unknown> | undefined,
                  ),
                };
            if (!dismiss && args.answers) entry.answers = args.answers as Record<string, unknown>;
            yield* call("answer the Paddock question", (api) =>
              api.sessions.answer(sessionId, entry.eventId, body),
            );
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: PADDOCK_PROVIDER,
                    requestId: args.requestId,
                    cause,
                  }),
              ),
            ),
        ),
        readThreadSnapshot: (args) =>
          (!validateThread(args.providerThread)
            ? Effect.fail(protocolError("Snapshot requested for a different Paddock thread"))
            : snapshot(args.providerThread)
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: PADDOCK_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        rollbackThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: PADDOCK_PROVIDER,
              providerThreadId: args.providerThread.id,
              checkpointId: args.target.checkpointId,
              cause: "Paddock 0.1 has no conversation rewind.",
            }),
          ),
        forkThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: PADDOCK_PROVIDER,
              providerThreadId: args.sourceProviderThread.id,
              cause: "Paddock 0.1 has no fork.",
            }),
          ),
      };
      return runtime;
    }),
  });
});
