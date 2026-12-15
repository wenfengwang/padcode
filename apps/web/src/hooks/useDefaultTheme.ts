import { appAtomRegistry } from "../rpc/atomRegistry";
import { themeServerSettingsAtom } from "../state/server";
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

function adoptDefaultTheme(): void {
  if (typeof window === "undefined") return;
  const settings = appAtomRegistry.get(themeServerSettingsAtom);
  const { defaultTheme, defaultThemeSetAt } = settings;
  if (!isNewerDefault(defaultThemeSetAt, readChosenAt(THEME_CHOSEN_AT_STORAGE_KEY))) return;
  const definition = getThemeDefinition(defaultTheme);
  // The setting and the palette it names arrive independently, so an id that does not resolve
  // yet is not a failure -- adoption re-checks when the published set changes.
  if (definition === null && defaultTheme !== "") return;
  // The stock theme keeps the client's own light, dark, or system mode.
  const theme = definition === null ? getThemeSnapshot().appearanceMode : defaultTheme;
  if (getThemeSnapshot().theme === theme) {
    writeChosenAt(THEME_CHOSEN_AT_STORAGE_KEY, defaultThemeSetAt);
    return;
  }

  // A single-appearance theme needs both preference and appearance writes to take effect.
  if (!setTheme(theme)) return;
  const half = definition === null ? null : singleAppearanceOf(definition);
  // Only record adoption after both writes succeed, so an appearance failure remains retryable.
  if (half !== null && themeSetsOwnMode(settings) && !setAppearanceMode(half)) return;
  writeChosenAt(THEME_CHOSEN_AT_STORAGE_KEY, defaultThemeSetAt);
}

/** Like the theme, the user's mode applies when it is newer than this device's own choice. */
function adoptDefaultAppearance(): boolean {
  if (typeof window === "undefined") return true;
  const { defaultAppearance, defaultAppearanceSetAt } =
    appAtomRegistry.get(themeServerSettingsAtom);
  if (
    defaultAppearance === "" ||
    !isNewerDefault(defaultAppearanceSetAt, readChosenAt(APPEARANCE_CHOSEN_AT_STORAGE_KEY))
  ) {
    return true;
  }
  return (
    (getThemeSnapshot().appearanceMode === defaultAppearance ||
      setAppearanceMode(defaultAppearance)) &&
    writeChosenAt(APPEARANCE_CHOSEN_AT_STORAGE_KEY, defaultAppearanceSetAt)
  );
}

function adoptDefaults(): void {
  // Mode first, so a newer single-appearance theme can still set its own mode
  // and the stock theme keeps the adopted mode rather than the one before it.
  if (!adoptDefaultAppearance()) return;
  adoptDefaultTheme();
}

/** Keeps this device's theme, such as a theme mix, over the defaults it already knows of. */
export function keepLocalTheme(): void {
  if (typeof window === "undefined") return;
  const { defaultThemeSetAt } = appAtomRegistry.get(themeServerSettingsAtom);
  writeChosenAt(THEME_CHOSEN_AT_STORAGE_KEY, defaultThemeSetAt);
}

/** Applies the user's theme pick here and saves it as the default their other devices adopt. */
export function chooseTheme(theme: string): boolean {
  if (!setTheme(theme)) return false;
  updateSettings({ defaultTheme: getThemeDefinition(theme)?.id ?? "" });
  return true;
}

/** Applies the user's mode pick here and saves it as the default their other devices adopt. */
export function chooseAppearanceMode(mode: ThemePreferenceMode): boolean {
  if (!setAppearanceMode(mode)) return false;
  updateSettings({ defaultAppearance: mode });
  return true;
}

/**
 * Applies the user's default theme and mode whenever the API set them after the newest default
 * this device adopted or kept its own theme over. A default the device already shows is only
 * recorded. It re-checks when published or custom palettes change, so a theme that resolves late
 * still applies.
 */
export function startDefaultThemeAdoption(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(themeServerSettingsAtom, adoptDefaults),
    subscribeToCustomThemes(adoptDefaults),
  ];
  adoptDefaults();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
