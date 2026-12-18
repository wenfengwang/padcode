import { OrchestrationV2RoutineNotice, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import type { Settings } from "@t3tools/padcode-api/contract/settings";

/** The user's settings that show each kind of routine notice; every kind is hidden by default. */
export type RoutineNoticeSettings = Pick<
  Settings,
  "showSandboxSleepWakeNotices" | "showSandboxRestartNotices" | "showRuntimeUpgradeNotices"
>;

const SETTING_OF = {
  sandbox_sleep_wake: "showSandboxSleepWakeNotices",
  sandbox_restart: "showSandboxRestartNotices",
  runtime_upgrade: "showRuntimeUpgradeNotices",
} as const satisfies Record<OrchestrationV2RoutineNotice, keyof RoutineNoticeSettings>;

const hiddenSets = new Map<string, ReadonlySet<OrchestrationV2RoutineNotice>>();

/** The kinds of routine notice the settings hide. Equal settings give the same set. */
export function hiddenRoutineNotices(
  settings: RoutineNoticeSettings,
): ReadonlySet<OrchestrationV2RoutineNotice> {
  const hidden = OrchestrationV2RoutineNotice.literals.filter(
    (kind) => !settings[SETTING_OF[kind]],
  );
  const key = hidden.join(",");
  let set = hiddenSets.get(key);
  if (set === undefined) {
    set = new Set(hidden);
    hiddenSets.set(key, set);
  }
  return set;
}

/**
 * Whether a timeline leaves the item out: only a routine notice of a hidden kind. Every other item
 * always shows, the notices that need the user among them.
 */
export function routineNoticeHidden(
  item: OrchestrationV2TurnItem,
  hidden: ReadonlySet<OrchestrationV2RoutineNotice>,
): boolean {
  return item.type === "system_notice" && item.routine !== undefined && hidden.has(item.routine);
}
