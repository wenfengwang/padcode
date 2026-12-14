import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { Settings, type SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { fetchSettings, patchSettings } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "./atom-registry";

const LOAD_RETRY_MS = 5_000;

const DEFAULT_USER_SETTINGS = Schema.decodeSync(Settings)({});

let revision = 0;

/** The signed-in user's Padcode settings, shared by all their devices. */
const userSettingsAtom = Atom.make<Settings>(DEFAULT_USER_SETTINGS).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-user-settings"),
);

/** Whether the user's settings came from the API, so a change starts from their saved values. */
export const userSettingsLoadedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-user-settings-loaded"),
);

/** The tags whose threads the lists hide, or null when none are hidden. */
export const userHiddenThreadTagsAtom = Atom.make((get): ReadonlyArray<string> | null => {
  const settings = get(userSettingsAtom);
  if (!settings.hideTaggedThreads) return null;
  const tags = settings.hiddenThreadTags.map((tag) => tag.trim()).filter((tag) => tag !== "");
  return tags.length > 0 ? tags : null;
}).pipe(Atom.withLabel("mobile-user-hidden-thread-tags"));

/** Server settings for an agent's config: defaults, with the user's model choices on top. */
export const userModelSettingsAtom = Atom.make((get): ServerSettings => {
  const settings = get(userSettingsAtom);
  return {
    ...DEFAULT_SERVER_SETTINGS,
    defaultModelSelection: settings.defaultModelSelection,
    favorites: settings.favorites,
    providerModelPreferences: settings.providerModelPreferences,
  } as ServerSettings;
}).pipe(Atom.withLabel("mobile-user-model-settings"));

export const userSnoozePresetsAtom = Atom.make((get) => get(userSettingsAtom).snoozePresets).pipe(
  Atom.withLabel("mobile-user-snooze-presets"),
);

function publish(settings: Settings): void {
  appAtomRegistry.set(userSettingsAtom, settings);
}

/** Shows the change at once and saves it; puts the saved settings back when the save fails. */
export async function updateUserSettings(patch: SettingsPatch): Promise<boolean> {
  const before = appAtomRegistry.get(userSettingsAtom);
  publish({ ...before, ...patch } as Settings);
  revision += 1;
  const saveRevision = revision;
  try {
    const saved = await patchSettings(patch);
    if (revision === saveRevision) publish(saved);
    return true;
  } catch {
    if (revision === saveRevision) publish(before);
    return false;
  }
}

export function readUserModelSettings(): ServerSettings {
  return appAtomRegistry.get(userModelSettingsAtom);
}

/** Loads the signed-in user's settings and keeps them current from `/events` until stopped. */
export function startUserSettingsSync(): () => void {
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const load = () => {
    clearTimeout(retry);
    const loadRevision = revision;
    fetchSettings().then(
      (settings) => {
        if (stopped || revision !== loadRevision) return;
        publish(settings);
        appAtomRegistry.set(userSettingsLoadedAtom, true);
      },
      () => {
        if (!stopped) retry = setTimeout(load, LOAD_RETRY_MS);
      },
    );
  };
  const unsubscribe = subscribePadcodeEvents({
    onEvent: (event) => {
      if (event.type !== "settings.changed") return;
      revision += 1;
      publish(event.settings);
      appAtomRegistry.set(userSettingsLoadedAtom, true);
    },
    onLoad: load,
  });
  return () => {
    stopped = true;
    clearTimeout(retry);
    unsubscribe();
    publish(DEFAULT_USER_SETTINGS);
    appAtomRegistry.set(userSettingsLoadedAtom, false);
  };
}
