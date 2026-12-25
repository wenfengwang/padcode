import {
  ClientSettingsSchema,
  DEFAULT_SNOOZE_PRESETS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import type { Settings } from "@t3tools/padcode-api/contract/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { startDefaultThemeAdoption } from "~/hooks/useDefaultTheme";
import { readThemeHalves, refreshTheme, setTheme } from "~/hooks/useTheme";
import {
  __resetUserSettingsForTests,
  __setUserSettingsForTests,
  isUserSettingKey,
} from "~/state/userSettings";
import { THEME_HALVES_STORAGE_KEY } from "~/themePalette";
import { render } from "../../../test/render";
import { useSettingsRestore } from "./SettingsPanels";

const state = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  patch: null as Partial<UnifiedSettings> | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.settings ?? DEFAULT_UNIFIED_SETTINGS,
    )) as never,
  useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
    state.patch = patch;
    state.settings = { ...(state.settings ?? DEFAULT_UNIFIED_SETTINGS), ...patch };
    for (const listener of state.listeners) listener();
  }) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({ dialogs: { confirm: async () => true } })) as never,
}));

function RestoreProbe() {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore();
  return (
    <button type="button" onClick={() => void restoreDefaults()}>
      Restore: {changedSettingLabels.join(", ") || "nothing"}
    </button>
  );
}

describe("Restore device defaults", () => {
  it("lists and resets the Appearance rows that have their own reset button", async () => {
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      sidebarRowLayout: { top: ["time", "projectName"], middle: ["title"] },
      threadDetailsOrder: ["git", "branch"],
      fontSmoothing: false,
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect
      .element(screen.getByRole("button", { name: /Sidebar session rows/ }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /Font smoothing/ }))
      .toBeInTheDocument();
    await screen.getByRole("button").click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.settings?.sidebarRowLayout).toEqual({});
    expect(state.settings?.threadDetailsOrder).toEqual([]);
    expect(state.settings?.fontSmoothing).toBe(true);
  });

  it("restores the Padcode settings it lists and sends only keys Padcode saves", async () => {
    setTheme("grove");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      notificationMode: "sound",
      speechLanguage: "fr",
      speechCustomWords: [{ term: "Padcode", aliases: [] }],
      snoozePresets: [{ kind: "after", minutes: 30 }],
      sidebarAutoSettleAfterDays: 14,
      sidebarAutoSettleOnMerge: false,
    } as UnifiedSettings;
    state.patch = null;
    await using screen = await render(<RestoreProbe />);

    expect(screen.getByRole("button").element().textContent).toContain("Transcription language");
    expect(screen.getByRole("button").element().textContent).toContain("Your dictionary");
    await screen.getByRole("button", { name: /Snooze options/ }).click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.patch).toMatchObject({
      defaultTheme: "",
      speechLanguage: "auto",
      speechCustomWords: [],
    });
    expect(state.patch).not.toHaveProperty("speechProjectCustomWords");
    expect(
      Object.keys(state.patch ?? {}).filter(
        (key) => !isUserSettingKey(key) && !Object.hasOwn(ClientSettingsSchema.fields, key),
      ),
    ).toEqual([]);
  });

  it("does not list snooze options that only differ from the defaults in row order", async () => {
    // After 3 PM the Snooze row lists "Today 6 PM" before "In 3 hours" and saves in that order.
    const [oneHour, threeHours, today, ...later] = DEFAULT_SNOOZE_PRESETS;
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      snoozePresets: [oneHour!, today!, threeHours!, ...later],
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
  });

  it("only records the theme it restored when the API confirms it, keeping a mix picked since", async () => {
    setTheme("grove");
    state.settings = DEFAULT_UNIFIED_SETTINGS;
    const stopAdoption = startDefaultThemeAdoption("test");
    try {
      await using screen = await render(<RestoreProbe />);
      await screen.getByRole("button", { name: /Theme/ }).click();
      await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();

      localStorage.setItem(THEME_HALVES_STORAGE_KEY, JSON.stringify({ dark: "ember" }));
      refreshTheme();
      const confirmed: Partial<Settings> = {
        defaultTheme: "",
        defaultThemeSetAt: "2030-01-01T00:00:00.000Z",
      };
      __setUserSettingsForTests(confirmed);

      expect(readThemeHalves()).toEqual({ dark: "ember" });
    } finally {
      stopAdoption();
      __resetUserSettingsForTests();
      localStorage.removeItem(THEME_HALVES_STORAGE_KEY);
      refreshTheme();
    }
  });
});
