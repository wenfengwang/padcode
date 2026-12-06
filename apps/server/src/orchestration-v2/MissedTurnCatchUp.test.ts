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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as MissedTurnCatchUp from "./MissedTurnCatchUp.ts";
import * as Orchestrator from "./Orchestrator.ts";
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
  readonly live?: boolean;
  readonly catchesUpMissedTurns?: boolean;
  readonly unfinishedRun?: boolean;
  /** How many reads of live runs, after the catch-up, still find a continuation run. */
  readonly continuationRunReads?: number;
}) => {
  const log: Array<string> = [];
  let caughtUp = false;
  let continuationRunReads = options.continuationRunReads ?? 0;
  const projection = (runs: ReadonlyArray<unknown>) =>
    ({
      thread: {
        id: threadId,
        projectId: ProjectId.make("project:missed-turn-catch-up"),
        deletedAt: null,
        modelSelection: { instanceId, model: "default" },
        activeProviderThreadId: ProviderThreadId.make("provider-thread:missed-turn-catch-up"),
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

  const layer = ThreadManagementService.layer.pipe(
    Layer.provide(
      MissedTurnCatchUp.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              isLive: () => Effect.succeed(options.live ?? false),
              open: () =>
                Effect.sync(() => {
                  log.push("open");
                  return {
                    resumeThread: () =>
                      Effect.sync(() => {
                        log.push("resume");
                        return {} as never;
                      }),
                    missedTurnsCaughtUp: Effect.sync(() => {
                      caughtUp = true;
                      log.push("missed turns caught up");
                    }),
                  } as never;
                }),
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
          ),
        ),
      ),
    ),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: (_threadId, fields) =>
          Effect.sync(() => {
            if (!fields.includes("runs" as never)) return projection([]);
            if (!caughtUp) return projection(options.unfinishedRun ? [run("running")] : []);
            if (continuationRunReads > 0) {
              continuationRunReads -= 1;
              log.push("continuation run still live");
              return projection([run("running")]);
            }
            log.push("continuation runs ended");
            return projection([]);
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

it.live("a user's send runs the turns missed while no session was open before its own run", () => {
  const { log, layer } = harness({ continuationRunReads: 2 });
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch(send());
    expect(log).toEqual([
      "open",
      "resume",
      "missed turns caught up",
      "continuation run still live",
      "continuation run still live",
      "continuation runs ended",
      "dispatch message.dispatch",
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { label: "a send an agent made", command: send({ createdBy: "agent" }), options: {} },
  { label: "a fresh-context send", command: send({ freshContext: true }), options: {} },
  { label: "a send to a live session", command: send(), options: { live: true } },
  { label: "a send while a run is unfinished", command: send(), options: { unfinishedRun: true } },
  {
    label: "a send to a provider that does not catch up missed turns",
    command: send(),
    options: { catchesUpMissedTurns: false },
  },
])("$label dispatches without opening a session", ({ command, options }) => {
  const { log, layer } = harness(options);
  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* threads.dispatch(command);
    expect(log).toEqual(["dispatch message.dispatch"]);
  }).pipe(Effect.provide(layer));
});
