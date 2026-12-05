/**
 * padcode-seed: writes a migration hand-over file (paddock-cloud `sessmig seed`) into this T3 home.
 * Per entry, one project at the agent's sandbox path and, per Paddock session, one thread bound to
 * it with the session's conversation imported as run-less history, the way a native session import
 * binds a thread (AgentSessionImporter). Ids derive from the Paddock ids, so a re-run adds nothing.
 */
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { PaddockHistoryMessage } from "@t3tools/provider-paddock/history";
import { deriveId, parseSandboxPath } from "@t3tools/provider-paddock/sandbox";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";

const PADDOCK = ProviderDriverKind.make("paddock");
const EVENT_PREFIX = "padcode-seed:v1";

/** The hand-over file `sessmig seed` writes. Unknown fields are ignored. */
export const PadcodeSeedThread = Schema.Struct({
  kind: Schema.Literals(["live", "history"]),
  title: Schema.String,
  paddockSessionId: Schema.String,
  migratedFrom: Schema.optional(Schema.String),
});
export const PadcodeSeedProject = Schema.Struct({
  agentId: Schema.String,
  title: Schema.String,
  sandboxPath: Schema.String,
  workspaceRoot: Schema.String,
  threads: Schema.Array(PadcodeSeedThread),
});
export const PadcodeSeedFile = Schema.Struct({ projects: Schema.Array(PadcodeSeedProject) });
export type PadcodeSeedFile = typeof PadcodeSeedFile.Type;

export class PadcodeSeedError extends Schema.TaggedError<PadcodeSeedError>()("PadcodeSeedError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const cause = this.cause as { message?: unknown } | undefined;
    return `padcode-seed: ${this.detail}${typeof cause?.message === "string" ? `: ${cause.message}` : ""}`;
  }
}

/** What the seed reads from Paddock about a session. */
export interface SeedPaddockSession {
  readonly id: string;
  readonly agentId: string;
  readonly deleted: boolean;
  readonly createdAt: string;
  readonly model: string | null;
  readonly runtimeMode: RuntimeMode;
}

export interface SeedPaddock {
  readonly getSession: (sessionId: string) => Effect.Effect<SeedPaddockSession, PadcodeSeedError>;
  readonly readHistory: (
    agentId: string,
    sessionId: string,
  ) => Effect.Effect<ReadonlyArray<PaddockHistoryMessage>, PadcodeSeedError>;
}

/** The thread bound to a Paddock session: one per session in a T3 home. */
export const seededThreadId = (paddockSessionId: string) =>
  ThreadId.make(`paddock:${paddockSessionId}`);

export const seededProjectId = (workspaceRoot: string) =>
  ProjectId.make(deriveId("prj", `paddock-code:project:${workspaceRoot}`, 0));

const isThreadNotFound = Schema.is(ProjectionStore.ProjectionStoreThreadNotFoundError);

/** The domain events that create a thread bound to a Paddock session, with its history. */
function seededThreadEvents(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly instanceId: ProviderInstanceId;
  readonly providerThreadId: OrchestrationV2ProviderThread["id"];
  readonly session: SeedPaddockSession;
  readonly history: ReadonlyArray<PaddockHistoryMessage>;
}): {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
} {
  const { threadId, instanceId, session, history } = input;
  const sessionCreated = DateTime.makeUnsafe(session.createdAt);
  const first = history[0];
  const last = history.at(-1);
  const createdAt = first
    ? DateTime.min(sessionCreated, DateTime.makeUnsafe(first.occurredAt))
    : sessionCreated;
  const updatedAt = last
    ? DateTime.max(createdAt, DateTime.makeUnsafe(last.occurredAt))
    : createdAt;
  const model = session.model ?? "claude-sonnet";
  const appThread: OrchestrationV2AppThread = {
    createdBy: "system",
    creationSource: "server",
    id: threadId,
    projectId: input.projectId,
    title: input.title.trim() === "" ? "Untitled thread" : input.title.trim(),
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model },
    runtimeMode: session.runtimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: input.providerThreadId,
    // The session holds this history natively: the first run continues it and sends none of it.
    historyOrigin: "v1_import",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt,
    updatedAt,
    archivedAt: null,
    settledOverride: "settled",
    settledAt: updatedAt,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const providerThread: OrchestrationV2ProviderThread = {
    id: input.providerThreadId,
    driver: PADDOCK,
    providerInstanceId: instanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver: PADDOCK, nativeId: session.id, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    createdAt,
    updatedAt,
  };
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${EVENT_PREFIX}:thread:${threadId}:created`),
      type: "thread.created",
      threadId,
      providerInstanceId: instanceId,
      occurredAt: createdAt,
      payload: appThread,
    },
    ...history.flatMap((message, index) =>
      ImportedHistory.importedMessageEvents({
        prefix: EVENT_PREFIX,
        threadId,
        index,
        message: { role: message.role, text: message.text, createdAt: message.occurredAt },
      }),
    ),
    {
      id: EventId.make(`${EVENT_PREFIX}:provider-thread:${input.providerThreadId}`),
      type: "provider-thread.updated",
      threadId,
      driver: PADDOCK,
      providerInstanceId: instanceId,
      occurredAt: updatedAt,
      payload: providerThread,
    },
  ];
  return { providerThread, events };
}

/** Seeds the hand-over into this home; returns one report line per project and thread. */
export const runPadcodeSeed = Effect.fn("PadcodeSeed.run")(function* (input: {
  readonly file: PadcodeSeedFile;
  readonly instanceId: ProviderInstanceId;
  readonly paddock: SeedPaddock;
}) {
  const projects = yield* ProjectService.ProjectService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const report: Array<string> = [];
  const fail = (detail: string, cause?: unknown) =>
    Effect.fail(new PadcodeSeedError({ detail, ...(cause === undefined ? {} : { cause }) }));

  for (const entry of input.file.projects) {
    const location = parseSandboxPath(entry.workspaceRoot);
    if (!location || location.agentId !== entry.agentId)
      return yield* fail(
        `project ${entry.workspaceRoot} is not a /sandboxes/${entry.agentId}/ path of its agent`,
      );
    const seed = `paddock-code:project:${entry.workspaceRoot}`;
    const { project, created } = yield* projects
      .bootstrap({
        commandId: CommandId.make(deriveId("cmd", `${seed}:${yield* Clock.currentTimeMillis}`, 0)),
        projectId: seededProjectId(entry.workspaceRoot),
        title: entry.title.trim() || location.path.split("/").pop() || entry.agentId,
        workspaceRoot: entry.workspaceRoot,
      })
      .pipe(
        Effect.catch((cause) => fail(`cannot create the project ${entry.workspaceRoot}`, cause)),
      );
    report.push(`project ${project.id} ${created ? "created" : "exists"} ${project.workspaceRoot}`);

    for (const seeded of entry.threads) {
      const sessionId = seeded.paddockSessionId;
      const threadId = seededThreadId(sessionId);
      const label = `thread ${threadId} (${seeded.kind} ${sessionId})`;
      const existing = yield* projections.getThreadRecords(threadId, []).pipe(
        Effect.map((records) => records.thread),
        Effect.catchIf(isThreadNotFound, () => Effect.succeed(null)),
        Effect.catch((cause) => fail(`cannot read ${label}`, cause)),
      );
      if (existing) {
        report.push(`${label} exists${existing.deletedAt === null ? "" : " (deleted)"}`);
        continue;
      }
      const session = yield* input.paddock.getSession(sessionId);
      if (session.agentId !== entry.agentId)
        return yield* fail(
          `${label}: the session belongs to agent ${session.agentId}, not ${entry.agentId}`,
        );
      if (session.deleted) return yield* fail(`${label}: the Paddock session is deleted`);
      const history = yield* input.paddock.readHistory(entry.agentId, sessionId);
      const { providerThread, events } = seededThreadEvents({
        threadId,
        projectId: project.id,
        title: seeded.title,
        instanceId: input.instanceId,
        providerThreadId: idAllocator.derive.providerThread({
          driver: PADDOCK,
          providerInstanceId: input.instanceId,
          nativeThreadId: sessionId,
        }),
        session,
        history,
      });
      const committed = yield* eventSink
        .write({ unlessNativeThreadOwned: providerThread, events })
        .pipe(Effect.catch((cause) => fail(`cannot write ${label}`, cause)));
      report.push(
        committed.length === 0
          ? `${label} skipped: another thread is bound to this Paddock session`
          : `${label} created with ${history.length} messages`,
      );
    }
  }
  return report;
});
