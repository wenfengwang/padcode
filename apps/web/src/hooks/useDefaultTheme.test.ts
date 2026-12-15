import { DEFAULT_USER_SETTINGS as DEFAULT_SETTINGS } from "@t3tools/client-runtime/user-settings";
import type { Settings } from "@t3tools/padcode-api/contract/settings";
import { describe, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  settings: null as unknown as import("effect/reactivity").Atom.Writable<Settings>,
  pending: null as unknown as import("effect/reactivity").Atom.Writable<ReadonlyArray<string>>,
  updateSettings: vi.fn(),
}));
vi.mock(import("../state/userSettings"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_USER_SETTINGS } = await import("@t3tools/client-runtime/user-settings");
  server.settings = Atom.make<Settings>(DEFAULT_USER_SETTINGS);
  server.pending = Atom.make<ReadonlyArray<string>>([]);
  return {
    ...(await original()),
    userConfirmedSettingsAtom: server.settings,
    userPendingSettingKeysAtom: server.pending,
  };
});
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const nightfall = {
    id: "nightfall",
    name: "Nightfall",
    appearance: "dark",
    canvas: "#1a1b26",
    accent: "#7aa2f7",
  } as const;
  return { themeServerEnvironmentThemesAtom: Atom.make([nightfall]) } as never;
});
vi.mock(import("./useSettings"), () => ({ updateSettings: server.updateSettings }) as never);

import { appAtomRegistry } from "../rpc/atomRegistry";
import { THEME_APPEARANCE_MODE_STORAGE_KEY } from "../themePalette";
import {
  chooseTheme,
  isNewerDefault,
  keepLocalTheme,
  startDefaultThemeAdoption,
  themeSetsOwnMode,
} from "./useDefaultTheme";
import { getThemeSnapshot, refreshTheme, setAppearanceMode, setTheme } from "./useTheme";

it.each([
  { setAt: "", chosenAt: null, newer: false },
  { setAt: "2026-08-28T00:00:00.000Z", chosenAt: null, newer: true },
  { setAt: "2026-08-29T00:00:00.000Z", chosenAt: "2026-08-28T00:00:00.000Z", newer: true },
  { setAt: "2026-08-28T00:00:00.000Z", chosenAt: "2026-08-28T00:00:00.000Z", newer: false },
  { setAt: "2026-08-27T00:00:00.000Z", chosenAt: "2026-08-28T00:00:00.000Z", newer: false },
])(
  "adopts a default set at $setAt over a choice from $chosenAt: $newer",
  ({ setAt, chosenAt, newer }) => {
    expect(isNewerDefault(setAt, chosenAt)).toBe(newer);
  },
);

it("lets a theme set its own mode only when no mode was set with it or after it", () => {
  const theme = "2026-11-13T10:00:00.000Z";
  const set = (defaultAppearance: string, defaultAppearanceSetAt: string) =>
    themeSetsOwnMode({ defaultThemeSetAt: theme, defaultAppearance, defaultAppearanceSetAt });
  expect(set("", "")).toBe(true);
  expect(set("dark", "2026-11-13T09:00:00.000Z")).toBe(true);
  expect(set("dark", theme)).toBe(false);
  expect(set("light", "2026-11-13T11:00:00.000Z")).toBe(false);
});

describe("adopting both defaults together", () => {
  const stubWindowStorage = (
    setItem?: (store: Map<string, string>, key: string, value: string) => void,
  ) => {
    const store = new Map<string, string>([[THEME_APPEARANCE_MODE_STORAGE_KEY, "light"]]);
    vi.stubGlobal("window", {
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) =>
          setItem ? setItem(store, key, value) : store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    refreshTheme();
  };

  const adopt = (
    defaults: Pick<
      Settings,
      "defaultTheme" | "defaultThemeSetAt" | "defaultAppearance" | "defaultAppearanceSetAt"
    >,
  ) => {
    stubWindowStorage();
    appAtomRegistry.set(server.settings, { ...DEFAULT_SETTINGS, ...defaults });
    const stop = startDefaultThemeAdoption("user_1");
    try {
      const { theme, appearanceMode } = getThemeSnapshot();
      return { theme, appearanceMode };
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  };

  it.each([
    {
      name: "a newer single-appearance theme keeps its mode",
      defaultTheme: "nightfall",
      defaultAppearance: "light" as const,
      defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
      expected: { theme: "nightfall", appearanceMode: "dark" },
    },
    {
      name: "the stock theme takes the mode set with it",
      defaultTheme: "",
      defaultAppearance: "dark" as const,
      defaultAppearanceSetAt: "2026-11-13T10:00:00.000Z",
      expected: { theme: "dark", appearanceMode: "dark" },
    },
  ])("$name", ({ expected, name: _name, ...defaults }) => {
    expect(adopt({ ...defaults, defaultThemeSetAt: "2026-11-13T10:00:00.000Z" })).toEqual(expected);
  });

  it("applies the same theme set again on another device in full", () => {
    stubWindowStorage();
    const first = {
      ...DEFAULT_SETTINGS,
      defaultTheme: "nightfall",
      defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
    };
    appAtomRegistry.set(server.settings, first);
    const stop = startDefaultThemeAdoption("user_1");
    try {
      setAppearanceMode("light");
      appAtomRegistry.set(server.settings, {
        ...first,
        defaultThemeSetAt: "2026-11-13T11:00:00.000Z",
      });
      const { theme, appearanceMode } = getThemeSnapshot();
      expect({ theme, appearanceMode }).toEqual({ theme: "nightfall", appearanceMode: "dark" });
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("saves a picked theme as the user's default without adopting it again here", () => {
    stubWindowStorage();
    appAtomRegistry.set(server.settings, DEFAULT_SETTINGS);
    const stop = startDefaultThemeAdoption("user_1");
    try {
      expect(chooseTheme("nightfall")).toBe(true);
      const saved = server.updateSettings.mock.lastCall?.[0];
      expect(saved).toEqual({ defaultTheme: "nightfall" });
      appAtomRegistry.set(server.settings, {
        ...DEFAULT_SETTINGS,
        ...saved,
        defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
      });
      const { theme, appearanceMode } = getThemeSnapshot();
      expect({ theme, appearanceMode }).toEqual({ theme: "nightfall", appearanceMode: "light" });
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("keeps this device's own theme over the defaults it knew of until a newer one is set", () => {
    stubWindowStorage();
    const known = {
      ...DEFAULT_SETTINGS,
      defaultTheme: "grove",
      defaultThemeSetAt: "2026-01-01T00:00:00.000Z",
    };
    appAtomRegistry.set(server.settings, known);
    const stop = startDefaultThemeAdoption("user_1");
    try {
      expect(getThemeSnapshot().theme).toBe("grove");
      setTheme("ocean");
      keepLocalTheme();
      appAtomRegistry.set(server.settings, { ...known, chatWidth: "wide" });
      expect(getThemeSnapshot().theme).toBe("ocean");
      appAtomRegistry.set(server.settings, {
        ...known,
        defaultTheme: "ember",
        defaultThemeSetAt: "2026-01-02T00:00:00.000Z",
      });
      expect(getThemeSnapshot().theme).toBe("ember");
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("keeps this device's own theme over a default it knew of but had not adopted yet", () => {
    stubWindowStorage();
    appAtomRegistry.set(server.settings, DEFAULT_SETTINGS);
    const stop = startDefaultThemeAdoption("user_1");
    try {
      appAtomRegistry.set(server.pending, ["defaultTheme"]);
      appAtomRegistry.set(server.settings, {
        ...DEFAULT_SETTINGS,
        defaultTheme: "grove",
        defaultThemeSetAt: "2026-01-01T00:00:00.000Z",
      });
      setTheme("ocean");
      keepLocalTheme();
      appAtomRegistry.set(server.pending, []);
      expect(getThemeSnapshot().theme).toBe("ocean");
    } finally {
      stop();
      appAtomRegistry.set(server.pending, []);
      vi.unstubAllGlobals();
    }
  });

  it("keeps what each user's device adopted apart", () => {
    stubWindowStorage();
    const grove = {
      ...DEFAULT_SETTINGS,
      defaultTheme: "grove",
      defaultThemeSetAt: "2026-01-02T00:00:00.000Z",
    };
    appAtomRegistry.set(server.settings, grove);
    const stopFirst = startDefaultThemeAdoption("user_1");
    stopFirst();
    setTheme("ocean");
    appAtomRegistry.set(server.settings, {
      ...grove,
      defaultTheme: "ember",
      defaultThemeSetAt: "2026-01-01T00:00:00.000Z",
    });
    const stopSecond = startDefaultThemeAdoption("user_2");
    try {
      expect(getThemeSnapshot().theme).toBe("ember");
    } finally {
      stopSecond();
      vi.unstubAllGlobals();
    }
  });

  it("defers theme adoption when persisting the mode generation fails", () => {
    let failOnce = true;
    stubWindowStorage((store, key, value) => {
      if (failOnce && key.startsWith("t3code:default-appearance-applied:v2:")) {
        failOnce = false;
        throw new Error("storage write failed");
      }
      store.set(key, value);
    });
    const initialTheme = getThemeSnapshot().theme;
    appAtomRegistry.set(server.settings, {
      ...DEFAULT_SETTINGS,
      defaultTheme: "nightfall",
      defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
      defaultAppearance: "light" as const,
      defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
    });
    try {
      const stopFirst = startDefaultThemeAdoption("user_1");
      try {
        expect(getThemeSnapshot().theme).toBe(initialTheme);
      } finally {
        stopFirst();
      }
      const stopRetry = startDefaultThemeAdoption("user_1");
      try {
        const { theme, appearanceMode } = getThemeSnapshot();
        expect({ theme, appearanceMode }).toEqual({
          theme: "nightfall",
          appearanceMode: "dark",
        });
      } finally {
        stopRetry();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
