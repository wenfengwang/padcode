import type { SettingsPatch, WorkspacesPatch } from "@t3tools/padcode-api/contract/settings";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createUserSettingsStore,
  DEFAULT_USER_SETTINGS,
  type SettingsAt,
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

function fixture() {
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
    patch: (patch) => {
      const answer = deferred<SettingsAt>();
      saves.push({ patch, answer });
      return answer.promise;
    },
    patchWorkspaces: (patch) => {
      const answer = deferred<SettingsAt>();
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
  const store = createUserSettingsStore({ registry, source, label: "test-user-settings" });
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
