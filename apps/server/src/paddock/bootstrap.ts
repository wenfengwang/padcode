import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import { paddockEnvironment } from "@t3tools/provider-paddock/sandbox";
import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";

export interface PaddockBootstrapConfig {
  readonly projectId: string;
}

export function paddockBootstrapConfig(
  env: Record<string, string | undefined> = process.env,
): PaddockBootstrapConfig | undefined {
  const paddock = paddockEnvironment(env);
  if (!paddock) return undefined;
  return { projectId: paddock.project };
}

/**
 * One Paddock instance per harness. A thread keeps the instance of its first turn, so its harness
 * is fixed. `paddock-claude` is the id threads were created with before harnesses were per thread.
 */
const PADDOCK_INSTANCES = [
  {
    instanceId: ProviderInstanceId.make("paddock-claude"),
    harness: "claude-code",
    displayName: "Claude Code",
  },
  { instanceId: ProviderInstanceId.make("paddock-codex"), harness: "codex", displayName: "Codex" },
  { instanceId: ProviderInstanceId.make("paddock-pi"), harness: "pi", displayName: "Pi" },
] as const;

const DEFAULT_MODEL_SELECTION: ModelSelection = {
  instanceId: PADDOCK_INSTANCES[0].instanceId,
  model: "claude-sonnet-5-5",
};
const TEXT_GENERATION_MODEL_SELECTION: ModelSelection = {
  instanceId: PADDOCK_INSTANCES[0].instanceId,
  model: "claude-haiku-5-5",
};

const isPaddockInstance = (selection: ModelSelection | null | undefined) =>
  PADDOCK_INSTANCES.some(({ instanceId }) => instanceId === selection?.instanceId);

const RETIRED_MODEL_NAMES = new Set(["claude-opus", "claude-sonnet", "claude-haiku"]);

const paddockSelection = (
  selection: ModelSelection | null | undefined,
  fallback: ModelSelection,
): ModelSelection => {
  if (!selection || !isPaddockInstance(selection)) return fallback;
  if (!RETIRED_MODEL_NAMES.has(selection.model)) return selection;
  return { ...selection, model: `${selection.model}-5-5` };
};

/** Writes the Paddock provider instances and turns off the default instances this host cannot run. */
export const ensureProviderInstances = Effect.fn("PaddockBootstrap.ensureProviderInstances")(
  function* () {
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings;
    const current = settings.providerInstances ?? {};
    const wanted: Record<string, ProviderInstanceConfig> = {};
    for (const { instanceId, harness, displayName } of PADDOCK_INSTANCES) {
      wanted[instanceId] = {
        ...current[instanceId],
        driver: ProviderDriverKind.make("paddock"),
        displayName,
        enabled: true,
        config: { harness },
      };
    }
    for (const id of ["codex", "claudeAgent"]) {
      const instanceId = ProviderInstanceId.make(id);
      wanted[instanceId] = {
        ...current[instanceId],
        driver: current[instanceId]?.driver ?? ProviderDriverKind.make(id),
        enabled: false,
      };
    }
    const changed = Object.entries(wanted).some(
      ([id, value]) => JSON.stringify(current[id as ProviderInstanceId]) !== JSON.stringify(value),
    );
    const defaultModelSelection = paddockSelection(
      settings.defaultModelSelection,
      DEFAULT_MODEL_SELECTION,
    );
    // Commit messages, PR text and branch names run on a Paddock instance: the default text
    // generator (Codex) is not on this host, and only built-in drivers are automatic fallbacks.
    const textGenerationModelSelection = paddockSelection(
      settings.textGenerationModelSelection,
      TEXT_GENERATION_MODEL_SELECTION,
    );
    const needsDefault = defaultModelSelection !== settings.defaultModelSelection;
    const needsTextGeneration =
      textGenerationModelSelection !== settings.textGenerationModelSelection;
    if (!changed && !needsDefault && !needsTextGeneration) return;
    yield* settingsService.updateSettings({
      ...(changed ? { providerInstances: { ...current, ...wanted } } : {}),
      ...(needsDefault ? { defaultModelSelection } : {}),
      ...(needsTextGeneration ? { textGenerationModelSelection } : {}),
    } as never);
    yield* Effect.logInfo("Paddock provider instances configured", {
      instanceIds: PADDOCK_INSTANCES.map(({ instanceId }) => instanceId),
    });
  },
);

/** Never stops the server: a failed setup is logged and retried on the next start. */
export const runPaddockBootstrapSafely = Effect.suspend(() =>
  paddockBootstrapConfig() ? ensureProviderInstances() : Effect.void,
).pipe(Effect.catchCause((cause) => Effect.logError("Paddock bootstrap failed", cause)));
