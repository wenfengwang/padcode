import type { OrchestrationV2ServerCommand, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";

const CATCH_UP_LIMIT = Duration.seconds(15);
const RUN_POLL_INTERVAL = Duration.millis(100);

const LIVE_RUN_STATUSES = ["queued", "preparing", "starting", "running"] as const;
const UNFINISHED_RUN_STATUSES = [...LIVE_RUN_STATUSES, "waiting"] as const;

/**
 * Turns a provider session ran while no session was open are caught up when the thread is next
 * resumed, as continuation runs. A user's send resumes the thread first, so those runs come before
 * the run the send creates.
 */
export class MissedTurnCatchUp extends Context.Reference<{
  readonly beforeSend: (command: OrchestrationV2ServerCommand) => Effect.Effect<void>;
}>("t3/orchestration-v2/MissedTurnCatchUp", {
  defaultValue: () => ({ beforeSend: () => Effect.void }),
}) {}

export const layer = Layer.effect(
  MissedTurnCatchUp,
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const runtimePolicy = yield* RuntimePolicyV2;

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

    const catchUp = Effect.fn("MissedTurnCatchUp.catchUp")(function* (
      command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
    ) {
      const projection = yield* orchestrator.getThreadRecords(
        command.threadId,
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
        (command.modelSelection !== undefined &&
          command.modelSelection.instanceId !== thread.modelSelection.instanceId)
      )
        return;
      if (yield* sessions.isLive(providerSessionId)) return;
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
      if (session.missedTurnsCaughtUp === undefined) return;
      yield* session.missedTurnsCaughtUp;
      yield* continuationRunsEnded(thread.id);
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
          Effect.timeout(CATCH_UP_LIMIT),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.missed-turn-catch-up.failed", {
              threadId: command.threadId,
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }),
    };
  }),
);
