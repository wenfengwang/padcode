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
 * and answer with the result, giving up when `signal` aborts. `subscribe` calls `onLoad` whenever
 * they must be read again (once live, and after lost events) and `onChanged` with each change
 * after that.
 */
export interface UserSettingsSource {
  readonly fetch: () => Promise<SettingsAt>;
  readonly patch: (patch: SettingsPatch, signal: AbortSignal) => Promise<SettingsAt>;
  readonly patchWorkspaces: (patch: WorkspacesPatch, signal: AbortSignal) => Promise<SettingsAt>;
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
const SAVE_TIMEOUT_MS = 20_000;

export const DEFAULT_USER_SETTINGS = Schema.decodeSync(Settings)({});

const USER_SETTING_KEYS = new Set<string>(Object.keys(Settings.fields));
const USER_SERVER_KEYS = Object.keys(ServerSettings.fields).filter((key) =>
  USER_SETTING_KEYS.has(key),
);

/** The `/events` cursor a `/settings` answer carries, or null when it carries none. */
export function parseSettingsCursor(header: string | null): number | null {
  if (header === null || !/^\d+$/.test(header)) return null;
  const cursor = Number(header);
  return Number.isSafeInteger(cursor) ? cursor : null;
}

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
  let pending: ReadonlyArray<{
    readonly keys: ReadonlyArray<string>;
    readonly apply: (settings: Settings) => Settings;
  }> = [];
  let saving: Promise<unknown> = Promise.resolve();
  let queued = 0;
  let failed: ReadonlyArray<{ readonly keys: ReadonlySet<string>; readonly through: number }> = [];
  let session = 0;

  const settingsAtom = Atom.make<Settings>(confirmed).pipe(
    Atom.keepAlive,
    Atom.withLabel(input.label),
  );

  /** The settings as the API last confirmed them, without this device's unsaved changes. */
  const confirmedAtom = Atom.make<Settings>(confirmed).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${input.label}:confirmed`),
  );

  /** The keys of the settings this device has a save in flight for, sorted. */
  const pendingKeysAtom = Atom.make<ReadonlyArray<string>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${input.label}:pending-keys`),
  );

  const signedInAtom = Atom.make(userId !== null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${input.label}:signed-in`),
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

  /**
   * The user's model favorites, hidden models and order, which every environment's config carries;
   * null while no one is signed in.
   */
  const modelPreferencesAtom = Atom.make((get): ModelPreferences | null => {
    if (!get(signedInAtom)) return null;
    const { favorites, providerModelPreferences } = get(serverSettingsAtom);
    const previous = Option.getOrNull(get.self<ModelPreferences | null>());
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
    const keys = [...new Set(pending.flatMap((entry) => entry.keys))].sort();
    const pendingKeys = registry.get(pendingKeysAtom);
    if (
      keys.length !== pendingKeys.length ||
      keys.some((key, index) => key !== pendingKeys[index])
    ) {
      registry.set(pendingKeysAtom, keys);
    }
  };

  const adopt = ({ settings, cursor }: SettingsAt) => {
    registry.set(loadedAtom, true);
    if (cursor <= confirmedCursor) return;
    confirmed = keepUnchanged(confirmed, settings);
    confirmedCursor = cursor;
    registry.set(confirmedAtom, confirmed);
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

  const forget = (nextUserId: string | null) => {
    session += 1;
    userId = nextUserId;
    confirmed = DEFAULT_USER_SETTINGS;
    confirmedCursor = -1;
    pending = [];
    saving = Promise.resolve();
    queued = 0;
    failed = [];
    registry.set(confirmedAtom, confirmed);
    registry.set(signedInAtom, nextUserId !== null);
    registry.set(loadedAtom, false);
    publish();
  };

  /** Loads the user's settings and keeps them current until stopped. */
  const start = (nextUserId: string): (() => void) => {
    if (userId !== nextUserId) forget(nextUserId);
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
    keys: ReadonlyArray<string>,
    apply: (settings: Settings) => Settings,
    write: (signal: AbortSignal) => Promise<SettingsAt>,
  ): Promise<void> => {
    const entry = { keys, apply };
    const order = (queued += 1);
    const owner = session;
    pending = [...pending, entry];
    publish();
    const saved = saving.then(() => {
      if (owner !== session) throw new Error("The signed-in user changed.");
      if (
        failed.some(
          (earlier) => order <= earlier.through && keys.some((key) => earlier.keys.has(key)),
        )
      ) {
        throw new Error("An earlier change to this setting could not be saved.");
      }
      const controller = new AbortController();
      // @effect-diagnostics-next-line globalTimers:off - Plain async code outside an Effect runtime.
      const timeout = setTimeout(
        () => controller.abort(new Error("Saving the setting took too long.")),
        SAVE_TIMEOUT_MS,
      );
      return write(controller.signal)
        .finally(() => clearTimeout(timeout))
        .catch((cause: unknown) => {
          failed = [...failed, { keys: new Set(keys), through: queued }];
          throw cause;
        });
    });
    saving = saved.catch(() => undefined);
    try {
      const answer = await saved;
      if (owner === session) adopt(answer);
    } finally {
      if (owner === session) {
        pending = pending.filter((candidate) => candidate !== entry);
        if (pending.length === 0) failed = [];
        publish();
      }
    }
  };

  /**
   * Shows the change at once and saves it; rejects, dropping the change, when the save fails. A
   * failed save also drops the changes to the same settings queued behind it, which may build on it.
   */
  const update = (patch: SettingsPatch): Promise<void> =>
    save(
      Object.keys(patch),
      (settings) => ({ ...settings, ...patch }) as Settings,
      (signal) => source.patch(patch, signal),
    );

  /** Changes workspace records the same way; the API merges each change field by field. */
  const updateWorkspaces = (patch: WorkspacesPatch): Promise<void> =>
    save(
      ["workspaces"],
      (settings) => ({ ...settings, workspaces: applyWorkspacesPatch(settings.workspaces, patch) }),
      (signal) => source.patchWorkspaces(patch, signal),
    );

  return {
    settingsAtom,
    confirmedAtom,
    pendingKeysAtom,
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
    /** Drops the signed-out user's settings, saves still waiting included. */
    clear: () => forget(null),
    __saved: (): Promise<unknown> => saving,
    __reset: () => forget(null),
    __seed: (patch: SettingsPatch) => {
      confirmed = { ...confirmed, ...patch } as Settings;
      registry.set(confirmedAtom, confirmed);
      registry.set(signedInAtom, true);
      registry.set(loadedAtom, true);
      publish();
    },
  };
}

export type UserSettingsStore = ReturnType<typeof createUserSettingsStore>;
