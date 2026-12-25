import { hiddenRoutineNotices } from "@t3tools/client-runtime/routine-notices";
import { createUserSettingsStore } from "@t3tools/client-runtime/user-settings";
import type { SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import { Atom } from "effect/reactivity";

import { fetchSettings, patchSettings, patchWorkspaces } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "./atom-registry";

const store = createUserSettingsStore({
  registry: appAtomRegistry,
  source: {
    fetch: () => fetchSettings(),
    patch: (patch, signal) => patchSettings(patch, signal),
    patchWorkspaces: (patch, signal) => patchWorkspaces(patch, signal),
    subscribe: ({ onChanged, onLoad }) =>
      subscribePadcodeEvents({
        onEvent: (event, cursor) => {
          if (event.type === "settings.changed") onChanged({ settings: event.settings, cursor });
        },
        onLoad,
      }),
  },
  label: "mobile-user-settings",
});

export const {
  loadedAtom: userSettingsLoadedAtom,
  serverSettingsAtom: userServerSettingsAtom,
  modelPreferencesAtom: userModelPreferencesAtom,
  hiddenThreadTagsAtom: userHiddenThreadTagsAtom,
  usagePriceSettingsAtom: userUsagePriceSettingsAtom,
  start: startUserSettingsSync,
  clear: clearUserSettings,
  updateWorkspaces: updateUserWorkspaces,
} = store;

/** Shows the change at once and saves it; false when the save failed and the change was dropped. */
export function updateUserSettings(patch: SettingsPatch): Promise<boolean> {
  return store.update(patch).then(
    () => true,
    () => false,
  );
}

export const userRoutineNoticeSettingsAtom = Atom.make((get) => {
  const settings = get(store.settingsAtom);
  return {
    showSandboxSleepWakeNotices: settings.showSandboxSleepWakeNotices,
    showSandboxRestartNotices: settings.showSandboxRestartNotices,
    showRuntimeUpgradeNotices: settings.showRuntimeUpgradeNotices,
  };
}).pipe(Atom.withLabel("mobile-user-routine-notice-settings"));

export const userHiddenRoutineNoticesAtom = Atom.make((get) =>
  hiddenRoutineNotices(get(store.settingsAtom)),
).pipe(Atom.withLabel("mobile-user-hidden-routine-notices"));

export const userSpeechLanguageAtom = Atom.make((get) => get(store.settingsAtom).speechLanguage);
export const userSpeechCustomWordsAtom = Atom.make(
  (get) => get(store.settingsAtom).speechCustomWords,
);

export const userSnoozePresetsAtom = Atom.make((get) => get(store.settingsAtom).snoozePresets).pipe(
  Atom.withLabel("mobile-user-snooze-presets"),
);

export const userAutoSettleOnMergeAtom = Atom.make(
  (get) => get(store.settingsAtom).sidebarAutoSettleOnMerge,
).pipe(Atom.withLabel("mobile-user-auto-settle-on-merge"));

export const userAutoSettleAfterDaysAtom = Atom.make(
  (get) => get(store.settingsAtom).sidebarAutoSettleAfterDays,
).pipe(Atom.withLabel("mobile-user-auto-settle-after-days"));

export const userWorkspaceRecordsAtom = Atom.make((get) => get(store.settingsAtom).workspaces).pipe(
  Atom.withLabel("mobile-user-workspace-records"),
);
