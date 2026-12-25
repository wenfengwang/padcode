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

/**
 * The model settings every environment's config takes from the user: the model new threads start
 * on, and the picker's favorites, hidden models and order.
 */
export type UserModelPreferences = ModelPreferences & Pick<ServerSettings, "defaultModelSelection">;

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

/** A device's copy of the settings it last held, so the next start for that user shows them at once. */
export interface UserSettingsCache {
  readonly read: () => { readonly userId: string; readonly settings: Settings } | null;
  readonly write: (userId: string, settings: Settings) => void;
  readonly clear: () => void;
}

const LOAD_RETRY_MS = 5_000;
const SAVE_TIMEOUT_MS = 20_000;
const TEST_USER_ID = "test";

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
 * newer than what the store holds. Values that did not change keep their identity. Everything a
 * signed-in user's settings touch belongs to one session, which signing out or another user ends.
 */
export function createUserSettingsStore(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly source: UserSettingsSource;
  readonly cache?: UserSettingsCache;
  readonly label: string;
}) {
  const { registry, source, cache } = input;

  interface Change {
    readonly keys: ReadonlyArray<string>;
    readonly apply: (settings: Settings) => Settings;
  }

  interface Session {
    readonly userId: string | null;
    confirmed: Settings;
    cursor: number;
    known: boolean;
    loaded: boolean;
    changes: ReadonlyArray<Change>;
    saving: Promise<unknown>;
    queued: number;
    failed: ReadonlyArray<{ readonly keys: ReadonlySet<string>; readonly through: number }>;
    controller: AbortController | null;
  }

  interface State {
    readonly known: boolean;
    readonly loaded: boolean;
    readonly confirmed: Settings;
    readonly shown: Settings;
    readonly pendingKeys: ReadonlyArray<string>;
  }

  const emptySession = (userId: string | null): Session => ({
    userId,
    confirmed: DEFAULT_USER_SETTINGS,
    cursor: -1,
    known: false,
    loaded: false,
    changes: [],
    saving: Promise.resolve(),
    queued: 0,
    failed: [],
    controller: null,
  });

  const sessionFor = (userId: string | null): Session => {
    const next = emptySession(userId);
    const cached = userId === null ? null : (cache?.read() ?? null);
    if (cached?.userId === userId) {
      next.confirmed = cached.settings;
      next.known = true;
    }
    return next;
  };

  let session = sessionFor(null);

  const stateAtom = Atom.make<State>({
    known: false,
    loaded: false,
    confirmed: session.confirmed,
    shown: session.confirmed,
    pendingKeys: [],
  }).pipe(Atom.keepAlive, Atom.withLabel(`${input.label}:state`));

  const settingsAtom = Atom.make((get) => get(stateAtom).shown).pipe(
    Atom.keepAlive,
    Atom.withLabel(input.label),
  );

  /** The settings as the API last confirmed them, without this device's unsaved changes. */
  const confirmedAtom = Atom.make((get) => get(stateAtom).confirmed).pipe(
    Atom.withLabel(`${input.label}:confirmed`),
  );

  /** The keys of the settings this device has changes not yet saved for, sorted. */
  const pendingKeysAtom = Atom.make((get) => get(stateAtom).pendingKeys).pipe(
    Atom.withLabel(`${input.label}:pending-keys`),
  );

  /** Whether this session holds the user's settings from the API, so a change starts from them. */
  const loadedAtom = Atom.make((get) => get(stateAtom).loaded).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${input.label}:loaded`),
  );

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
   * The user's default model, model favorites, hidden models and order, which every environment's
   * config carries; null until a signed-in user's settings are known.
   */
  const modelPreferencesAtom = Atom.make((get): UserModelPreferences | null => {
    if (!get(stateAtom).known) return null;
    const { defaultModelSelection, favorites, providerModelPreferences } = get(serverSettingsAtom);
    const previous = Option.getOrNull(get.self<UserModelPreferences | null>());
    return previous !== null &&
      previous.defaultModelSelection === defaultModelSelection &&
      previous.favorites === favorites &&
      previous.providerModelPreferences === providerModelPreferences
      ? previous
      : {
          defaultModelSelection,
          favorites: favorites ?? [],
          providerModelPreferences: providerModelPreferences ?? {},
        };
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
    const current = registry.get(stateAtom);
    const shown = keepUnchanged(
      current.shown,
      session.changes.reduce((settings, { apply }) => apply(settings), session.confirmed),
    );
    const keys = [...new Set(session.changes.flatMap((change) => change.keys))].sort();
    const pendingKeys =
      keys.length === current.pendingKeys.length &&
      keys.every((key, index) => key === current.pendingKeys[index])
        ? current.pendingKeys
        : keys;
    const next: State = {
      known: session.known,
      loaded: session.loaded,
      confirmed: session.confirmed,
      shown,
      pendingKeys,
    };
    if (
      next.known !== current.known ||
      next.loaded !== current.loaded ||
      next.confirmed !== current.confirmed ||
      next.shown !== current.shown ||
      next.pendingKeys !== current.pendingKeys
    ) {
      registry.set(stateAtom, next);
    }
  };

  const adopt = (owner: Session, { settings, cursor }: SettingsAt) => {
    if (owner !== session || owner.userId === null) return;
    owner.loaded = true;
    owner.known = true;
    if (cursor > owner.cursor) {
      owner.confirmed = keepUnchanged(owner.confirmed, settings);
      owner.cursor = cursor;
      if (owner.userId !== null) cache?.write(owner.userId, settings);
    }
    publish();
  };

  const begin = (userId: string | null) => {
    session.controller?.abort();
    session = sessionFor(userId);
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

  /** Shows the user's settings, from this device's copy when it has one, before anything loads. */
  const open = (userId: string) => {
    if (session.userId !== userId) begin(userId);
  };

  /** Loads the user's settings and keeps them current until stopped. */
  const start = (userId: string): (() => void) => {
    open(userId);
    const owner = session;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      clearTimeout(retry);
      source.fetch().then(
        (loaded) => {
          if (!stopped) adopt(owner, loaded);
        },
        () => {
          // @effect-diagnostics-next-line globalTimers:off - Plain async code outside an Effect runtime.
          if (!stopped && owner === session) retry = setTimeout(load, LOAD_RETRY_MS);
        },
      );
    };
    const unsubscribe = source.subscribe({
      onChanged: (changed) => adopt(owner, changed),
      onLoad: load,
    });
    return () => {
      stopped = true;
      clearTimeout(retry);
      unsubscribe();
    };
  };

  /** Ends the signed-in user's session: their settings, cached copy and waiting saves go. */
  const clear = () => {
    cache?.clear();
    begin(null);
  };

  const save = async (
    change: Change,
    write: (signal: AbortSignal) => Promise<SettingsAt>,
  ): Promise<void> => {
    const owner = session;
    if (owner.userId === null) throw new Error("No one is signed in.");
    const order = (owner.queued += 1);
    owner.changes = [...owner.changes, change];
    publish();
    const blocked = () =>
      owner.failed.some(
        (earlier) => order <= earlier.through && change.keys.some((key) => earlier.keys.has(key)),
      );
    const fail = () => {
      owner.failed = [...owner.failed, { keys: new Set(change.keys), through: owner.queued }];
    };
    const saved = owner.saving.then(() => {
      if (owner !== session) throw new Error("The signed-in user changed.");
      if (blocked()) {
        fail();
        throw new Error("An earlier change to this setting could not be saved.");
      }
      const controller = new AbortController();
      owner.controller = controller;
      // @effect-diagnostics-next-line globalTimers:off - Plain async code outside an Effect runtime.
      const timeout = setTimeout(
        () => controller.abort(new Error("Saving the setting took too long.")),
        SAVE_TIMEOUT_MS,
      );
      return write(controller.signal)
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) fail();
          throw cause;
        })
        .finally(() => {
          clearTimeout(timeout);
          owner.controller = null;
        });
    });
    owner.saving = saved.catch(() => undefined);
    try {
      adopt(owner, await saved);
    } finally {
      if (owner === session) {
        owner.changes = owner.changes.filter((candidate) => candidate !== change);
        if (owner.changes.length === 0) owner.failed = [];
        publish();
      }
    }
  };

  /**
   * Shows the change at once and saves it; rejects, dropping the change, when the save fails. A
   * save the API refused also drops the changes to the same settings queued behind it, which may
   * build on it; one that only took too long does not, as the API may have taken it.
   */
  const update = (patch: SettingsPatch): Promise<void> => {
    const dictionary = patch.speechCustomWords === undefined ? undefined : read().speechCustomWords;
    return save(
      { keys: Object.keys(patch), apply: (settings) => ({ ...settings, ...patch }) as Settings },
      (signal) => {
        // The API replaces the entire dictionary. Never send an edit based on a superseded list.
        if (dictionary && !sameValue(dictionary, session.confirmed.speechCustomWords)) {
          return Promise.reject(new Error("The dictionary changed on another device."));
        }
        return source.patch(patch, signal);
      },
    );
  };

  /** Changes workspace records the same way; the API merges each change field by field. */
  const updateWorkspaces = (patch: WorkspacesPatch): Promise<void> =>
    save(
      {
        keys: ["workspaces"],
        apply: (settings) => ({
          ...settings,
          workspaces: applyWorkspacesPatch(settings.workspaces, patch),
        }),
      },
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
    open,
    start,
    update,
    updateWorkspaces,
    clear,
    __saved: (): Promise<unknown> => session.saving,
    __reset: () => {
      session.controller?.abort();
      session = emptySession(TEST_USER_ID);
      publish();
    },
    __seed: (patch: SettingsPatch) => {
      if (session.userId === null) session = emptySession(TEST_USER_ID);
      session.confirmed = { ...session.confirmed, ...patch } as Settings;
      session.known = true;
      session.loaded = true;
      publish();
    },
  };
}

export type UserSettingsStore = ReturnType<typeof createUserSettingsStore>;
