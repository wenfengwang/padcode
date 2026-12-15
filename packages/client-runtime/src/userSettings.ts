import { DEFAULT_SERVER_SETTINGS, type ModelPreferences, ServerSettings } from "@t3tools/contracts";
import {
  applyWorkspacesPatch,
  Settings,
  type SettingsPatch,
  type WorkspacesPatch,
} from "@t3tools/padcode-api/contract/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { UsagePriceSettings } from "./paddockUsage.ts";

/** The user's settings as the Padcode API sent them, and the `/events` cursor they are current as of. */
export interface SettingsAt {
  readonly settings: Settings;
  readonly cursor: number;
}

/**
 * Where the user's settings live: `fetch` reads them, `patch` and `patchWorkspaces` save a change
 * and answer with the result. `subscribe` calls `onLoad` whenever they must be read again (once
 * live, and after lost events) and `onChanged` with each change after that.
 */
export interface UserSettingsSource {
  readonly fetch: () => Promise<SettingsAt>;
  readonly patch: (patch: SettingsPatch) => Promise<SettingsAt>;
  readonly patchWorkspaces: (patch: WorkspacesPatch) => Promise<SettingsAt>;
  readonly subscribe: (listener: {
    readonly onChanged: (changed: SettingsAt) => void;
    readonly onLoad: () => void;
  }) => () => void;
}

/** A device's copy of the settings it last held, so the next start shows them at once. */
export interface UserSettingsCache {
  readonly read: () => { readonly userId: string; readonly settings: Settings } | null;
  readonly write: (userId: string, settings: Settings) => void;
}

const LOAD_RETRY_MS = 5_000;

export const DEFAULT_USER_SETTINGS = Schema.decodeSync(Settings)({});

const USER_SETTING_KEYS = new Set<string>(Object.keys(Settings.fields));
const USER_SERVER_KEYS = Object.keys(ServerSettings.fields).filter((key) =>
  USER_SETTING_KEYS.has(key),
);

/** Whether Padcode keeps a setting for the user on the API, so it follows them to every device. */
export function isUserSettingKey(key: string): boolean {
  return USER_SETTING_KEYS.has(key);
}

function sameValue(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function keepUnchanged(previous: Settings, next: Settings): Settings {
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  if (
    keys.length === Object.keys(before).length &&
    keys.every((key) => sameValue(before[key], after[key]))
  ) {
    return previous;
  }
  return Object.fromEntries(
    keys.map((key) => [key, sameValue(before[key], after[key]) ? before[key] : after[key]]),
  ) as Settings;
}

/**
 * The signed-in user's Padcode settings on one device. A change shows at once and is saved after
 * the changes before it, so the user's last change wins; settings from the API are taken only when
 * newer than what the store holds. Values that did not change keep their identity.
 */
export function createUserSettingsStore(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly source: UserSettingsSource;
  readonly cache?: UserSettingsCache;
  readonly label: string;
}) {
  const { registry, source, cache } = input;
  const cached = cache?.read() ?? null;
  let userId: string | null = cached?.userId ?? null;
  let confirmed = cached?.settings ?? DEFAULT_USER_SETTINGS;
  let confirmedCursor = -1;
  let pending: ReadonlyArray<{ readonly apply: (settings: Settings) => Settings }> = [];
  let saving: Promise<unknown> = Promise.resolve();

  const settingsAtom = Atom.make<Settings>(confirmed).pipe(
    Atom.keepAlive,
    Atom.withLabel(input.label),
  );

  /** Whether this session holds the user's settings from the API, so a change starts from them. */
  const loadedAtom = Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel(`${input.label}:loaded`));

  /** The server settings the UI and every agent's config read: defaults, the user's keys on top. */
  const serverSettingsAtom = Atom.make((get): ServerSettings => {
    const settings = get(settingsAtom) as Record<string, unknown>;
    const previous = Option.getOrNull(get.self<ServerSettings>());
    if (
      previous !== null &&
      USER_SERVER_KEYS.every((key) => (previous as Record<string, unknown>)[key] === settings[key])
    ) {
      return previous;
    }
    return {
      ...DEFAULT_SERVER_SETTINGS,
      ...Object.fromEntries(USER_SERVER_KEYS.map((key) => [key, settings[key]])),
    } as ServerSettings;
  }).pipe(Atom.withLabel(`${input.label}:server`));

  /** The user's model favorites, hidden models and order, which every environment's config carries. */
  const modelPreferencesAtom = Atom.make((get): ModelPreferences => {
    const { favorites, providerModelPreferences } = get(serverSettingsAtom);
    const previous = Option.getOrNull(get.self<ModelPreferences>());
    return previous !== null &&
      previous.favorites === favorites &&
      previous.providerModelPreferences === providerModelPreferences
      ? previous
      : { favorites: favorites ?? [], providerModelPreferences: providerModelPreferences ?? {} };
  }).pipe(Atom.withLabel(`${input.label}:model-preferences`));

  /** The tags whose threads the lists hide, or null when none are hidden. */
  const hiddenThreadTagsAtom = Atom.make((get): ReadonlyArray<string> | null => {
    const settings = get(settingsAtom);
    if (!settings.hideTaggedThreads) return null;
    const tags = settings.hiddenThreadTags.map((tag) => tag.trim()).filter((tag) => tag !== "");
    return tags.length > 0 ? tags : null;
  }).pipe(Atom.withLabel(`${input.label}:hidden-thread-tags`));

  const usagePriceSettingsAtom = Atom.make((get): UsagePriceSettings => {
    const { usagePriceOverrides, usageModelAliases } = get(settingsAtom);
    const previous = Option.getOrNull(get.self<UsagePriceSettings>());
    return previous?.usagePriceOverrides === usagePriceOverrides &&
      previous.usageModelAliases === usageModelAliases
      ? previous
      : { usagePriceOverrides, usageModelAliases };
  }).pipe(Atom.withLabel(`${input.label}:usage-prices`));

  const publish = () => {
    const current = registry.get(settingsAtom);
    const next = keepUnchanged(
      current,
      pending.reduce((settings, { apply }) => apply(settings), confirmed),
    );
    if (next !== current) registry.set(settingsAtom, next);
  };

  const adopt = ({ settings, cursor }: SettingsAt) => {
    registry.set(loadedAtom, true);
    if (cursor <= confirmedCursor) return;
    confirmed = settings;
    confirmedCursor = cursor;
    if (userId !== null) cache?.write(userId, settings);
    publish();
  };

  const read = (): Settings => registry.get(settingsAtom);

  const whenLoaded = (): Promise<void> =>
    registry.get(loadedAtom)
      ? Promise.resolve()
      : new Promise((resolve) => {
          const unsubscribe = registry.subscribe(loadedAtom, (loaded) => {
            if (!loaded) return;
            unsubscribe();
            resolve();
          });
        });

  /** Loads the user's settings and keeps them current until stopped. */
  const start = (nextUserId: string): (() => void) => {
    if (userId !== nextUserId) {
      userId = nextUserId;
      confirmed = DEFAULT_USER_SETTINGS;
      confirmedCursor = -1;
      pending = [];
      registry.set(loadedAtom, false);
      publish();
    }
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      clearTimeout(retry);
      source.fetch().then(
        (loaded) => {
          if (!stopped) adopt(loaded);
        },
        () => {
          // @effect-diagnostics-next-line globalTimers:off - Plain async code outside an Effect runtime.
          if (!stopped) retry = setTimeout(load, LOAD_RETRY_MS);
        },
      );
    };
    const unsubscribe = source.subscribe({ onChanged: adopt, onLoad: load });
    return () => {
      stopped = true;
      clearTimeout(retry);
      unsubscribe();
    };
  };

  const save = async (
    apply: (settings: Settings) => Settings,
    write: () => Promise<SettingsAt>,
  ): Promise<void> => {
    const entry = { apply };
    pending = [...pending, entry];
    publish();
    const saved = saving.then(write);
    saving = saved.catch(() => undefined);
    try {
      adopt(await saved);
    } finally {
      pending = pending.filter((candidate) => candidate !== entry);
      publish();
    }
  };

  /** Shows the change at once and saves it; rejects, dropping the change, when the save fails. */
  const update = (patch: SettingsPatch): Promise<void> =>
    save(
      (settings) => ({ ...settings, ...patch }) as Settings,
      () => source.patch(patch),
    );

  /** Changes workspace records the same way; the API merges each change field by field. */
  const updateWorkspaces = (patch: WorkspacesPatch): Promise<void> =>
    save(
      (settings) => ({ ...settings, workspaces: applyWorkspacesPatch(settings.workspaces, patch) }),
      () => source.patchWorkspaces(patch),
    );

  return {
    settingsAtom,
    loadedAtom,
    serverSettingsAtom,
    modelPreferencesAtom,
    hiddenThreadTagsAtom,
    usagePriceSettingsAtom,
    read,
    whenLoaded,
    start,
    update,
    updateWorkspaces,
    __saved: (): Promise<unknown> => saving,
    __reset: () => {
      userId = null;
      confirmed = DEFAULT_USER_SETTINGS;
      confirmedCursor = -1;
      pending = [];
      saving = Promise.resolve();
      registry.set(loadedAtom, false);
      publish();
    },
    __seed: (patch: SettingsPatch) => {
      confirmed = { ...confirmed, ...patch } as Settings;
      registry.set(loadedAtom, true);
      publish();
    },
  };
}

export type UserSettingsStore = ReturnType<typeof createUserSettingsStore>;
