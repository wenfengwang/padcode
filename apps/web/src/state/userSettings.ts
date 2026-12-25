import type { KeybindingRule } from "@t3tools/contracts";
import { Settings } from "@t3tools/padcode-api/contract/settings";
import { createUserSettingsStore } from "@t3tools/client-runtime/user-settings";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { fetchSettings, patchSettings, patchWorkspaces } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "../rpc/atomRegistry";

export { isUserSettingKey } from "@t3tools/client-runtime/user-settings";

const CACHE_KEY = "padcode:user-settings";

const decodeSettings = Schema.decodeUnknownSync(Settings);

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
  cache: {
    read: () => {
      try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw) as {
          readonly userId?: unknown;
          readonly settings?: unknown;
        };
        return typeof parsed.userId === "string"
          ? { userId: parsed.userId, settings: decodeSettings(parsed.settings) }
          : null;
      } catch {
        return null;
      }
    },
    write: (userId, settings) => {
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ userId, settings }));
      } catch {}
    },
    clear: () => {
      try {
        localStorage.removeItem(CACHE_KEY);
      } catch {}
    },
  },
  label: "web-user-settings",
});

export const {
  loadedAtom: userSettingsLoadedAtom,
  confirmedAtom: userConfirmedSettingsAtom,
  pendingKeysAtom: userPendingSettingKeysAtom,
  serverSettingsAtom: userServerSettingsAtom,
  modelPreferencesAtom: userModelPreferencesAtom,
  hiddenThreadTagsAtom: userHiddenThreadTagsAtom,
  usagePriceSettingsAtom: userUsagePriceSettingsAtom,
  read: readUserSettings,
  whenLoaded: whenUserSettingsLoaded,
  open: openUserSettings,
  start: startUserSettingsSync,
  clear: clearUserSettings,
  updateWorkspaces: updateUserWorkspaces,
  update: updateUserSettings,
  __reset: __resetUserSettingsForTests,
  __saved: __userSettingsSavedForTests,
  __seed: __setUserSettingsForTests,
} = store;

export const userWorkspaceRecordsAtom = Atom.make((get) => get(store.settingsAtom).workspaces).pipe(
  Atom.withLabel("web-user-workspace-records"),
);

const userKeybindingRulesAtom = Atom.make((get) => get(store.settingsAtom).keybindings).pipe(
  Atom.withLabel("web-user-keybinding-rules"),
);

export const userKeybindingsAtom = Atom.make((get) =>
  mergeWithDefaultKeybindings(
    compileResolvedKeybindingsConfig(get(userKeybindingRulesAtom) as ReadonlyArray<KeybindingRule>),
  ),
).pipe(Atom.withLabel("web-user-keybindings"));

export function subscribeUserSettings(listener: () => void): () => void {
  return appAtomRegistry.subscribe(store.settingsAtom, listener);
}
