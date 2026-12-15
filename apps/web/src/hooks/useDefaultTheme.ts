import type { Settings } from "@t3tools/padcode-api/contract/settings";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { userConfirmedSettingsAtom, userPendingSettingKeysAtom } from "../state/userSettings";
import {
  getThemeDefinition,
  singleAppearanceOf,
  subscribeToCustomThemes,
  type ThemePreferenceMode,
} from "../themePalette";
import { updateSettings } from "./useSettings";
import { getThemeSnapshot, setAppearanceMode, setTheme } from "./useTheme";

const THEME_CHOSEN_AT_STORAGE_KEY = "t3code:default-theme-applied:v3";
const APPEARANCE_CHOSEN_AT_STORAGE_KEY = "t3code:default-appearance-applied:v2";

let ownTheme: string | null = null;
let ownAppearance: string | null = null;

/**
 * Whether a default the API set at `setAt` (empty when never set) is newer than the newest default
 * this device adopted or kept its own theme over, at `chosenAt`.
 */
export function isNewerDefault(setAt: string, chosenAt: string | null): boolean {
  return setAt !== "" && (chosenAt === null || setAt > chosenAt);
}

/** A single-appearance theme sets its own mode unless a mode was set with it or after it. */
export function themeSetsOwnMode(input: {
  readonly defaultThemeSetAt: string;
  readonly defaultAppearance: string;
  readonly defaultAppearanceSetAt: string;
}): boolean {
  return input.defaultAppearance === "" || input.defaultAppearanceSetAt < input.defaultThemeSetAt;
}

function readChosenAt(storageKey: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function writeChosenAt(storageKey: string, setAt: string): boolean {
  if (!isNewerDefault(setAt, readChosenAt(storageKey))) return true;
  try {
    window.localStorage.setItem(storageKey, setAt);
    return true;
  } catch {
    return false;
  }
}

function adoptDefaultTheme(settings: Settings): void {
  const { defaultTheme, defaultThemeSetAt } = settings;
  const own = ownTheme;
  ownTheme = null;
  if (!isNewerDefault(defaultThemeSetAt, readChosenAt(THEME_CHOSEN_AT_STORAGE_KEY))) return;
  if (own === defaultTheme) {
    writeChosenAt(THEME_CHOSEN_AT_STORAGE_KEY, defaultThemeSetAt);
    return;
  }
  const definition = getThemeDefinition(defaultTheme);
  if (definition === null && defaultTheme !== "") return;
  if (!setTheme(definition === null ? getThemeSnapshot().appearanceMode : defaultTheme)) return;
  const half = definition === null ? null : singleAppearanceOf(definition);
  if (half !== null && themeSetsOwnMode(settings) && !setAppearanceMode(half)) return;
  writeChosenAt(THEME_CHOSEN_AT_STORAGE_KEY, defaultThemeSetAt);
}

function adoptDefaultAppearance(settings: Settings): boolean {
  const { defaultAppearance, defaultAppearanceSetAt } = settings;
  const own = ownAppearance;
  ownAppearance = null;
  if (
    defaultAppearance === "" ||
    !isNewerDefault(defaultAppearanceSetAt, readChosenAt(APPEARANCE_CHOSEN_AT_STORAGE_KEY))
  ) {
    return true;
  }
  return (
    (own === defaultAppearance || setAppearanceMode(defaultAppearance)) &&
    writeChosenAt(APPEARANCE_CHOSEN_AT_STORAGE_KEY, defaultAppearanceSetAt)
  );
}

function adoptDefaults(): void {
  if (typeof window === "undefined") return;
  const saving = appAtomRegistry.get(userPendingSettingKeysAtom);
  if (saving.includes("defaultTheme") || saving.includes("defaultAppearance")) return;
  const settings = appAtomRegistry.get(userConfirmedSettingsAtom);
  if (!adoptDefaultAppearance(settings)) return;
  adoptDefaultTheme(settings);
}

/** Keeps this device's theme, such as a theme mix, over the defaults it already knows of. */
export function keepLocalTheme(): void {
  if (typeof window === "undefined") return;
  const { defaultThemeSetAt } = appAtomRegistry.get(userConfirmedSettingsAtom);
  writeChosenAt(THEME_CHOSEN_AT_STORAGE_KEY, defaultThemeSetAt);
}

/**
 * Notes theme defaults this device applied and is about to save, so their saved values are only
 * recorded here; a newer value from another device still applies.
 */
export function expectOwnThemeDefaults(defaults: {
  readonly defaultTheme?: string;
  readonly defaultAppearance?: ThemePreferenceMode;
}): void {
  if (defaults.defaultTheme !== undefined) ownTheme = defaults.defaultTheme;
  if (defaults.defaultAppearance !== undefined) ownAppearance = defaults.defaultAppearance;
}

/** Applies the user's theme pick here and saves it as the default their other devices adopt. */
export function chooseTheme(theme: string): boolean {
  if (!setTheme(theme)) return false;
  const defaults = { defaultTheme: getThemeDefinition(theme)?.id ?? "" };
  expectOwnThemeDefaults(defaults);
  updateSettings(defaults);
  return true;
}

/** Applies the user's mode pick here and saves it as the default their other devices adopt. */
export function chooseAppearanceMode(mode: ThemePreferenceMode): boolean {
  if (!setAppearanceMode(mode)) return false;
  const defaults = { defaultAppearance: mode };
  expectOwnThemeDefaults(defaults);
  updateSettings(defaults);
  return true;
}

/**
 * Applies the user's confirmed default theme and mode whenever the API set them after the newest
 * default this device adopted or kept its own theme over, once this device has no save of them in
 * flight. Each newer set applies in full. It re-checks when published or custom palettes change,
 * so a theme that resolves late still applies.
 */
export function startDefaultThemeAdoption(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(userConfirmedSettingsAtom, adoptDefaults),
    appAtomRegistry.subscribe(userPendingSettingKeysAtom, adoptDefaults),
    subscribeToCustomThemes(adoptDefaults),
  ];
  adoptDefaults();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
