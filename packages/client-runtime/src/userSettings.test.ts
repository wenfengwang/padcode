import type { SettingsPatch, WorkspacesPatch } from "@t3tools/padcode-api/contract/settings";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createUserSettingsStore,
  DEFAULT_USER_SETTINGS,
  parseSettingsCursor,
  type SettingsAt,
  type UserSettingsCache,
  type UserSettingsSource,
} from "./userSettings.ts";

function deferred<A>() {
  let resolve!: (value: A) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<A>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fixture(options?: { readonly abortable?: boolean; readonly cache?: UserSettingsCache }) {
  const registry = AtomRegistry.make();
  const loads: Array<ReturnType<typeof deferred<SettingsAt>>> = [];
  const saves: Array<{
    readonly patch: SettingsPatch | WorkspacesPatch;
    readonly answer: ReturnType<typeof deferred<SettingsAt>>;
  }> = [];
  let listener: Parameters<UserSettingsSource["subscribe"]>[0] | null = null;
  const source: UserSettingsSource = {
    fetch: () => {
      const load = deferred<SettingsAt>();
      loads.push(load);
      return load.promise;
    },
    patch: (patch, signal) => {
      const answer = deferred<SettingsAt>();
      if (options?.abortable !== false) {
        signal.addEventListener("abort", () => answer.reject(signal.reason));
      }
      saves.push({ patch, answer });
      return answer.promise;
    },
    patchWorkspaces: (patch, signal) => {
      const answer = deferred<SettingsAt>();
      signal.addEventListener("abort", () => answer.reject(signal.reason));
      saves.push({ patch, answer });
      return answer.promise;
    },
    subscribe: (next) => {
      listener = next;
      next.onLoad();
      return () => {
        listener = null;
      };
    },
  };
  const store = createUserSettingsStore({
    registry,
    source,
    ...(options?.cache ? { cache: options.cache } : {}),
    label: "test-user-settings",
  });
  return {
    registry,
    store,
    loads,
    saves,
    changed: (changed: SettingsAt) => listener?.onChanged(changed),
  };
}

const favorite = (model: string) => ({ provider: "claude-code", model });
const favorites = (...models: string[]) => ({
  ...DEFAULT_USER_SETTINGS,
  favorites: models.map(favorite),
});

describe("user settings store", () => {
  it("is loaded once the API answers, and resumes callers waiting before then", async () => {
    const { registry, store, loads } = fixture();
    const waiting = store.whenLoaded();
    store.start("user_1");
    expect(registry.get(store.loadedAtom)).toBe(false);
    loads[0]!.resolve({ settings: favorites("opus"), cursor: 1 });
    await waiting;
    expect(registry.get(store.loadedAtom)).toBe(true);
    expect(store.read().favorites).toEqual([favorite("opus")]);
  });

  it("resumes a caller waiting across a switch to another user", async () => {
    const { store, loads } = fixture();
    const waiting = store.whenLoaded();
    const stop = store.start("user_1");
    stop();
    store.start("user_2");
    loads[1]!.resolve({ settings: DEFAULT_USER_SETTINGS, cursor: 1 });
    await waiting;
  });

  it("keeps a change still saving when an earlier change's event arrives", async () => {
    const { store, loads, saves, changed } = fixture();
    store.start("user_1");
    loads[0]!.resolve({ settings: favorites(), cursor: 1 });
    await store.whenLoaded();

    const first = store.update({ favorites: [favorite("opus")] });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    const second = store.update({ favorites: [favorite("opus"), favorite("sonnet")] });

    changed({ settings: favorites("opus"), cursor: 2 });
    expect(store.read().favorites).toEqual([favorite("opus"), favorite("sonnet")]);

    saves[0]!.answer.resolve({ settings: favorites("opus"), cursor: 2 });
    await first;
    await vi.waitFor(() => expect(saves).toHaveLength(2));
    saves[1]!.answer.resolve({ settings: favorites("opus", "sonnet"), cursor: 3 });
    await second;
    expect(store.read().favorites).toEqual([favorite("opus"), favorite("sonnet")]);
  });

  it("does not replace a dictionary that changed on another device while an edit waited to save", async () => {
    const { store, saves, changed } = fixture();
    store.start("user_1");
    changed({ settings: DEFAULT_USER_SETTINGS, cursor: 1 });
    const language = store.update({ speechLanguage: "fr" });
    const edit = store.update({ speechCustomWords: [{ term: "Local", aliases: [] }] });
    const remote = [{ term: "Remote", aliases: [] }];
    changed({ settings: { ...DEFAULT_USER_SETTINGS, speechCustomWords: remote }, cursor: 3 });
    await Promise.resolve();
    saves[0]!.answer.resolve({
      settings: { ...DEFAULT_USER_SETTINGS, speechLanguage: "fr" },
      cursor: 2,
    });
    await language;
    await Promise.resolve();
    expect(saves).toHaveLength(1);
    await expect(edit).rejects.toThrow();
    expect(store.read().speechCustomWords).toEqual(remote);
  });

  it("drops only the change whose save failed", async () => {
    const { store, loads, saves } = fixture();
    store.start("user_1");
    loads[0]!.resolve({ settings: favorites(), cursor: 1 });
    await store.whenLoaded();

    const first = store.update({ favorites: [favorite("opus")] });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    const second = store.update({ hideTaggedThreads: true });
    saves[0]!.answer.reject(new Error("offline"));
    await expect(first).rejects.toThrow("offline");
    expect(store.read().favorites).toEqual([]);
    expect(store.read().hideTaggedThreads).toBe(true);

    await vi.waitFor(() => expect(saves).toHaveLength(2));
    saves[1]!.answer.resolve({
      settings: { ...DEFAULT_USER_SETTINGS, hideTaggedThreads: true },
      cursor: 2,
    });
    await second;
    expect(store.read().favorites).toEqual([]);
  });

  it("ignores settings older than the ones it holds", async () => {
    const { store, loads, changed } = fixture();
    store.start("user_1");
    changed({ settings: favorites("opus"), cursor: 5 });
    loads[0]!.resolve({ settings: favorites(), cursor: 4 });
    await store.whenLoaded();
    expect(store.read().favorites).toEqual([favorite("opus")]);
  });

  it("keeps the server settings and unchanged values when an unrelated key changes", async () => {
    const { registry, store, loads, changed } = fixture();
    store.start("user_1");
    loads[0]!.resolve({ settings: favorites("opus"), cursor: 1 });
    await store.whenLoaded();
    const server = registry.get(store.serverSettingsAtom);
    const before = store.read().favorites;

    changed({
      settings: { ...favorites("opus"), wordWrap: !DEFAULT_USER_SETTINGS.wordWrap },
      cursor: 2,
    });
    expect(store.read().favorites).toBe(before);
    expect(registry.get(store.serverSettingsAtom)).toBe(server);

    changed({ settings: favorites("opus", "sonnet"), cursor: 3 });
    expect(registry.get(store.serverSettingsAtom).favorites).toEqual([
      favorite("opus"),
      favorite("sonnet"),
    ]);
  });
  it("drops the changes queued behind a failed save", async () => {
    const { store, loads, saves } = fixture();
    store.start("user_1");
    loads[0]!.resolve({ settings: favorites(), cursor: 1 });
    await store.whenLoaded();

    const first = store.update({ favorites: [favorite("opus")] });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    const second = store.update({ favorites: [favorite("opus"), favorite("sonnet")] });
    saves[0]!.answer.reject(new Error("offline"));
    await expect(first).rejects.toThrow("offline");
    await expect(second).rejects.toThrow();
    expect(saves).toHaveLength(1);
    expect(store.read().favorites).toEqual([]);

    const third = store.update({ favorites: [favorite("haiku")] });
    await vi.waitFor(() => expect(saves).toHaveLength(2));
    saves[1]!.answer.resolve({ settings: favorites("haiku"), cursor: 2 });
    await third;
    expect(store.read().favorites).toEqual([favorite("haiku")]);
  });

  it("gives up on a save that takes too long, so later saves still go out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, loads, saves } = fixture();
      store.start("user_1");
      loads[0]!.resolve({ settings: favorites(), cursor: 1 });
      await store.whenLoaded();

      const stuck = store.update({ hideTaggedThreads: true });
      await vi.waitFor(() => expect(saves).toHaveLength(1));
      const next = store.update({ favorites: [favorite("opus")] });
      const gaveUp = expect(stuck).rejects.toThrow("took too long");
      await vi.advanceTimersByTimeAsync(20_000);
      await gaveUp;
      await vi.waitFor(() => expect(saves).toHaveLength(2));
      saves[1]!.answer.resolve({ settings: favorites("opus"), cursor: 2 });
      await next;
      expect(store.read().favorites).toEqual([favorite("opus")]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives every environment the user's default model along with favorites, hidden models and order", async () => {
    const { registry, store, loads, saves } = fixture();
    const unmount = registry.mount(store.modelPreferencesAtom);
    store.start("user_1");
    const defaultModelSelection = { instanceId: "claude-code", model: "claude-opus-5-5" };
    const settings = { ...favorites("opus"), defaultModelSelection };
    loads[0]!.resolve({ settings, cursor: 1 });
    await store.whenLoaded();
    const preferences = registry.get(store.modelPreferencesAtom);
    expect(preferences).toEqual({
      defaultModelSelection,
      favorites: [favorite("opus")],
      providerModelPreferences: {},
    });

    const saving = store.update({ hideTaggedThreads: true });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    saves[0]!.answer.resolve({ settings: { ...settings, hideTaggedThreads: true }, cursor: 2 });
    await saving;
    expect(registry.get(store.modelPreferencesAtom)).toBe(preferences);

    void store.update({ defaultModelSelection: null });
    expect(registry.get(store.modelPreferencesAtom)?.defaultModelSelection).toBeNull();
    unmount();
  });

  it("forgets the user's settings on sign-out, saves still waiting included", async () => {
    const { registry, store, loads, saves } = fixture();
    store.start("user_1");
    loads[0]!.resolve({ settings: favorites("opus"), cursor: 3 });
    await store.whenLoaded();
    expect(registry.get(store.modelPreferencesAtom)?.favorites).toEqual([favorite("opus")]);

    const late = store.update({ favorites: [favorite("opus"), favorite("sonnet")] });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    store.clear();
    expect(store.read().favorites).toEqual([]);
    expect(registry.get(store.loadedAtom)).toBe(false);
    expect(registry.get(store.modelPreferencesAtom)).toBeNull();

    await expect(late).rejects.toThrow();
    store.start("user_2");
    expect(store.read().favorites).toEqual([]);
    loads[1]!.resolve({ settings: favorites("haiku"), cursor: 1 });
    await store.whenLoaded();
    expect(store.read().favorites).toEqual([favorite("haiku")]);
  });

  it("keeps the confirmed settings and the keys still saving apart from what it shows", async () => {
    const { registry, store, loads, saves } = fixture();
    store.start("user_1");
    loads[0]!.resolve({ settings: favorites(), cursor: 1 });
    await store.whenLoaded();

    const saved = store.update({ favorites: [favorite("opus")] });
    expect(store.read().favorites).toEqual([favorite("opus")]);
    expect(registry.get(store.confirmedAtom).favorites).toEqual([]);
    expect(registry.get(store.pendingKeysAtom)).toEqual(["favorites"]);
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    saves[0]!.answer.resolve({ settings: favorites("opus"), cursor: 2 });
    await saved;
    expect(registry.get(store.confirmedAtom).favorites).toEqual([favorite("opus")]);
    expect(registry.get(store.pendingKeysAtom)).toEqual([]);
  });

  it("still sends the changes queued behind a save that only took too long", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, loads, saves } = fixture();
      store.start("user_1");
      loads[0]!.resolve({ settings: favorites(), cursor: 1 });
      await store.whenLoaded();

      const stuck = store.update({ favorites: [favorite("opus")] });
      await vi.waitFor(() => expect(saves).toHaveLength(1));
      const next = store.update({ favorites: [favorite("opus"), favorite("sonnet")] });
      const gaveUp = expect(stuck).rejects.toThrow("took too long");
      await vi.advanceTimersByTimeAsync(20_000);
      await gaveUp;
      await vi.waitFor(() => expect(saves).toHaveLength(2));
      saves[1]!.answer.resolve({ settings: favorites("opus", "sonnet"), cursor: 2 });
      await next;
      expect(store.read().favorites).toEqual([favorite("opus"), favorite("sonnet")]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops every queued change that shares a setting with a dropped one", async () => {
    const { store, loads, saves } = fixture();
    store.start("user_1");
    loads[0]!.resolve({ settings: favorites(), cursor: 1 });
    await store.whenLoaded();

    const first = store.update({ favorites: [favorite("opus")] });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    const both = store.update({ favorites: [favorite("opus")], hideTaggedThreads: true });
    const tags = store.update({ hideTaggedThreads: true, hiddenThreadTags: ["wip"] });
    saves[0]!.answer.reject(new Error("refused"));
    await expect(first).rejects.toThrow("refused");
    await expect(both).rejects.toThrow("earlier change");
    await expect(tags).rejects.toThrow("earlier change");
    expect(saves).toHaveLength(1);
  });

  it("lets a save from before sign-out block nothing for the next user", async () => {
    const { store, loads, saves } = fixture();
    store.start("user_1");
    loads[0]!.resolve({ settings: favorites(), cursor: 1 });
    await store.whenLoaded();
    const old = store.update({ favorites: [favorite("opus")] });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    store.clear();
    await expect(old).rejects.toThrow();

    store.start("user_1");
    loads[1]!.resolve({ settings: favorites(), cursor: 1 });
    await store.whenLoaded();
    const first = store.update({ favorites: [favorite("sonnet")] });
    await vi.waitFor(() => expect(saves).toHaveLength(2));
    saves[1]!.answer.resolve({ settings: favorites("sonnet"), cursor: 2 });
    await first;
    expect(store.read().favorites).toEqual([favorite("sonnet")]);
  });

  it("ignores a load that lands after sign-out", async () => {
    const { registry, store, loads } = fixture();
    store.start("user_1");
    store.clear();
    loads[0]!.resolve({ settings: favorites("opus"), cursor: 1 });
    await loads[0]!.promise;
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(store.read().favorites).toEqual([]);
    expect(registry.get(store.loadedAtom)).toBe(false);
    expect(registry.get(store.modelPreferencesAtom)).toBeNull();
  });

  it("has no model preferences until the user's settings are known", async () => {
    const { registry, store, loads } = fixture();
    store.start("user_1");
    expect(registry.get(store.modelPreferencesAtom)).toBeNull();
    loads[0]!.resolve({ settings: favorites("opus"), cursor: 1 });
    await store.whenLoaded();
    expect(registry.get(store.modelPreferencesAtom)?.favorites).toEqual([favorite("opus")]);
  });

  it("keeps a refusal from before sign-out away from the next user's saves", async () => {
    const { store, loads, saves } = fixture({ abortable: false });
    store.start("user_1");
    loads[0]!.resolve({ settings: favorites(), cursor: 1 });
    await store.whenLoaded();
    const old = store.update({ favorites: [favorite("opus")] });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    store.clear();

    store.start("user_2");
    loads[1]!.resolve({ settings: favorites(), cursor: 1 });
    await store.whenLoaded();
    const first = store.update({ favorites: [favorite("sonnet")] });
    const second = store.update({ favorites: [favorite("sonnet"), favorite("haiku")] });
    saves[0]!.answer.reject(new Error("refused"));
    await expect(old).rejects.toThrow("refused");
    await vi.waitFor(() => expect(saves).toHaveLength(2));
    saves[1]!.answer.resolve({ settings: favorites("sonnet"), cursor: 2 });
    await first;
    await vi.waitFor(() => expect(saves).toHaveLength(3));
    saves[2]!.answer.resolve({ settings: favorites("sonnet", "haiku"), cursor: 3 });
    await second;
    expect(store.read().favorites).toEqual([favorite("sonnet"), favorite("haiku")]);
  });

  it("shows this device's copy only for the user it belongs to, and forgets it on sign-out", async () => {
    let stored: {
      readonly userId: string;
      readonly settings: typeof DEFAULT_USER_SETTINGS;
    } | null = { userId: "user_1", settings: favorites("opus") };
    const cache: UserSettingsCache = {
      read: () => stored,
      write: (userId, settings) => {
        stored = { userId, settings };
      },
      clear: () => {
        stored = null;
      },
    };
    const { registry, store, loads } = fixture({ cache });
    store.open("user_2");
    expect(store.read().favorites).toEqual([]);
    expect(registry.get(store.modelPreferencesAtom)).toBeNull();

    store.open("user_1");
    expect(store.read().favorites).toEqual([favorite("opus")]);
    expect(registry.get(store.modelPreferencesAtom)?.favorites).toEqual([favorite("opus")]);

    store.start("user_1");
    store.clear();
    expect(stored).toBeNull();
    loads[0]!.resolve({ settings: favorites("sonnet"), cursor: 1 });
    await loads[0]!.promise;
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(stored).toBeNull();
    expect(store.read().favorites).toEqual([]);
  });

  it("saves nothing while no one is signed in", async () => {
    const { store, saves } = fixture();
    await expect(store.update({ favorites: [favorite("opus")] })).rejects.toThrow("No one");
    expect(saves).toHaveLength(0);
  });

  it("shows a workspace change over the other records at once and sends only that change", async () => {
    const { store, loads, saves } = fixture();
    const app = "agt_1:/home/user/workspace/app";
    const web = "agt_1:/home/user/workspace/web";
    store.start("user_1");
    loads[0]!.resolve({
      settings: {
        ...DEFAULT_USER_SETTINGS,
        workspaces: {
          [app]: { title: "App", pinnedAt: "2026-12-15T10:00:00.000Z" },
          [web]: { title: "Web" },
        },
      },
      cursor: 1,
    });
    await store.whenLoaded();
    const saved = store.updateWorkspaces({ [app]: { title: "Renamed", pinnedAt: null } });
    expect(store.read().workspaces).toEqual({
      [app]: { title: "Renamed" },
      [web]: { title: "Web" },
    });
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]!.patch).toEqual({ [app]: { title: "Renamed", pinnedAt: null } });
    const fromServer = { [app]: { title: "Renamed" }, [web]: { title: "Web 2" } };
    saves[0]!.answer.resolve({
      settings: { ...DEFAULT_USER_SETTINGS, workspaces: fromServer },
      cursor: 2,
    });
    await saved;
    expect(store.read().workspaces).toEqual(fromServer);
  });
});

describe("parseSettingsCursor", () => {
  it("reads a non-negative integer and nothing else", () => {
    expect(parseSettingsCursor("42")).toBe(42);
    expect(parseSettingsCursor("0")).toBe(0);
    expect(parseSettingsCursor(null)).toBeNull();
    expect(parseSettingsCursor("")).toBeNull();
    expect(parseSettingsCursor("-1")).toBeNull();
    expect(parseSettingsCursor("4.5")).toBeNull();
    expect(parseSettingsCursor("abc")).toBeNull();
  });
});
