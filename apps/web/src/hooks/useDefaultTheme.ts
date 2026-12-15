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

const APPLIED_DEFAULT_THEME_STORAGE_KEY = "t3code:default-theme-applied:v2";
const APPLIED_DEFAULT_APPEARANCE_STORAGE_KEY = "t3code:default-appearance-applied:v1";

/** Include set time so reasserting the same theme still applies. */
export function defaultThemeGeneration(theme: string, setAt: string): string {
  return setAt.length > 0 ? `${theme}@${setAt}` : theme;
}

export function defaultThemeToApply(input: {
  readonly defaultTheme: string;
  readonly defaultThemeSetAt: string;
  readonly appliedGeneration: string | null;
  readonly resolves: boolean;
}): string | null {
  // Empty with a set time means the stock theme was set; with none, no theme was.
  if (input.defaultTheme.length === 0 && input.defaultThemeSetAt.length === 0) return null;
  const generation = defaultThemeGeneration(input.defaultTheme, input.defaultThemeSetAt);
  if (input.appliedGeneration === generation) return null;
  // The setting and the palette it names arrive independently, so an id that
  // does not resolve yet is not a failure -- adoption re-checks when the
  // published set changes.
  if (!input.resolves) return null;
  return generation;
}

/** A single-appearance theme sets its own mode unless a mode was set with it or after it. */
export function themeSetsOwnMode(input: {
  readonly defaultThemeSetAt: string;
  readonly defaultAppearance: string;
  readonly defaultAppearanceSetAt: string;
}): boolean {
  // ISO timestamps compare correctly as strings.
  return input.defaultAppearance === "" || input.defaultAppearanceSetAt < input.defaultThemeSetAt;
}

function readAppliedGeneration(storageKey: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

function writeAppliedGeneration(storageKey: string, generation: string): boolean {
  try {
    window.localStorage.setItem(storageKey, generation);
    return true;
  } catch {
    return false;
  }
}

function adoptDefaultTheme(): void {
  if (typeof window === "undefined") return;
  const settings = appAtomRegistry.get(themeServerSettingsAtom);
  const { defaultTheme, defaultThemeSetAt } = settings;
  const definition = getThemeDefinition(defaultTheme);
  const generation = defaultThemeToApply({
    defaultTheme,
    defaultThemeSetAt,
    appliedGeneration: readAppliedGeneration(APPLIED_DEFAULT_THEME_STORAGE_KEY),
    resolves: definition !== null || defaultTheme === "",
  });
  if (generation === null) return;
  if (definition === null) {
    // The stock theme keeps the client's own light, dark, or system mode.
    if (setTheme(getThemeSnapshot().appearanceMode)) {
      writeAppliedGeneration(APPLIED_DEFAULT_THEME_STORAGE_KEY, generation);
    }
    return;
  }

  // A single-appearance theme needs both preference and appearance writes to take effect.
  if (!setTheme(defaultTheme)) return;
  const half = singleAppearanceOf(definition);
  // Only record adoption after both writes succeed, so an appearance failure remains retryable.
  if (half !== null && themeSetsOwnMode(settings) && !setAppearanceMode(half)) return;
  writeAppliedGeneration(APPLIED_DEFAULT_THEME_STORAGE_KEY, generation);
}

/** Like the theme, the user's mode applies once per set, then local choices win. */
function adoptDefaultAppearance(): boolean {
  if (typeof window === "undefined") return true;
  const { defaultAppearance, defaultAppearanceSetAt } =
    appAtomRegistry.get(themeServerSettingsAtom);
  const generation = defaultThemeToApply({
    defaultTheme: defaultAppearance,
    defaultThemeSetAt: defaultAppearanceSetAt,
    appliedGeneration: readAppliedGeneration(APPLIED_DEFAULT_APPEARANCE_STORAGE_KEY),
    resolves: true,
  });
  if (generation === null || defaultAppearance === "") return true;
  return (
    setAppearanceMode(defaultAppearance) &&
    writeAppliedGeneration(APPLIED_DEFAULT_APPEARANCE_STORAGE_KEY, generation)
  );
}

function adoptDefaults(): void {
  // Mode first, so a newer single-appearance theme can still set its own mode
  // and the stock theme keeps the adopted mode rather than the one before it.
  if (!adoptDefaultAppearance()) return;
  adoptDefaultTheme();
}

/** Applies the user's theme pick here and saves it as the default their other devices adopt. */
export function chooseTheme(theme: string): boolean {
  if (!setTheme(theme)) return false;
  const defaultTheme = getThemeDefinition(theme)?.id ?? "";
  const defaultThemeSetAt = new Date().toISOString();
  writeAppliedGeneration(
    APPLIED_DEFAULT_THEME_STORAGE_KEY,
    defaultThemeGeneration(defaultTheme, defaultThemeSetAt),
  );
  updateSettings({ defaultTheme, defaultThemeSetAt });
  return true;
}

/** Applies the user's mode pick here and saves it as the default their other devices adopt. */
export function chooseAppearanceMode(mode: ThemePreferenceMode): boolean {
  if (!setAppearanceMode(mode)) return false;
  const defaultAppearanceSetAt = new Date().toISOString();
  writeAppliedGeneration(
    APPLIED_DEFAULT_APPEARANCE_STORAGE_KEY,
    defaultThemeGeneration(mode, defaultAppearanceSetAt),
  );
  updateSettings({ defaultAppearance: mode, defaultAppearanceSetAt });
  return true;
}

/**
 * Applies the user's default theme and mode once per generation. It re-checks when published or
 * custom palettes change, so a theme that resolves late still applies.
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
