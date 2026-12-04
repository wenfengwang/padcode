import {
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@t3tools/provider-core/server/snapshotSettings";

import { PaddockSettings } from "../settings.ts";
import { paddockApi, paddockEnvironment } from "../sandbox.ts";
import { makePaddockAdapterV2, PADDOCK_PROVIDER } from "./adapter.ts";
import { PADDOCK_RUNTIME_MODES } from "./mapping.ts";
import { toPaddockApiError } from "./errors.ts";
import { makePaddockTextGeneration } from "./textGeneration.ts";

const decodePaddockSettings = Schema.decodeSync(PaddockSettings);

export type PaddockDriverEnv =
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost
  | FileSystem.FileSystem;

const DEFAULT_MODEL_BY_HARNESS: Record<string, string> = {
  "claude-code": "claude-sonnet",
};

/** Turns a catalog name like claude-sonnet into "Claude Sonnet". */
const displayName = (name: string) =>
  name
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

/** The models Paddock serves for the harness (GET /models?harness=). */
export const readPaddockModels = (harness: string) =>
  Effect.tryPromise({
    try: async () => {
      const names: Array<string> = [];
      for await (const model of paddockApi().models.list({ harness })) names.push(model.name);
      return names;
    },
    catch: toPaddockApiError("list models"),
  }).pipe(
    Effect.map((names): Array<ServerProviderModel> => {
      const preferred = DEFAULT_MODEL_BY_HARNESS[harness];
      const defaultName = names.includes(preferred ?? "") ? preferred : names[0];
      return names.map((name) => ({
        slug: name,
        name: displayName(name),
        isCustom: false,
        ...(name === defaultName ? { isDefault: true } : {}),
        capabilities: null,
      }));
    }),
  );

export const PaddockDriver: ProviderDriver<PaddockSettings, PaddockDriverEnv> = {
  driverKind: PADDOCK_PROVIDER,
  metadata: { displayName: "Paddock", supportsMultipleInstances: true },
  configSchema: PaddockSettings,
  defaultConfig: () => decodePaddockSettings({}),
  create: Effect.fn("PaddockDriver.create")(function* ({
    instanceId,
    displayName: instanceDisplayName,
    accentColor,
    enabled,
    config,
  }) {
    const effectiveConfig = { ...config, enabled } satisfies PaddockSettings;
    const harness = effectiveConfig.harness || "claude-code";
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: PADDOCK_PROVIDER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: PADDOCK_PROVIDER,
      displayName: instanceDisplayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const lastModels = yield* Ref.make<ReadonlyArray<ServerProviderModel>>([]);
    const base = (checkedAt: string): ServerProvider => ({
      instanceId,
      driver: ProviderDriverKind.make("paddock"),
      displayName: instanceDisplayName ?? `Paddock (${harness})`,
      showInteractionModeToggle: false,
      supportedRuntimeModes: [...PADDOCK_RUNTIME_MODES],
      supportsConversationRollback: false,
      supportsTextGeneration: true,
      setup: { canAuthenticate: false, canInstall: false },
      nativeSessions: { canList: false, canLoad: false, canResume: false },
      enabled,
      installed: true,
      version: harness,
      status: "warning",
      auth: { status: "unknown" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
    });
    const check = Effect.gen(function* () {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const env = paddockEnvironment();
      if (!enabled) return { ...base(checkedAt), status: "disabled" as const };
      if (!env)
        return {
          ...base(checkedAt),
          status: "error" as const,
          message: "PADDOCK_API_KEY is not set on the server.",
          auth: { status: "unauthenticated" as const },
        };
      const models = yield* readPaddockModels(harness).pipe(Effect.result);
      if (models._tag === "Failure")
        return {
          ...base(checkedAt),
          status: "error" as const,
          message: models.failure.message,
          models: [...(yield* Ref.get(lastModels))],
        };
      yield* Ref.set(lastModels, models.success);
      return {
        ...base(checkedAt),
        status: "ready" as const,
        auth: { status: "authenticated" as const, label: "Paddock API key", endpoint: env.baseUrl },
        models: models.success,
      };
    }).pipe(Effect.map(stampIdentity));
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
      provider: PADDOCK_PROVIDER,
      packageName: null,
    });
    const snapshot = yield* makeManagedServerProvider({
      resolveMaintenance: () => Effect.succeed(maintenance),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: () =>
        DateTime.now.pipe(Effect.map((now) => stampIdentity(base(DateTime.formatIso(now))))),
      checkProvider: check,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: PADDOCK_PROVIDER,
            instanceId,
            detail: "Failed to build the Paddock snapshot.",
            cause,
          }),
      ),
    );
    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makePaddockAdapterV2({
      instanceId,
      settings: effectiveConfig,
      modelCatalog,
    });
    const textGeneration = makePaddockTextGeneration({ harness });
    return {
      instanceId,
      driverKind: PADDOCK_PROVIDER,
      continuationIdentity,
      displayName: instanceDisplayName,
      accentColor,
      enabled,
      snapshot: { ...snapshot, refreshUsage: Effect.void },
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
