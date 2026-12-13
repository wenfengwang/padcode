import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ServerConfig,
  ServerProvider,
} from "@t3tools/contracts";
import { paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { Atom } from "effect/reactivity";

export type ThreadListProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "iconDriverKind" | "enabled" | "displayName" | "accentColor" | "iconUrl"
>;

type SnoozePresets = ServerConfig["settings"]["snoozePresets"];

const harnessProviders = new Map<string, ReadonlyArray<ThreadListProvider>>();

/** The providers of an agent's session harnesses (comma-joined); one array per harness set. */
function harnessThreadListProviders(harnesses: string): ReadonlyArray<ThreadListProvider> {
  const cached = harnessProviders.get(harnesses);
  if (cached !== undefined) return cached;
  const providers = (harnesses === "" ? [] : harnesses.split(",")).map((harness) =>
    paddockProvider({ harness, models: [], live: null, checkedAt: new Date(0).toISOString() }),
  );
  harnessProviders.set(harnesses, providers);
  return providers;
}

/**
 * What the thread lists may offer per environment. Every agent supports the Paddock thread
 * actions (metadata on its sessions), runs in the cloud and lists its sessions' harnesses as
 * providers; auto-settle opt-out and title regeneration have no Paddock source.
 */
export function createThreadListEnvironmentsAtom(
  agentIdsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>,
  agentHarnessesAtom: (environmentId: EnvironmentId) => Atom.Atom<string>,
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
      autoSettleOptOutEnvironmentIds: new Set<EnvironmentId>(),
      pinReorderEnvironmentIds: agentIds,
      activeReorderEnvironmentIds: agentIds,
      titleRegenerationEnvironmentIds: new Set<EnvironmentId>(),
      snoozePresetsByEnvironmentId: new Map(
        [...agentIds].map((environmentId) => [environmentId, snoozePresets]),
      ),
    };
  }).pipe(Atom.withLabel("thread-list-environments"));
}
