import { DEFAULT_SERVER_SETTINGS, type KeybindingRule, ServerSettings } from "@t3tools/contracts";
import { Settings, type SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import type { UsagePriceSettings } from "@t3tools/client-runtime/paddock-usage";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { fetchSettings, patchSettings, type SettingsAt } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "../rpc/atomRegistry";

const CACHE_KEY = "padcode:user-settings";
const LOAD_RETRY_MS = 5_000;

const decodeSettings = Schema.decodeUnknownSync(Settings);
const DEFAULT_USER_SETTINGS = decodeSettings({});

interface CachedSettings {
  readonly userId: string;
  readonly settings: Settings;
}

function readCache(): CachedSettings | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as { readonly userId?: unknown; readonly settings?: unknown };
    return typeof parsed.userId === "string"
      ? { userId: parsed.userId, settings: decodeSettings(parsed.settings) }
      : null;
  } catch {
    return null;
  }
}

const cached = readCache();
let cacheUserId: string | null = cached?.userId ?? null;
let confirmed = cached?.settings ?? DEFAULT_USER_SETTINGS;
let confirmedCursor = -1;
let pending: ReadonlyArray<{ readonly patch: SettingsPatch }> = [];
let saving: Promise<unknown> = Promise.resolve();
let loaded: Promise<void> | null = null;
let markLoaded: (() => void) | null = null;

const userSettingsAtom = Atom.make<Settings>(confirmed).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-user-settings"),
);

const USER_SETTING_KEYS = new Set<string>(Object.keys(Settings.fields));
const USER_SERVER_KEYS = Object.keys(ServerSettings.fields).filter((key) =>
  USER_SETTING_KEYS.has(key),
);

/** Whether Padcode keeps a setting for the user on the API, so it follows them to every device. */
export function isUserSettingKey(key: string): boolean {
  return USER_SETTING_KEYS.has(key);
}

/** The server settings the UI reads: defaults, with the keys Padcode keeps for the user on top. */
export const userServerSettingsAtom = Atom.make((get): ServerSettings => {
  const settings = get(userSettingsAtom) as Record<string, unknown>;
  return {
    ...DEFAULT_SERVER_SETTINGS,
    ...Object.fromEntries(USER_SERVER_KEYS.map((key) => [key, settings[key]])),
  } as ServerSettings;
}).pipe(Atom.withLabel("web-user-server-settings"));

/** The tags whose threads the lists hide, or null when none are hidden. */
export const userHiddenThreadTagsAtom = Atom.make((get): ReadonlyArray<string> | null => {
  const settings = get(userSettingsAtom);
  if (!settings.hideTaggedThreads) return null;
  const tags = settings.hiddenThreadTags.map((tag) => tag.trim()).filter((tag) => tag !== "");
  return tags.length > 0 ? tags : null;
}).pipe(Atom.withLabel("web-user-hidden-thread-tags"));

export const userUsagePriceSettingsAtom = Atom.make((get): UsagePriceSettings => {
  const { usagePriceOverrides, usageModelAliases } = get(userSettingsAtom);
  const previous = Option.getOrNull(get.self<UsagePriceSettings>());
  return previous?.usagePriceOverrides === usagePriceOverrides &&
    previous.usageModelAliases === usageModelAliases
    ? previous
    : { usagePriceOverrides, usageModelAliases };
}).pipe(Atom.withLabel("web-user-usage-prices"));

export const userWorkspaceRecordsAtom = Atom.make((get) => get(userSettingsAtom).workspaces).pipe(
  Atom.withLabel("web-user-workspace-records"),
);

export const userKeybindingsAtom = Atom.make((get) =>
  mergeWithDefaultKeybindings(
    compileResolvedKeybindingsConfig(
      get(userSettingsAtom).keybindings as ReadonlyArray<KeybindingRule>,
    ),
  ),
).pipe(Atom.withLabel("web-user-keybindings"));

function publish(): void {
  appAtomRegistry.set(
    userSettingsAtom,
    Object.assign({}, confirmed, ...pending.map(({ patch }) => patch)) as Settings,
  );
}

/** Takes settings from the API unless what this session holds is as new or newer. */
function confirm({ settings, cursor }: SettingsAt): void {
  markLoaded?.();
  markLoaded = null;
  if (cursor <= confirmedCursor) return;
  confirmed = settings;
  confirmedCursor = cursor;
  if (cacheUserId !== null) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ userId: cacheUserId, settings }));
    } catch {}
  }
  publish();
}

export function readUserSettings(): Settings {
  return appAtomRegistry.get(userSettingsAtom);
}

export function subscribeUserSettings(listener: () => void): () => void {
  return appAtomRegistry.subscribe(userSettingsAtom, listener);
}

/** Resolves once this session holds the user's settings from the API. */
export function whenUserSettingsLoaded(): Promise<void> {
  loaded ??= new Promise((resolve) => {
    markLoaded = resolve;
  });
  return loaded;
}

/** Loads the signed-in user's settings and keeps them current from `/events` until stopped. */
export function startUserSettingsSync(userId: string): () => void {
  if (cacheUserId !== userId) {
    cacheUserId = userId;
    confirmed = DEFAULT_USER_SETTINGS;
    confirmedCursor = -1;
    pending = [];
    publish();
  }
  if (markLoaded === null) loaded = null;
  void whenUserSettingsLoaded();
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const load = () => {
    clearTimeout(retry);
    fetchSettings().then(
      (settings) => {
        if (!stopped) confirm(settings);
      },
      () => {
        if (!stopped) retry = setTimeout(load, LOAD_RETRY_MS);
      },
    );
  };
  const unsubscribe = subscribePadcodeEvents({
    onEvent: (event, cursor) => {
      if (event.type === "settings.changed") confirm({ settings: event.settings, cursor });
    },
    onLoad: load,
  });
  return () => {
    stopped = true;
    clearTimeout(retry);
    unsubscribe();
  };
}

/**
 * Shows the change at once and saves it after the saves before it, so the last change wins;
 * rejects (and drops the change) when the save fails.
 */
export async function updateUserSettings(patch: SettingsPatch): Promise<void> {
  const entry = { patch };
  pending = [...pending, entry];
  publish();
  const save = saving.then(() => patchSettings(patch));
  saving = save.catch(() => undefined);
  try {
    confirm(await save);
  } finally {
    pending = pending.filter((candidate) => candidate !== entry);
    publish();
  }
}

export function __resetUserSettingsForTests(): void {
  cacheUserId = null;
  confirmed = DEFAULT_USER_SETTINGS;
  confirmedCursor = -1;
  pending = [];
  saving = Promise.resolve();
  publish();
}

export function __userSettingsSavedForTests(): Promise<unknown> {
  return saving;
}

export function __setUserSettingsForTests(patch: SettingsPatch): void {
  confirmed = { ...confirmed, ...patch };
  loaded = Promise.resolve();
  markLoaded = null;
  publish();
}
