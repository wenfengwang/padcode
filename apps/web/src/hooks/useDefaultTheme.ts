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

let adoptingFor: string | null = null;
const ownThemes = new Set<string>();
const ownAppearances = new Set<string>();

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
  if (typeof window === "undefined" || adoptingFor === null) return null;
  try {
    return window.localStorage.getItem(`${storageKey}:${adoptingFor}`);
  } catch {
    return null;
  }
}

function writeChosenAt(storageKey: string, setAt: string): boolean {
  if (adoptingFor === null) return false;
  if (!isNewerDefault(setAt, readChosenAt(storageKey))) return true;
  try {
    window.localStorage.setItem(`${storageKey}:${adoptingFor}`, setAt);
    return true;
  } catch {
    return false;
  }
}

function recordDefault(storageKey: string, setAt: string, own: Set<string>): boolean {
  if (!writeChosenAt(storageKey, setAt)) return false;
  own.clear();
  return true;
}

function adoptDefaultTheme(settings: Settings): void {
  const { defaultTheme, defaultThemeSetAt } = settings;
  if (!isNewerDefault(defaultThemeSetAt, readChosenAt(THEME_CHOSEN_AT_STORAGE_KEY))) return;
  if (ownThemes.has(defaultTheme)) {
    recordDefault(THEME_CHOSEN_AT_STORAGE_KEY, defaultThemeSetAt, ownThemes);
    return;
  }
  const definition = getThemeDefinition(defaultTheme);
  if (definition === null && defaultTheme !== "") return;
  if (!setTheme(definition === null ? getThemeSnapshot().appearanceMode : defaultTheme)) return;
  const half = definition === null ? null : singleAppearanceOf(definition);
  if (half !== null && themeSetsOwnMode(settings) && !setAppearanceMode(half)) return;
  recordDefault(THEME_CHOSEN_AT_STORAGE_KEY, defaultThemeSetAt, ownThemes);
}

function adoptDefaultAppearance(settings: Settings): boolean {
  const { defaultAppearance, defaultAppearanceSetAt } = settings;
  if (
    defaultAppearance === "" ||
    !isNewerDefault(defaultAppearanceSetAt, readChosenAt(APPEARANCE_CHOSEN_AT_STORAGE_KEY))
  ) {
    return true;
  }
  return (
    (ownAppearances.has(defaultAppearance) || setAppearanceMode(defaultAppearance)) &&
    recordDefault(APPEARANCE_CHOSEN_AT_STORAGE_KEY, defaultAppearanceSetAt, ownAppearances)
  );
}

function adoptDefaults(): void {
  if (typeof window === "undefined" || adoptingFor === null) return;
  const saving = appAtomRegistry.get(userPendingSettingKeysAtom);
  if (saving.includes("defaultTheme") || saving.includes("defaultAppearance")) return;
  const settings = appAtomRegistry.get(userConfirmedSettingsAtom);
  if (!adoptDefaultAppearance(settings)) return;
  adoptDefaultTheme(settings);
}

/** Keeps this device's theme, such as a theme mix, over the defaults it already knows of. */
export function keepLocalTheme(): void {
  if (typeof window === "undefined" || adoptingFor === null) return;
  const { defaultThemeSetAt } = appAtomRegistry.get(userConfirmedSettingsAtom);
  writeChosenAt(THEME_CHOSEN_AT_STORAGE_KEY, defaultThemeSetAt);
}

/**
 * Notes theme defaults this device applied and is about to save. Until the API confirms a newer
 * default, any of them it confirms is only recorded here, even from a save that failed locally but
 * landed; another device's value still applies.
 */
export function expectOwnThemeDefaults(defaults: {
  readonly defaultTheme?: string;
  readonly defaultAppearance?: ThemePreferenceMode;
}): void {
  if (defaults.defaultTheme !== undefined) ownThemes.add(defaults.defaultTheme);
  if (defaults.defaultAppearance !== undefined) ownAppearances.add(defaults.defaultAppearance);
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
 * Applies `userId`'s confirmed default theme and mode whenever the API set them after the newest
 * default this device adopted or kept its own theme over for that user, once this device has no
 * save of them in flight. Each newer set applies in full. It re-checks when published or custom
 * palettes change, so a theme that resolves late still applies.
 */
export function startDefaultThemeAdoption(userId: string): () => void {
  adoptingFor = userId;
  ownThemes.clear();
  ownAppearances.clear();
  const unsubscribes = [
    appAtomRegistry.subscribe(userConfirmedSettingsAtom, adoptDefaults),
    appAtomRegistry.subscribe(userPendingSettingKeysAtom, adoptDefaults),
    subscribeToCustomThemes(adoptDefaults),
  ];
  adoptDefaults();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
    if (adoptingFor === userId) adoptingFor = null;
  };
}
