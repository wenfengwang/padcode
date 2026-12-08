import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  ServerSettingsError,
  type ServerSettings,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  deriveProviderInstanceConfigMap,
  layer,
  layerSettingsWatcher,
  providerHostLayer,
} from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import { ProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("clears a nested config.enabled:false flag when a project enables the instance", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          config: { enabled: false },
        },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      config: { enabled: true },
    });
  });

  it("does not revive an instance a project override references but settings no longer configure", () => {
    const settings = settingsWith({
      providerInstances: {},
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBeUndefined();
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });
});

describe("startup settings", () => {
  const startupSettings = (ghostInstanceId?: string): ServerSettings =>
    settingsWith({
      providerInstances: ghostInstanceId
        ? { [ghostInstanceId]: { driver: ProviderDriverKind.make("ghostDriver") } }
        : {},
    });

  const hydrateDuringSettingsChange = Effect.fnUntraced(function* (input: {
    seed: ServerSettings;
    saved: ServerSettings;
    current: ServerSettings;
    failCurrentRead?: boolean;
  }) {
    const changes = yield* PubSub.unbounded<ServerSettings | undefined>();
    const consume = yield* Deferred.make<void>();
    const drained: Array<Deferred.Deferred<void>> = [];
    let readSeed = true;
    let failCurrentRead = false;
    const settings = yield* ServerSettingsService;
    const serverSettings = {
      ...settings,
      getSettings: Effect.suspend(() => {
        if (!readSeed) {
          readSeed = true;
          return PubSub.publish(changes, input.saved).pipe(Effect.as(input.seed));
        }
        return failCurrentRead
          ? Effect.fail(
              new ServerSettingsError({
                settingsPath: "<memory>",
                operation: "read-secret",
                cause: new Error("secret materialization failed"),
              }),
            )
          : settings.getSettings;
      }),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const done = yield* Deferred.make<void>();
        drained.push(done);
        return Stream.fromEffectRepeat(
          Deferred.await(consume).pipe(Effect.andThen(PubSub.take(subscription))),
        ).pipe(
          Stream.takeWhile((next): next is ServerSettings => next !== undefined),
          Stream.ensuring(Deferred.succeed(done, undefined)),
        );
      }),
    } satisfies ServerSettingsService["Service"];
    readSeed = false;
    const services = yield* Layer.build(
      layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ServerSettingsService, serverSettings),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-hydration-" }),
            Layer.mock(ServerSecretStore.ServerSecretStore)({}),
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
            PortScanner.layerTest,
            SqlitePersistence.layerMemory,
          ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      ),
    );
    failCurrentRead = input.failCurrentRead ?? false;
    yield* PubSub.publish(changes, undefined);
    yield* Deferred.succeed(consume, undefined);
    yield* Effect.forEach(drained, Deferred.await);
    const registry = yield* ProviderInstanceRegistry.pipe(Effect.provide(services));
    return (yield* registry.listUnavailable).map(
      (provider): string | undefined => provider.instanceId,
    );
  });

  const run = (input: Parameters<typeof hydrateDuringSettingsChange>[0]) =>
    hydrateDuringSettingsChange(input).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSettingsService.layerTest({ providerInstances: input.current.providerInstances }),
      ),
    );

  effectIt.effect("lists persisted instances of retired drivers as unavailable", () =>
    Effect.gen(function* () {
      const persisted = settingsWith({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
        },
      });
      const unavailable = yield* run({ seed: persisted, saved: persisted, current: persisted });
      expect(unavailable).toEqual(expect.arrayContaining(["codex", "claudeAgent"]));
    }),
  );

  effectIt.effect("applies a settings change saved while the provider registry starts", () =>
    Effect.gen(function* () {
      const saved = startupSettings("ghost_late");
      const unavailable = yield* run({ seed: startupSettings(), saved, current: saved });
      expect(unavailable).toContain("ghost_late");
    }),
  );

  effectIt.effect("does not apply a queued settings change older than the registry seed", () =>
    Effect.gen(function* () {
      const seed = startupSettings("ghost_current");
      const unavailable = yield* run({
        seed,
        saved: startupSettings("ghost_stale"),
        current: seed,
      });
      expect(unavailable).toContain("ghost_current");
      expect(unavailable).not.toContain("ghost_stale");
    }),
  );

  effectIt.effect(
    "retains the newer registry seed when a queued stale change cannot read current settings",
    () =>
      Effect.gen(function* () {
        const seed = startupSettings("ghost_current");
        const unavailable = yield* run({
          seed,
          saved: startupSettings("ghost_stale"),
          current: seed,
          failCurrentRead: true,
        });
        expect(unavailable).toContain("ghost_current");
        expect(unavailable).not.toContain("ghost_stale");
      }),
  );
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect(
    "compares a change queued during startup with the settings the registry started from",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const started = yield* settings.getSettings;
        const saved = yield* settings.updateSettings({ secretProviders: provider("Personal") });
        const { reloads, change } = yield* watch(started);

        yield* change(saved);

        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});

describe("providerHostLayer", () => {
  const layerHostDeps = ServerConfig.layerTest(process.cwd(), {
    prefix: "provider-host-hydration-test",
  }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
    Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
    Layer.provideMerge(ServerSettingsService.layerTest()),
  );

  effectIt.effect(
    "gives drivers trackAgent when a host without PortDiscovery was built first",
    () =>
      Effect.gen(function* () {
        const seen = new Map<string, ProviderHost.ProviderHost["Service"]>();
        const capture = (label: string) =>
          Layer.effectDiscard(
            Effect.map(ProviderHost.ProviderHost, (host) => {
              seen.set(label, host);
            }),
          );
        // Like server.ts: the ACP registry builds ProviderHostLive.layer before PortDiscovery exists.
        const early = capture("early").pipe(
          Layer.provide(ProviderHostLive.layer),
          Layer.provide(layerHostDeps),
        );
        const hydrated = capture("hydrated").pipe(
          Layer.provide(providerHostLayer),
          Layer.provide(
            Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
          ),
          Layer.provide(layerHostDeps),
        );
        // Build in order on one memo map, so a reused early host would fail the hydrated check.
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        yield* Layer.buildWithMemoMap(early, memoMap, scope);
        yield* Layer.buildWithMemoMap(hydrated, memoMap, scope);
        expect(seen.size).toBe(2);
        expect(seen.get("early")?.trackAgent).toBeUndefined();
        expect(seen.get("hydrated")?.trackAgent).toBeTypeOf("function");
      }),
  );
});
