import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ServerConfig,
  ServerProvider,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

export type ThreadListProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "iconDriverKind" | "enabled" | "displayName" | "accentColor" | "iconUrl"
>;

type SnoozePresets = ServerConfig["settings"]["snoozePresets"];

/**
 * What the thread lists may offer per environment. Every agent supports the Paddock thread
 * actions (metadata on its sessions); providers, machine kinds, auto-settle opt-out and title
 * regeneration have no Paddock source.
 */
export function createThreadListEnvironmentsAtom(
  agentIdsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>,
  snoozePresetsAtom: Atom.Atom<SnoozePresets>,
) {
  return Atom.make((get) => {
    const agentIds = get(agentIdsAtom);
    const snoozePresets = get(snoozePresetsAtom);
    return {
      providersByEnvironmentId: new Map<EnvironmentId, ReadonlyArray<ThreadListProvider>>(),
      machineByEnvironmentId: new Map<EnvironmentId, EnvironmentMachineKind>(),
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
