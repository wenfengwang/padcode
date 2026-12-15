import { Settings, type SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import type { SettingsAt } from "../padcodeApi";
import type { PadcodeEventsListener } from "../padcodeEvents";

const api = vi.hoisted(() => ({
  fetch: null as unknown as () => Promise<SettingsAt>,
  patch: null as unknown as (patch: SettingsPatch) => Promise<SettingsAt>,
  listener: null as PadcodeEventsListener | null,
}));
vi.mock(import("../padcodeApi"), async (original) => ({
  ...(await original()),
  fetchSettings: () => api.fetch(),
  patchSettings: (patch: SettingsPatch) => api.patch(patch),
}));
vi.mock(import("../padcodeEvents"), () => ({
  subscribePadcodeEvents: (listener: PadcodeEventsListener) => {
    api.listener = listener;
    return () => {
      api.listener = null;
    };
  },
}));

import { toastManager } from "../components/ui/toast";
import {
  __resetUserSettingsForTests,
  __userSettingsSavedForTests,
  readUserSettings,
  startUserSettingsSync,
  subscribeUserSettings,
} from "../state/userSettings";
import { THEME_APPEARANCE_MODE_STORAGE_KEY } from "../themePalette";
import {
  chooseAppearanceMode,
  chooseTheme,
  expectOwnThemeDefaults,
  startDefaultThemeAdoption,
} from "./useDefaultTheme";
import { pickSavedSettings, updateSettings } from "./useSettings";
import { getThemeSnapshot, refreshTheme, setAppearanceMode, setTheme } from "./useTheme";

const decode = Schema.decodeUnknownSync(Settings);
const THEME_STORAGE_KEY = "t3code:theme";

interface Save {
  readonly patch: SettingsPatch;
  readonly resolve: (settings: SettingsAt) => void;
  readonly reject: (error: Error) => void;
}

async function device(initial: Partial<Settings>) {
  const storage = new Map<string, string>([[THEME_APPEARANCE_MODE_STORAGE_KEY, "light"]]);
  const themeWrites: string[] = [];
  vi.stubGlobal("window", {
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key === THEME_STORAGE_KEY || key === THEME_APPEARANCE_MODE_STORAGE_KEY) {
          themeWrites.push(`${key}=${value}`);
        }
        storage.set(key, value);
      },
      removeItem: (key: string) => storage.delete(key),
    },
  });
  refreshTheme();
  __resetUserSettingsForTests();

  let settings = decode(initial);
  let cursor = 1;
  let setTimes = 0;
  const sent: Save[] = [];
  const waiting: Array<(save: Save) => void> = [];
  let sends = 0;
  const loaded = Promise.resolve({ settings, cursor });
  api.fetch = () => loaded;
  api.patch = (patch) =>
    new Promise<SettingsAt>((resolve, reject) => {
      sends += 1;
      if ("defaultThemeSetAt" in patch || "defaultAppearanceSetAt" in patch) {
        reject(new Error("The API sets defaultThemeSetAt and defaultAppearanceSetAt."));
        return;
      }
      const save = { patch, resolve, reject };
      const take = waiting.shift();
      if (take) take(save);
      else sent.push(save);
    });

  const apply = (patch: SettingsPatch): SettingsAt => {
    setTimes += 1;
    const setAt = `2021-01-01T00:00:${String(setTimes).padStart(2, "0")}.000Z`;
    settings = decode({
      ...settings,
      ...patch,
      ...("defaultTheme" in patch ? { defaultThemeSetAt: setAt } : {}),
      ...("defaultAppearance" in patch ? { defaultAppearanceSetAt: setAt } : {}),
    });
    cursor += 1;
    return { settings, cursor };
  };

  const stopSync = startUserSettingsSync("user_1");
  api.listener?.onLoad?.();
  await loaded;
  const stopAdoption = startDefaultThemeAdoption("user_1");
  const shown: string[] = [];
  const stopWatching = subscribeUserSettings(() => {
    const { defaultTheme, defaultAppearance } = readUserSettings();
    shown.push(`${defaultTheme}/${defaultAppearance}`);
  });

  return {
    next: () =>
      new Promise<Save>((take) => {
        const save = sent.shift();
        if (save) take(save);
        else waiting.push(take);
      }),
    sends: () => sends,
    themeWrites,
    shown,
    commit: (save: Save) => apply(save.patch),
    elsewhere: apply,
    settled: () => __userSettingsSavedForTests(),
    deliver: (at: SettingsAt) =>
      api.listener?.onEvent?.({ type: "settings.changed", settings: at.settings }, at.cursor),
    [Symbol.dispose]: () => {
      stopWatching();
      stopAdoption();
      stopSync();
      vi.unstubAllGlobals();
    },
  };
}

const look = () => {
  const { theme, appearanceMode } = getThemeSnapshot();
  return { theme, appearanceMode };
};

describe("theme defaults over a real settings store", () => {
  it("keeps quick theme and mode picks while saves and their events land out of order", async () => {
    using toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    using synced = await device({
      defaultTheme: "ocean",
      defaultThemeSetAt: "2020-01-01T00:00:00.000Z",
    });
    expect(look().theme).toBe("ocean");

    chooseTheme("grove");
    chooseAppearanceMode("dark");
    const picked = synced.themeWrites.length;
    const shownBefore = synced.shown.length;
    const themeSave = await synced.next();
    expect(synced.sends()).toBe(1);
    const afterTheme = synced.commit(themeSave);
    themeSave.resolve(afterTheme);
    const modeSave = await synced.next();
    const afterMode = synced.commit(modeSave);
    modeSave.resolve(afterMode);
    await synced.settled();
    synced.deliver(afterTheme);
    synced.deliver(afterMode);

    expect(synced.themeWrites.slice(picked)).toEqual([]);
    expect(synced.shown.slice(shownBefore).filter((shown) => shown !== "grove/dark")).toEqual([]);
    expect(look()).toEqual({ theme: "grove", appearanceMode: "dark" });
    expect(toast).not.toHaveBeenCalled();
  });

  it("keeps a pick whose save failed instead of returning to the older default", async () => {
    using _toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    using synced = await device({
      defaultTheme: "ocean",
      defaultThemeSetAt: "2020-01-01T00:00:00.000Z",
    });

    chooseTheme("grove");
    const picked = synced.themeWrites.length;
    (await synced.next()).reject(new Error("offline"));
    await synced.settled();

    expect(readUserSettings().defaultTheme).toBe("ocean");
    expect(synced.themeWrites.slice(picked)).toEqual([]);
    expect(look().theme).toBe("grove");
  });

  it("restores theme and mode in one save that an earlier pick's late event does not undo", async () => {
    using synced = await device({
      defaultTheme: "grove",
      defaultThemeSetAt: "2020-01-01T00:00:00.000Z",
      defaultAppearance: "dark",
      defaultAppearanceSetAt: "2020-01-01T00:00:00.000Z",
    });
    expect(look()).toEqual({ theme: "grove", appearanceMode: "dark" });

    chooseTheme("ocean");
    setTheme("system");
    setAppearanceMode("system");
    expectOwnThemeDefaults({ defaultTheme: "", defaultAppearance: "system" });
    updateSettings(
      pickSavedSettings({
        chatWidth: "comfortable",
        defaultTheme: "",
        defaultAppearance: "system",
      }),
    );
    const restored = synced.themeWrites.length;
    const shownBefore = synced.shown.length;
    const pickSave = await synced.next();
    const afterPick = synced.commit(pickSave);
    pickSave.resolve(afterPick);
    const restoreSave = await synced.next();
    expect(restoreSave.patch).toMatchObject({ defaultTheme: "", defaultAppearance: "system" });
    const afterRestore = synced.commit(restoreSave);
    restoreSave.resolve(afterRestore);
    await synced.settled();
    synced.deliver(afterPick);
    synced.deliver(afterRestore);

    expect(synced.themeWrites.slice(restored)).toEqual([]);
    expect(synced.shown.slice(shownBefore).filter((shown) => shown !== "/system")).toEqual([]);
    expect(look()).toEqual({ theme: "system", appearanceMode: "system" });
  });

  it("keeps a second pick whose save failed after the first one saved", async () => {
    using _toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    using synced = await device({
      defaultTheme: "ocean",
      defaultThemeSetAt: "2020-01-01T00:00:00.000Z",
    });

    chooseTheme("grove");
    chooseTheme("ember");
    const picked = synced.themeWrites.length;
    const groveSave = await synced.next();
    groveSave.resolve(synced.commit(groveSave));
    (await synced.next()).reject(new Error("offline"));
    await synced.settled();

    expect(synced.themeWrites.slice(picked)).toEqual([]);
    expect(look().theme).toBe("ember");
  });

  it("does not apply again a pick whose save timed out here but landed on the API", async () => {
    using _toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    using synced = await device({
      defaultTheme: "ocean",
      defaultThemeSetAt: "2020-01-01T00:00:00.000Z",
    });

    chooseTheme("grove");
    const picked = synced.themeWrites.length;
    const pickSave = await synced.next();
    const landed = synced.commit(pickSave);
    pickSave.reject(new Error("Saving the setting took too long."));
    await synced.settled();
    synced.deliver(landed);

    expect(synced.themeWrites.slice(picked)).toEqual([]);
    expect(look().theme).toBe("grove");
  });

  it("takes another device's later pick that lands before this device's own answer", async () => {
    using synced = await device({
      defaultTheme: "ocean",
      defaultThemeSetAt: "2020-01-01T00:00:00.000Z",
    });

    chooseTheme("grove");
    const pickSave = await synced.next();
    const afterPick = synced.commit(pickSave);
    synced.deliver(synced.elsewhere({ defaultTheme: "ember" }));
    expect(look().theme).toBe("grove");
    pickSave.resolve(afterPick);
    await synced.settled();

    expect(look().theme).toBe("ember");
  });
});
