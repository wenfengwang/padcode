import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as MissedTurnCatchUp from "./MissedTurnCatchUp.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread:missed-turn-catch-up");
const instanceId = ProviderInstanceId.make("paddock");
const providerSessionId = ProviderSessionId.make("provider-session:missed-turn-catch-up");

const send = (
  overrides: Partial<Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>> = {},
): OrchestrationV2ServerCommand => ({
  type: "message.dispatch",
  commandId: CommandId.make("command:missed-turn-catch-up"),
  threadId,
  messageId: MessageId.make("message:missed-turn-catch-up"),
  text: "What happened while I was away?",
  attachments: [],
  dispatchMode: { type: "queue_after_active" },
  createdBy: "user",
  creationSource: "web",
  ...overrides,
});

const harness = (options: {
  /** How long opening the session and resuming the thread takes. */
  readonly resumeTime?: Duration.Duration;
  /** Threads a server start resumes; resumes of the first `hangingResumes` never end. */
  readonly resumableThreads?: number;
  readonly hangingResumes?: number;
  readonly catchesUpMissedTurns?: boolean;
  readonly unfinishedRun?: boolean;
  /** How long the provider takes to replay the turns it ran while no session was open. */
  readonly catchUpTime?: Duration.Duration;
  /** Whether each replayed turn touches the thread while the replay goes on. */
  readonly replaysVisibly?: boolean;
  /** How long the last replayed turn's run stays live after the replay. */
  readonly continuationRunTime?: Duration.Duration;
}) => {
  const log: Array<string> = [];
  let caughtUpAt: number | undefined;
  let touches = 0;
  let continuationRunsEnded = false;
  let opens = 0;
  const projection = (touches: number, runs: ReadonlyArray<unknown>) =>
    ({
      thread: {
        id: threadId,
        projectId: ProjectId.make("project:missed-turn-catch-up"),
        deletedAt: null,
        modelSelection: { instanceId, model: "default" },
        activeProviderThreadId: ProviderThreadId.make("provider-thread:missed-turn-catch-up"),
        updatedAt: DateTime.makeUnsafe(touches),
      },
      runs,
      providerThreads: [
        {
          id: ProviderThreadId.make("provider-thread:missed-turn-catch-up"),
          providerSessionId,
          providerInstanceId: instanceId,
          status: "idle",
          nativeThreadRef: { driver: ProviderDriverKind.make("paddock"), nativeId: "native-1" },
          nativeMetadata: null,
        },
      ],
      providerSessions: [],
    }) as unknown as OrchestrationV2ThreadProjection;
  const run = (status: string) => ({ id: RunId.make(`run:${status}`), status });
  const session = {
    resumeThread: () =>
      Effect.sync(() => {
        log.push("resume");
        return {} as never;
      }),
    missedTurnsCaughtUp: Effect.gen(function* () {
      yield* Effect.sleep(options.catchUpTime ?? Duration.zero);
      caughtUpAt = yield* Clock.currentTimeMillis;
      log.push("missed turns caught up");
    }),
  };

  const layer = ThreadManagementService.layer.pipe(
    Layer.provideMerge(
      MissedTurnCatchUp.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              open: () =>
                Effect.gen(function* () {
                  log.push("open");
                  opens += 1;
                  if (opens <= (options.hangingResumes ?? 0)) return yield* Effect.never;
                  yield* Effect.sleep(options.resumeTime ?? Duration.zero);
                  return session as never;
                }).pipe(Effect.onInterrupt(() => Effect.sync(() => log.push("open cancelled")))),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              get: () =>
                Effect.succeed(
                  (options.catchesUpMissedTurns === false
                    ? {}
                    : { catchesUpMissedTurns: true }) as never,
                ),
            }),
            Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: (kind) =>
                Effect.sync(() => {
                  log.push(`read ${kind} threads`);
                  return Array.from({ length: options.resumableThreads ?? 1 }, (_, index) =>
                    ThreadId.make(`${threadId}:${index}`),
                  );
                }),
            }),
          ),
        ),
      ),
    ),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: (_threadId, fields) =>
          Effect.gen(function* () {
            if (!fields.includes("runs" as never)) return projection(0, []);
            if (caughtUpAt === undefined) {
              if (options.unfinishedRun === true) return projection(0, [run("running")]);
              return options.replaysVisibly === true
                ? projection((touches += 1), [])
                : projection(0, []);
            }
            const now = yield* Clock.currentTimeMillis;
            if (now < caughtUpAt + Duration.toMillis(options.continuationRunTime ?? Duration.zero))
              return projection(touches, [run("running")]);
            if (!continuationRunsEnded) {
              continuationRunsEnded = true;
              log.push("continuation runs ended");
            }
            return projection(touches, []);
          }) as never,
        dispatch: (command) =>
          Effect.sync(() => {
            log.push(`dispatch ${command.type}`);
            return { sequence: 1, storedEvents: [] } as never;
          }),
      }),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "paddock", enabled: true } },
      }),
    ),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  );
  return { log, layer };
};

const dispatching = (command: OrchestrationV2ServerCommand) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return yield* threads.dispatch(command).pipe(Effect.forkChild);
  });

it.effect(
  "a user's send runs the turns missed while no session was open before its own run",
  () => {
    const { log, layer } = harness({
      catchUpTime: Duration.seconds(1),
      continuationRunTime: Duration.seconds(1),
    });
    return Effect.gen(function* () {
      const sending = yield* dispatching(send());
      yield* TestClock.adjust(Duration.seconds(3));
      yield* Fiber.join(sending);
      expect(log).toEqual([
        "open",
        "resume",
        "missed turns caught up",
        "continuation runs ended",
        "dispatch message.dispatch",
      ]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a send waits past the stall limit while the catch-up keeps replaying turns", () => {
  const { log, layer } = harness({ catchUpTime: Duration.seconds(60), replaysVisibly: true });
  return Effect.gen(function* () {
    const sending = yield* dispatching(send());
    yield* TestClock.adjust(Duration.seconds(61));
    yield* Fiber.join(sending);
    expect(log).toEqual([
      "open",
      "resume",
      "missed turns caught up",
      "continuation runs ended",
      "dispatch message.dispatch",
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("a send waits for a resume that takes longer than the stall limit", () => {
  const { log, layer } = harness({ resumeTime: Duration.seconds(40) });
  return Effect.gen(function* () {
    const sending = yield* dispatching(send());
    yield* TestClock.adjust(Duration.seconds(41));
    yield* Fiber.join(sending);
    expect(log).toEqual([
      "open",
      "resume",
      "missed turns caught up",
      "continuation runs ended",
      "dispatch message.dispatch",
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("a send stops waiting once the runs stop changing", () => {
  const { log, layer } = harness({ catchUpTime: Duration.seconds(60) });
  return Effect.gen(function* () {
    const sending = yield* dispatching(send());
    yield* TestClock.adjust(Duration.seconds(16));
    yield* Fiber.join(sending);
    expect(log).toEqual(["open", "resume", "dispatch message.dispatch"]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "a send stops waiting for a resume that runs out of time, and the resume is cancelled",
  () => {
    const { log, layer } = harness({ resumeTime: Duration.minutes(3) });
    return Effect.gen(function* () {
      const sending = yield* dispatching(send());
      yield* TestClock.adjust(Duration.minutes(2));
      yield* Fiber.join(sending);
      yield* TestClock.adjust(Duration.minutes(1));
      expect(log.toSorted()).toEqual(["dispatch message.dispatch", "open", "open cancelled"]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a send waits on the thread's running resume instead of starting another", () => {
  const { log, layer } = harness({ resumeTime: Duration.seconds(10) });
  return Effect.gen(function* () {
    const catchUp = yield* MissedTurnCatchUp.MissedTurnCatchUp;
    const resuming = yield* catchUp.resumeAtServerStart.pipe(Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(1));
    const sending = yield* dispatching(send({ threadId: ThreadId.make(`${threadId}:0`) }));
    yield* TestClock.adjust(Duration.seconds(10));
    yield* Fiber.join(resuming);
    yield* Fiber.join(sending);
    expect(log).toEqual([
      "read resumable-sessions threads",
      "open",
      "resume",
      "missed turns caught up",
      "continuation runs ended",
      "dispatch message.dispatch",
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("runs at most four resumes at once", () => {
  const { log, layer } = harness({ hangingResumes: 6 });
  return Effect.gen(function* () {
    for (let index = 0; index < 6; index++)
      yield* dispatching(send({ threadId: ThreadId.make(`${threadId}:${index}`) }));
    yield* TestClock.adjust(Duration.seconds(1));
    expect(log).toEqual(["open", "open", "open", "open"]);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { label: "a send an agent made", command: send({ createdBy: "agent" }), options: {} },
  { label: "a fresh-context send", command: send({ freshContext: true }), options: {} },
  { label: "a send while a run is unfinished", command: send(), options: { unfinishedRun: true } },
  {
    label: "a send to a provider that does not catch up missed turns",
    command: send(),
    options: { catchesUpMissedTurns: false },
  },
])("$label dispatches without resuming the session", ({ command, options }) => {
  const { log, layer } = harness(options);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch(command);
    expect(log).toEqual(["dispatch message.dispatch"]);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { label: "opens and resumes a thread", options: {}, expected: ["open", "resume"] },
  {
    label: "leaves a provider that does not catch up missed turns alone",
    options: { catchesUpMissedTurns: false },
    expected: [],
  },
])("a server start $label at its start", ({ options, expected }) => {
  const { log, layer } = harness(options);
  return Effect.gen(function* () {
    const catchUp = yield* MissedTurnCatchUp.MissedTurnCatchUp;
    yield* catchUp.resumeAtServerStart;
    expect(log).toEqual(["read resumable-sessions threads", ...expected]);
  }).pipe(Effect.provide(layer));
});

it.effect("a server start cancels resumes that hang and moves on", () => {
  const { log, layer } = harness({ resumableThreads: 3, hangingResumes: 2 });
  return Effect.gen(function* () {
    const catchUp = yield* MissedTurnCatchUp.MissedTurnCatchUp;
    const resuming = yield* catchUp.resumeAtServerStart.pipe(Effect.forkChild);
    yield* TestClock.adjust(Duration.minutes(3));
    yield* Fiber.join(resuming);
    expect(log.slice(0, 3)).toEqual(["read resumable-sessions threads", "open", "open"]);
    expect(log.slice(3).toSorted()).toEqual(["open", "open cancelled", "open cancelled", "resume"]);
  }).pipe(Effect.provide(layer));
});
