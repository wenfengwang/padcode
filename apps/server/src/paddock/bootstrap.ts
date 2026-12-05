/**
 * Idempotent start-up setup when Paddock is configured: PADDOCK_API_KEY adds the
 * `paddock-<harness>` instance and disables the local Codex and Claude instances. There is no
 * default repository; the user adds workspaces (see workspaceAgent.ts).
 */
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import { paddockEnvironment } from "@t3tools/provider-paddock/sandbox";
import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";

export interface PaddockBootstrapConfig {
  readonly harness: string;
  /** The user's Paddock project when the Padcode router started this server. */
  readonly projectId: string | undefined;
  /**
   * Under the Padcode router: the key the agent id seed is keyed by, derived by the router per
   * user (64 hex characters), so the id survives losing this data directory.
   */
  readonly agentIdKey: Uint8Array | undefined;
  readonly instanceId: ProviderInstanceId;
}

export function paddockBootstrapConfig(
  env: Record<string, string | undefined> = process.env,
): PaddockBootstrapConfig | undefined {
  if (!paddockEnvironment(env)) return undefined;
  const harness = env.PADDOCK_HARNESS?.trim() || "claude-code";
  const short = harness === "claude-code" ? "claude" : harness;
  return {
    harness,
    projectId: env.PADDOCK_PROJECT_ID?.trim() || undefined,
    agentIdKey: /^[0-9a-f]{64}$/i.test(env.PADDOCK_AGENT_ID_KEY?.trim() ?? "")
      ? Uint8Array.from(Buffer.from(env.PADDOCK_AGENT_ID_KEY!.trim(), "hex"))
      : undefined,
    instanceId: ProviderInstanceId.make(`paddock-${short}`),
  };
}

/** Writes the Paddock provider instance and turns off the default instances this host cannot run. */
export const ensureProviderInstance = Effect.fn("PaddockBootstrap.ensureProviderInstance")(
  function* (config: PaddockBootstrapConfig) {
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings;
    const current = settings.providerInstances ?? {};
    const wanted: Record<string, ProviderInstanceConfig> = {
      [config.instanceId]: {
        ...current[config.instanceId],
        driver: ProviderDriverKind.make("paddock"),
        enabled: true,
        config: { enabled: true, harness: config.harness },
      },
    };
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
    const defaultSelection = settings.defaultModelSelection;
    const needsDefault = !defaultSelection || defaultSelection.instanceId !== config.instanceId;
    // Commit messages, PR text and branch names run on the Paddock instance: the default text
    // generator (Codex) is not on this host, and only built-in drivers are automatic fallbacks.
    const needsTextGeneration =
      settings.textGenerationModelSelection?.instanceId !== config.instanceId;
    if (!changed && !needsDefault && !needsTextGeneration) return;
    yield* settingsService.updateSettings({
      ...(changed ? { providerInstances: { ...current, ...wanted } } : {}),
      ...(needsDefault
        ? { defaultModelSelection: { instanceId: config.instanceId, model: "claude-sonnet" } }
        : {}),
      ...(needsTextGeneration
        ? { textGenerationModelSelection: { instanceId: config.instanceId, model: "claude-haiku" } }
        : {}),
    } as never);
    yield* Effect.logInfo("Paddock provider instance configured", {
      instanceId: config.instanceId,
    });
  },
);

/** Never stops the server: a failed setup is logged and retried on the next start. */
export const runPaddockBootstrapSafely = Effect.suspend(() => {
  const config = paddockBootstrapConfig();
  return config ? ensureProviderInstance(config) : Effect.void;
}).pipe(Effect.catchCause((cause) => Effect.logError("Paddock bootstrap failed", cause)));
