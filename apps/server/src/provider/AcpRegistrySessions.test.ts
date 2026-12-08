import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { CommandId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  adapter,
  makeHarness,
  projectId,
} from "../orchestration-v2/testkit/ThreadLaunchHarness.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as AcpRegistrySessions from "./AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

it.effect("imports a native ACP session again after its T3 thread is deleted", () => {
  const instanceId = ProviderInstanceId.make("acpRegistry");
  const driver = ProviderDriverKind.make("acpRegistry");
  const harness = makeHarness({
    adapters: [{ ...adapter, instanceId, driver }],
    serverSettings: { providerInstances: { [instanceId]: { driver, enabled: true } } },
  });
  const instance = {
    driverKind: driver,
    snapshot: { getSnapshot: Effect.succeed({ nativeSessions: { canLoad: true } }) },
    acpSessionManagement: {},
  } as unknown as ProviderInstance;
  const importLayer = AcpRegistrySessions.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.succeed(instance),
        }),
        Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
          withSessionMutation: (effect) => effect,
        }),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
          enqueueCommand: (effect) => effect,
        }),
        Layer.mock(AgentSessionImporter.AgentSessionImporter)({
          importNativeHistory: () => Effect.succeed(1),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const sessions = yield* AcpRegistrySessions.AcpRegistrySessions;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const input = { projectId, instanceId, sessionId: "native-session-kept-after-delete" };
    const first = yield* sessions.importSession(input);
    yield* threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:delete-imported-session"),
      threadId: first.threadId,
    });
    assert.isNull(yield* threads.getThreadShell(first.threadId));
    assert.isNull(yield* sessions.findOwner({ driver, instanceId, sessionId: input.sessionId }));

    const second = yield* sessions.importSession(input).pipe(
      Effect.match({
        onFailure: (error) => error.message,
        onSuccess: (result) => result.imported,
      }),
    );
    assert.strictEqual(second, true);
  }).pipe(Effect.provide(importLayer));
});

it.effect("does not report a native ACP session as imported when its history read fails", () => {
  const instanceId = ProviderInstanceId.make("acpRegistry");
  const driver = ProviderDriverKind.make("acpRegistry");
  const harness = makeHarness({
    adapters: [{ ...adapter, instanceId, driver }],
    serverSettings: { providerInstances: { [instanceId]: { driver, enabled: true } } },
  });
  const instance = {
    driverKind: driver,
    snapshot: { getSnapshot: Effect.succeed({ nativeSessions: { canLoad: true } }) },
    acpSessionManagement: {},
  } as unknown as ProviderInstance;
  const importLayer = AcpRegistrySessions.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.succeed(instance),
        }),
        Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
          withSessionMutation: (effect) => effect,
        }),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
          enqueueCommand: (effect) => effect,
        }),
        Layer.mock(AgentSessionImporter.AgentSessionImporter)({
          importNativeHistory: () =>
            Effect.fail(new Cause.TimeoutError("History temporarily unavailable")),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const sessions = yield* AcpRegistrySessions.AcpRegistrySessions;
    const sessionId = "native-session-unreadable-history";
    const failedImportThreadId = sessions.importSession({ projectId, instanceId, sessionId }).pipe(
      Effect.flip,
      Effect.map((error) => (error._tag === "AcpRegistryOperationError" ? error.threadId : null)),
    );
    const launched = yield* failedImportThreadId;
    const owner = yield* sessions.findOwner({ driver, instanceId, sessionId });
    // The thread owns the session, so the client must know it to block deletion.
    assert.isNotNull(owner);
    assert.strictEqual(launched, owner);
    assert.strictEqual(yield* failedImportThreadId, owner);
  }).pipe(Effect.provide(importLayer));
});
