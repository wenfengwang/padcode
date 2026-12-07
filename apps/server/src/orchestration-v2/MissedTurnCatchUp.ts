import type {
  OrchestrationV2ServerCommand,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";

const STALL_LIMIT = Duration.seconds(15);
const WAIT_LIMIT = Duration.minutes(2);
const SERVER_START_CONCURRENCY = 2;
const RESUME_CONCURRENCY = 4;
const RUN_POLL_INTERVAL = Duration.millis(100);

const LIVE_RUN_STATUSES = ["queued", "preparing", "starting", "running"] as const;
const UNFINISHED_RUN_STATUSES = [...LIVE_RUN_STATUSES, "waiting"] as const;

/**
 * Resumes threads whose provider session ran turns while no session was open: at server start,
 * and before a user's send so those turns come first. A resume never reads the workspace and is
 * cancelled after two minutes; a send waits on the thread's running resume.
 */
export class MissedTurnCatchUp extends Context.Reference<{
  readonly beforeSend: (command: OrchestrationV2ServerCommand) => Effect.Effect<void>;
  readonly resumeAtServerStart: Effect.Effect<void>;
}>("t3/orchestration-v2/MissedTurnCatchUp", {
  defaultValue: () => ({ beforeSend: () => Effect.void, resumeAtServerStart: Effect.void }),
}) {}

export const layer = Layer.effect(
  MissedTurnCatchUp,
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const scope = yield* Effect.scope;
    const resumeSlots = yield* Semaphore.make(RESUME_CONCURRENCY);
    const running = new Map<
      ThreadId,
      Deferred.Deferred<ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined>
    >();

    const continuationRunsEnded = Effect.fn("MissedTurnCatchUp.continuationRunsEnded")(function* (
      threadId: ThreadId,
    ) {
      for (;;) {
        const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
          runStatuses: LIVE_RUN_STATUSES,
        });
        if (runs.length === 0) return;
        yield* Effect.sleep(RUN_POLL_INTERVAL);
      }
    });

    const resume = Effect.fn("MissedTurnCatchUp.resume")(function* (
      threadId: ThreadId,
      requestedInstanceId: ProviderInstanceId | undefined,
    ) {
      const projection = yield* orchestrator.getThreadRecords(
        threadId,
        ["runs", "providerThreads", "providerSessions"],
        { runStatuses: UNFINISHED_RUN_STATUSES },
      );
      const thread = projection.thread;
      if (thread.deletedAt !== null || projection.runs.length > 0) return;
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === thread.activeProviderThreadId,
      );
      const providerSessionId = providerThread?.providerSessionId ?? null;
      const nativeThreadRef = providerThread?.nativeThreadRef ?? null;
      if (
        providerThread === undefined ||
        providerSessionId === null ||
        nativeThreadRef === null ||
        nativeThreadRef.nativeId === null ||
        providerThread.status === "error" ||
        providerThread.providerInstanceId !== thread.modelSelection.instanceId ||
        (requestedInstanceId !== undefined &&
          requestedInstanceId !== thread.modelSelection.instanceId)
      )
        return;
      const adapter = yield* adapters.get(providerThread.providerInstanceId);
      if (adapter.catchesUpMissedTurns !== true) return;
      const policy = yield* runtimePolicy.resolve({
        thread,
        modelSelection: thread.modelSelection,
        skipWorkspaceFolders: true,
      });
      const existingSession = projection.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      const initialNativeThreadId = nativeThreadRef.nativeId;
      return yield* resumeSlots.withPermits(1)(
        Effect.gen(function* () {
          const session = yield* sessions.open({
            threadId: thread.id,
            providerSessionId,
            modelSelection: thread.modelSelection,
            runtimePolicy: policy,
            expectedDriver: nativeThreadRef.driver,
            ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
            initialNativeThreadId,
            skipWorkspaceCheck: true,
            ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
              ? {}
              : {
                  initialProviderItemIdentityVersion:
                    providerThread.nativeMetadata.itemIdentityVersion,
                }),
          });
          yield* session.resumeThread({
            providerThread,
            threadId: thread.id,
            modelSelection: thread.modelSelection,
            runtimePolicy: policy,
          });
          return session;
        }),
      );
    });

    const resumeOnce = (threadId: ThreadId, requestedInstanceId: ProviderInstanceId | undefined) =>
      Effect.suspend(() => {
        const inFlight = running.get(threadId);
        if (inFlight !== undefined)
          return Deferred.await(inFlight).pipe(
            Effect.map((session) =>
              requestedInstanceId === undefined || session?.instanceId === requestedInstanceId
                ? session
                : undefined,
            ),
          );
        const done = Deferred.makeUnsafe<
          ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined
        >();
        running.set(threadId, done);
        return resume(threadId, requestedInstanceId).pipe(
          Effect.timeout(WAIT_LIMIT),
          Effect.catchCause((cause) =>
            Effect.as(
              Effect.logWarning("orchestration-v2.missed-turn-resume.failed", {
                threadId,
                cause: Cause.pretty(cause),
              }),
              undefined,
            ),
          ),
          Effect.flatMap((session) => Deferred.succeed(done, session)),
          Effect.ensuring(
            Effect.suspend(() => {
              if (running.get(threadId) === done) running.delete(threadId);
              return Deferred.succeed(done, undefined);
            }),
          ),
          Effect.forkIn(scope),
          Effect.andThen(Deferred.await(done)),
        );
      });

    const liveRuns = (threadId: ThreadId) =>
      orchestrator
        .getThreadRecords(threadId, ["runs"], { runStatuses: LIVE_RUN_STATUSES })
        .pipe(
          Effect.map(({ thread, runs }) =>
            [
              DateTime.toEpochMillis(thread.updatedAt),
              ...runs.map((run) => `${run.id}:${run.status}`),
            ].join(","),
          ),
        );

    const runsStalled = Effect.fn("MissedTurnCatchUp.runsStalled")(function* (threadId: ThreadId) {
      let seen = yield* liveRuns(threadId);
      let changedAt = yield* Clock.currentTimeMillis;
      for (;;) {
        yield* Effect.sleep(RUN_POLL_INTERVAL);
        const current = yield* liveRuns(threadId);
        const now = yield* Clock.currentTimeMillis;
        if (current !== seen) {
          seen = current;
          changedAt = now;
        } else if (now - changedAt >= Duration.toMillis(STALL_LIMIT)) return;
      }
    });

    const catchUp = Effect.fn("MissedTurnCatchUp.catchUp")(function* (
      command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
    ) {
      const session = yield* resumeOnce(command.threadId, command.modelSelection?.instanceId);
      if (session?.missedTurnsCaughtUp === undefined) return;
      const caughtUp = yield* session.missedTurnsCaughtUp.pipe(
        Effect.andThen(continuationRunsEnded(command.threadId)),
        Effect.as(true),
        Effect.raceFirst(runsStalled(command.threadId).pipe(Effect.as(false))),
      );
      if (!caughtUp)
        yield* Effect.logWarning("orchestration-v2.missed-turn-catch-up.stalled", {
          threadId: command.threadId,
        });
    });

    return {
      beforeSend: Effect.fn("MissedTurnCatchUp.beforeSend")(function* (
        command: OrchestrationV2ServerCommand,
      ) {
        if (
          command.type !== "message.dispatch" ||
          command.createdBy !== "user" ||
          command.freshContext === true
        )
          return;
        yield* catchUp(command).pipe(
          Effect.timeout(WAIT_LIMIT),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.missed-turn-catch-up.failed", {
              threadId: command.threadId,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }),
      resumeAtServerStart: Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        const threadIds = yield* projections.getRecoveryThreadIds("resumable-sessions");
        const sessions = yield* Effect.forEach(
          threadIds,
          (threadId) => resumeOnce(threadId, undefined),
          { concurrency: SERVER_START_CONCURRENCY },
        );
        yield* Effect.logInfo("orchestration-v2.server-start-resume.completed", {
          threads: threadIds.length,
          attached: sessions.filter((session) => session !== undefined).length,
          durationMs: (yield* Clock.currentTimeMillis) - startedAt,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.server-start-resume.failed", {
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.withSpan("MissedTurnCatchUp.resumeAtServerStart"),
      ),
    };
  }),
);
