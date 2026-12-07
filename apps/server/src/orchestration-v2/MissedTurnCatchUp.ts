import type {
  OrchestrationV2ServerCommand,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";

const STALL_LIMIT = Duration.seconds(15);
const WAIT_LIMIT = Duration.minutes(2);
const REATTACH_CONCURRENCY = 2;
const RUN_POLL_INTERVAL = Duration.millis(100);

const LIVE_RUN_STATUSES = ["queued", "preparing", "starting", "running"] as const;
const UNFINISHED_RUN_STATUSES = [...LIVE_RUN_STATUSES, "waiting"] as const;

/**
 * Resumes threads whose provider session ran turns while no session was open, so those turns run
 * as continuation runs: at server start without a send, and before a user's send so they come
 * first. A send stops waiting once runs stop changing, never cancelling the resume.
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
      });
      const existingSession = projection.providerSessions.find(
        (candidate) => candidate.id === providerSessionId,
      );
      const session = yield* sessions.open({
        threadId: thread.id,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy: policy,
        expectedDriver: nativeThreadRef.driver,
        ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
        initialNativeThreadId: nativeThreadRef.nativeId,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      });
      yield* session.resumeThread({
        providerThread,
        threadId: thread.id,
        modelSelection: thread.modelSelection,
        runtimePolicy: policy,
      });
      return session;
    });

    const resumeInBackground = (
      threadId: ThreadId,
      requestedInstanceId: ProviderInstanceId | undefined,
    ) =>
      resume(threadId, requestedInstanceId).pipe(
        Effect.catchCause((cause) =>
          Effect.as(
            Effect.logWarning("orchestration-v2.missed-turn-resume.failed", {
              threadId,
              cause: Cause.pretty(cause),
            }),
            undefined,
          ),
        ),
        Effect.forkIn(scope),
        Effect.flatMap(Fiber.join),
      );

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
      const session = yield* resumeInBackground(
        command.threadId,
        command.modelSelection?.instanceId,
      );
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
        const threadIds = yield* projections.getRecoveryThreadIds("resumable-sessions");
        yield* Effect.forEach(
          threadIds,
          (threadId) =>
            resumeInBackground(threadId, undefined).pipe(
              Effect.timeout(WAIT_LIMIT),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.server-start-resume.failed", {
                  threadId,
                  cause: Cause.pretty(cause),
                }),
              ),
            ),
          { concurrency: REATTACH_CONCURRENCY, discard: true },
        );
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
