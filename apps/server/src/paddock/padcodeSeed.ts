/**
 * padcode-seed: writes a `sessmig seed` hand-over into this T3 home. A live thread is bound to its
 * Paddock session (as AgentSessionImporter binds one); a history thread is not (as a legacy import),
 * so its first send starts a new session with the history as context. Ids derive from Paddock ids.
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
  DEFAULT_RUNTIME_MODE,
  type ProviderInstanceId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { PaddockHistoryMessage } from "@t3tools/provider-paddock/history";
import {
  deriveId,
  parseSandboxPath,
  toSandboxVirtualPath,
} from "@t3tools/provider-paddock/sandbox";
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

/** The hand-over file `sessmig seed` writes. Unknown fields are ignored; Go's null is an empty list. */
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
  threads: Schema.NullOr(Schema.Array(PadcodeSeedThread)),
});
export const PadcodeSeedFile = Schema.Struct({
  projects: Schema.NullOr(Schema.Array(PadcodeSeedProject)),
});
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
  readonly cwd: string | null;
  readonly harness: string;
  /** Null when the session's config names none. */
  readonly model: string | null;
  readonly runtimeMode: RuntimeMode | null;
}

export interface SeedPaddock {
  readonly getSession: (sessionId: string) => Effect.Effect<SeedPaddockSession, PadcodeSeedError>;
  readonly readHistory: (
    agentId: string,
    sessionId: string,
  ) => Effect.Effect<ReadonlyArray<PaddockHistoryMessage>, PadcodeSeedError>;
}

/** The thread seeded for a Paddock session: one per session in a T3 home. */
export const seededThreadId = (paddockSessionId: string) =>
  ThreadId.make(`paddock:${paddockSessionId}`);

export const seededProjectId = (workspaceRoot: string) =>
  ProjectId.make(deriveId("prj", `paddock-code:project:${workspaceRoot}`, 0));

const SESSION_ID = /^ses_[0-9a-z]{26}$/;

/** Report lines that make the run incomplete start with one of these words. */
export const SEED_FAILED = "FAILED";
export const SEED_SKIPPED = "SKIPPED";

const isThreadNotFound = Schema.is(ProjectionStore.ProjectionStoreThreadNotFoundError);

/**
 * The domain events that create a seeded thread with its history. A live thread gets a provider
 * thread bound to its session; a history thread gets none.
 */
export function seededThreadEvents(input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly runtimeMode: RuntimeMode;
  readonly createdAt: string;
  /** The provider thread to bind, for a live thread. */
  readonly bind: {
    readonly providerThreadId: OrchestrationV2ProviderThread["id"];
    readonly sessionId: string;
  } | null;
  readonly history: ReadonlyArray<PaddockHistoryMessage>;
}): {
  readonly providerThread: OrchestrationV2ProviderThread | null;
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
} {
  const { threadId, instanceId, history, bind } = input;
  const sessionCreated = DateTime.makeUnsafe(input.createdAt);
  const first = history[0];
  const last = history.at(-1);
  const createdAt = first
    ? DateTime.min(sessionCreated, DateTime.makeUnsafe(first.occurredAt))
    : sessionCreated;
  const updatedAt = last
    ? DateTime.max(createdAt, DateTime.makeUnsafe(last.occurredAt))
    : createdAt;
  const appThread: OrchestrationV2AppThread = {
    createdBy: "system",
    creationSource: "server",
    id: threadId,
    projectId: input.projectId,
    title: input.title.trim() === "" ? "Untitled thread" : input.title.trim(),
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: input.model },
    runtimeMode: input.runtimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: bind?.providerThreadId ?? null,
    // Bound: the session holds this history natively, so the first run continues it and sends
    // none of it. Unbound: the first run starts a new session and gets the history as context.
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
  const providerThread: OrchestrationV2ProviderThread | null = bind && {
    id: bind.providerThreadId,
    driver: PADDOCK,
    providerInstanceId: instanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver: PADDOCK, nativeId: bind.sessionId, strength: "strong" },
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
    ...(providerThread
      ? [
          {
            id: EventId.make(`${EVENT_PREFIX}:provider-thread:${providerThread.id}`),
            type: "provider-thread.updated" as const,
            threadId,
            driver: PADDOCK,
            providerInstanceId: instanceId,
            occurredAt: updatedAt,
            payload: providerThread,
          },
        ]
      : []),
  ];
  return { providerThread, events };
}

type SeedThread = typeof PadcodeSeedThread.Type;

interface PreparedThread {
  readonly seeded: SeedThread;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly model: string;
  readonly runtimeMode: RuntimeMode;
  readonly createdAt: string;
  readonly history: ReadonlyArray<PaddockHistoryMessage>;
}

/**
 * Seeds the hand-over into this home. Every entry is checked in full (path, sessions, history)
 * before anything of it is written; an entry that fails is reported and the next one runs.
 * Returns the report lines and how many of them make the run incomplete.
 */
export const runPadcodeSeed = Effect.fn("PadcodeSeed.run")(function* (input: {
  readonly file: PadcodeSeedFile;
  readonly instanceId: ProviderInstanceId;
  readonly harness: string;
  readonly paddock: SeedPaddock;
}) {
  const projects = yield* ProjectService.ProjectService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const report: Array<string> = [];
  let incomplete = 0;
  const fail = (detail: string, cause?: unknown) =>
    Effect.fail(new PadcodeSeedError({ detail, ...(cause === undefined ? {} : { cause }) }));
  const reason = (error: PadcodeSeedError) => error.message.replace(/^padcode-seed: /, "");

  for (const entry of input.file.projects ?? []) {
    const threads = entry.threads ?? [];
    const checked = yield* Effect.result(
      Effect.gen(function* () {
        const location = parseSandboxPath(entry.workspaceRoot);
        if (!location || location.agentId !== entry.agentId)
          return yield* fail(`the path is not a /sandboxes/${entry.agentId}/ path of its agent`);
        if (entry.sandboxPath !== location.path)
          return yield* fail(
            `sandboxPath ${entry.sandboxPath} is not the path ${location.path} of workspaceRoot`,
          );
        const sessions = new Map<string, SeedPaddockSession>();
        const session = Effect.fnUntraced(function* (sessionId: string, label: string) {
          const cached = sessions.get(sessionId);
          if (cached) return cached;
          const read = yield* input.paddock.getSession(sessionId);
          if (read.agentId !== entry.agentId)
            return yield* fail(
              `${label}: the session belongs to agent ${read.agentId}, not ${entry.agentId}`,
            );
          if (read.deleted) return yield* fail(`${label}: the Paddock session is deleted`);
          if (read.cwd !== null && read.cwd !== location.path)
            return yield* fail(`${label}: the session's cwd ${read.cwd} is not ${location.path}`);
          if (read.harness !== input.harness)
            return yield* fail(
              `${label}: the session runs ${read.harness}, not the configured ${input.harness}`,
            );
          sessions.set(sessionId, read);
          return read;
        });
        const prepared: Array<PreparedThread> = [];
        const existing: Array<string> = [];
        for (const seeded of threads) {
          const sessionId = seeded.paddockSessionId;
          if (!SESSION_ID.test(sessionId))
            return yield* fail(`"${sessionId}" is not a Paddock session id`);
          const threadId = seededThreadId(sessionId);
          const label = `thread ${threadId} (${seeded.kind} ${sessionId})`;
          const found = yield* projections.getThreadRecords(threadId, []).pipe(
            Effect.map((records) => records.thread),
            Effect.catchIf(isThreadNotFound, () => Effect.succeed(null)),
            Effect.catch((cause) => fail(`cannot read ${label}`, cause)),
          );
          if (found) {
            existing.push(`${label} exists${found.deletedAt === null ? "" : " (deleted)"}`);
            continue;
          }
          const own = yield* session(sessionId, label);
          // A history session was never configured: its thread takes the live session's settings.
          const pair = threads.find(
            (other) =>
              seeded.kind === "history" &&
              other.kind === "live" &&
              other.migratedFrom !== undefined &&
              other.migratedFrom === seeded.migratedFrom,
          );
          const settings = pair
            ? yield* session(pair.paddockSessionId, `${label} (its live session)`)
            : own;
          prepared.push({
            seeded,
            threadId,
            label,
            model: settings.model ?? own.model ?? "claude-sonnet",
            runtimeMode: settings.runtimeMode ?? own.runtimeMode ?? DEFAULT_RUNTIME_MODE,
            createdAt: own.createdAt,
            // As importNativeHistory: a message without text has nothing to show.
            history: (yield* input.paddock.readHistory(entry.agentId, sessionId)).filter(
              (message) => message.text.trim() !== "",
            ),
          });
        }
        return {
          location,
          workspaceRoot: toSandboxVirtualPath(location.agentId, location.path),
          prepared,
          existing,
        };
      }),
    );
    if (checked._tag === "Failure") {
      incomplete += 1;
      report.push(`${SEED_FAILED} project ${entry.workspaceRoot}: ${reason(checked.failure)}`);
      continue;
    }
    const { location, workspaceRoot, prepared, existing } = checked.success;
    const written = yield* Effect.result(
      Effect.gen(function* () {
        const seed = `paddock-code:project:${workspaceRoot}`;
        const { project, created } = yield* projects
          .bootstrap({
            commandId: CommandId.make(
              deriveId("cmd", `${seed}:${yield* Clock.currentTimeMillis}`, 0),
            ),
            projectId: seededProjectId(workspaceRoot),
            title: entry.title.trim() || location.path.split("/").pop() || entry.agentId,
            workspaceRoot,
          })
          .pipe(Effect.catch((cause) => fail("cannot create the project", cause)));
        report.push(
          `project ${project.id} ${created ? "created" : "exists"} ${project.workspaceRoot}`,
        );
        report.push(...existing);
        for (const thread of prepared) {
          const sessionId = thread.seeded.paddockSessionId;
          const { providerThread, events } = seededThreadEvents({
            threadId: thread.threadId,
            projectId: project.id,
            title: thread.seeded.title,
            instanceId: input.instanceId,
            model: thread.model,
            runtimeMode: thread.runtimeMode,
            createdAt: thread.createdAt,
            bind:
              thread.seeded.kind === "live"
                ? {
                    providerThreadId: idAllocator.derive.providerThread({
                      driver: PADDOCK,
                      providerInstanceId: input.instanceId,
                      nativeThreadId: sessionId,
                    }),
                    sessionId,
                  }
                : null,
            history: thread.history,
          });
          const committed = yield* eventSink
            .write({
              ...(providerThread ? { unlessNativeThreadOwned: providerThread } : {}),
              events,
            })
            .pipe(Effect.catch((cause) => fail(`cannot write ${thread.label}`, cause)));
          if (committed.length === 0) {
            incomplete += 1;
            report.push(
              `${SEED_SKIPPED} ${thread.label}: another thread is bound to this Paddock session`,
            );
          } else {
            report.push(`${thread.label} created with ${thread.history.length} messages`);
          }
        }
      }),
    );
    if (written._tag === "Failure") {
      incomplete += 1;
      report.push(`${SEED_FAILED} project ${entry.workspaceRoot}: ${reason(written.failure)}`);
    }
  }
  return { report, incomplete };
});
