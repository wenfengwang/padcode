import {
  type AgentWorkspaces,
  decodeAgentWorkspaces,
} from "@t3tools/client-runtime/paddock-projects";
import type { UsagePriceSettings } from "@t3tools/client-runtime/paddock-usage";
import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "@t3tools/contracts";
import { Settings, type SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import * as Option from "effect/Option";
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

/** Whether this session holds the user's saved settings, so a change starts from them. */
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

export const userUsagePriceSettingsAtom = Atom.make((get): UsagePriceSettings => {
  const { usagePriceOverrides, usageModelAliases } = get(userSettingsAtom);
  const previous = Option.getOrNull(get.self<UsagePriceSettings>());
  return previous?.usagePriceOverrides === usagePriceOverrides &&
    previous.usageModelAliases === usageModelAliases
    ? previous
    : { usagePriceOverrides, usageModelAliases };
}).pipe(Atom.withLabel("mobile-user-usage-prices"));

const USER_SERVER_KEYS = Object.keys(ServerSettings.fields).filter((key) =>
  Object.hasOwn(Settings.fields, key),
);

/** The server settings an agent's config carries: defaults, with the keys Padcode keeps on top. */
export const userServerSettingsAtom = Atom.make((get): ServerSettings => {
  const settings = get(userSettingsAtom) as Record<string, unknown>;
  return {
    ...DEFAULT_SERVER_SETTINGS,
    ...Object.fromEntries(USER_SERVER_KEYS.map((key) => [key, settings[key]])),
  } as ServerSettings;
}).pipe(Atom.withLabel("mobile-user-server-settings"));

export const userSnoozePresetsAtom = Atom.make((get) => get(userSettingsAtom).snoozePresets).pipe(
  Atom.withLabel("mobile-user-snooze-presets"),
);

export const userAutoSettleOnMergeAtom = Atom.make(
  (get) => get(userSettingsAtom).sidebarAutoSettleOnMerge,
).pipe(Atom.withLabel("mobile-user-auto-settle-on-merge"));

export const userAutoSettleAfterDaysAtom = Atom.make(
  (get) => get(userSettingsAtom).sidebarAutoSettleAfterDays,
).pipe(Atom.withLabel("mobile-user-auto-settle-after-days"));

const userWorkspaceRecordsAtom = Atom.make((get) => get(userSettingsAtom).workspaces).pipe(
  Atom.withLabel("mobile-user-workspace-records"),
);

export const userWorkspacesAtom = Atom.make((get): AgentWorkspaces =>
  decodeAgentWorkspaces(get(userWorkspaceRecordsAtom)),
).pipe(Atom.withLabel("mobile-user-workspaces"));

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
