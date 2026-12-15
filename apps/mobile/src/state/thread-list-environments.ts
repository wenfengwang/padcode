import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ServerConfig,
  ServerProvider,
} from "@t3tools/contracts";
import type { AgentCapabilities } from "@t3tools/client-runtime/agents/capabilities";
import { paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { Atom } from "effect/reactivity";

export type ThreadListProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "iconDriverKind" | "enabled" | "displayName" | "accentColor" | "iconUrl"
>;

type SnoozePresets = ServerConfig["settings"]["snoozePresets"];

const harnessProviders = new Map<string, ReadonlyArray<ThreadListProvider>>();

function harnessThreadListProviders(harnesses: string): ReadonlyArray<ThreadListProvider> {
  const cached = harnessProviders.get(harnesses);
  if (cached !== undefined) return cached;
  const providers = (harnesses === "" ? [] : harnesses.split(",")).map((harness) =>
    paddockProvider({ harness, models: [], live: null, checkedAt: new Date(0).toISOString() }),
  );
  harnessProviders.set(harnesses, providers);
  return providers;
}

export function createThreadListEnvironmentsAtom(
  agentIdsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>,
  agentHarnessesAtom: (environmentId: EnvironmentId) => Atom.Atom<string>,
  agentCapabilitiesAtom: (environmentId: EnvironmentId) => Atom.Atom<AgentCapabilities | null>,
  snoozePresetsAtom: Atom.Atom<SnoozePresets>,
) {
  return Atom.make((get) => {
    const agentIds = get(agentIdsAtom);
    const snoozePresets = get(snoozePresetsAtom);
    return {
      providersByEnvironmentId: new Map(
        [...agentIds].map(
          (environmentId) =>
            [
              environmentId,
              harnessThreadListProviders(get(agentHarnessesAtom(environmentId))),
            ] as const,
        ),
      ),
      machineByEnvironmentId: new Map<EnvironmentId, EnvironmentMachineKind>(
        [...agentIds].map((environmentId) => [environmentId, "cloud"]),
      ),
      settlementEnvironmentIds: agentIds,
      snoozeEnvironmentIds: agentIds,
      pinningEnvironmentIds: agentIds,
      autoSettleOptOutEnvironmentIds: new Set(
        [...agentIds].filter(
          (environmentId) => get(agentCapabilitiesAtom(environmentId))?.threadAutoSettleOptOut,
        ),
      ),
      pinReorderEnvironmentIds: agentIds,
      activeReorderEnvironmentIds: agentIds,
      titleRegenerationEnvironmentIds: agentIds,
      snoozePresetsByEnvironmentId: new Map(
        [...agentIds].map((environmentId) => [environmentId, snoozePresets]),
      ),
    };
  }).pipe(Atom.withLabel("thread-list-environments"));
}
