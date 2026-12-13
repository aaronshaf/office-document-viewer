import { useCallback, useEffect, useMemo, useState } from 'react';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
export type ContrastPreference = 'system' | 'normal' | 'high';

export const THEME_STORAGE_KEY = 'odv:theme:v1';
export const CONTRAST_STORAGE_KEY = 'odv:contrast:v1';
export const DYSLEXIA_STORAGE_KEY = 'odv:dyslexia:v1';

const DARK_QUERY = '(prefers-color-scheme: dark)';
const MORE_CONTRAST_QUERY = '(prefers-contrast: more)';
const FORCED_COLORS_QUERY = '(forced-colors: active)';

/** Minimal storage surface so tests (and private-mode browsers) can substitute their own. */
export interface ThemeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): ThemeStorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    // Accessing localStorage can throw (blocked site data, sandboxed frames).
    return null;
  }
}

function readRaw(key: string, storage: ThemeStorageLike | null): string | null {
  if (storage === null) {
    return null;
  }
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string, storage: ThemeStorageLike | null): void {
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(key, value);
  } catch {
    // Quota / private mode: the preference still works in-session.
  }
}

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

function isContrastPreference(value: unknown): value is ContrastPreference {
  return value === 'system' || value === 'normal' || value === 'high';
}

/** Reads the saved preference; anything missing, unknown, or unreadable falls back to `'system'`. */
export function readThemePreference(storage: ThemeStorageLike | null = defaultStorage()): ThemePreference {
  const raw = readRaw(THEME_STORAGE_KEY, storage);
  return isThemePreference(raw) ? raw : 'system';
}

/** Persists the preference; storage failures are swallowed because the theme still works in-session. */
export function saveThemePreference(
  preference: ThemePreference,
  storage: ThemeStorageLike | null = defaultStorage(),
): void {
  writeRaw(THEME_STORAGE_KEY, preference, storage);
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (preference === 'system') {
    return systemDark ? 'dark' : 'light';
  }
  return preference;
}

/** Reads the saved contrast preference; missing or unknown values fall back to `'system'`. */
export function readContrastPreference(
  storage: ThemeStorageLike | null = defaultStorage(),
): ContrastPreference {
  const raw = readRaw(CONTRAST_STORAGE_KEY, storage);
  return isContrastPreference(raw) ? raw : 'system';
}

export function saveContrastPreference(
  preference: ContrastPreference,
  storage: ThemeStorageLike | null = defaultStorage(),
): void {
  writeRaw(CONTRAST_STORAGE_KEY, preference, storage);
}

/** High contrast is on when chosen explicitly, or when following the OS while it asks for more contrast. */
export function resolveHighContrast(
  preference: ContrastPreference,
  systemMoreContrast: boolean,
): boolean {
  if (preference === 'system') {
    return systemMoreContrast;
  }
  return preference === 'high';
}

/** Dyslexia mode is opt-in: only the literal `'true'` enables it. */
export function readDyslexiaMode(storage: ThemeStorageLike | null = defaultStorage()): boolean {
  return readRaw(DYSLEXIA_STORAGE_KEY, storage) === 'true';
}

export function saveDyslexiaMode(
  enabled: boolean,
  storage: ThemeStorageLike | null = defaultStorage(),
): void {
  writeRaw(DYSLEXIA_STORAGE_KEY, enabled ? 'true' : 'false', storage);
}

export interface DisplayPreferencesState {
  readonly resolvedTheme: ResolvedTheme;
  readonly highContrast: boolean;
  readonly dyslexiaMode: boolean;
}

/**
 * Applies the three orthogonal display axes to `<html>`:
 * `data-theme` (light | dark), `data-contrast="high"`, and `data-dyslexia="true"`.
 */
export function applyDisplayPreferences(
  { resolvedTheme, highContrast, dyslexiaMode }: DisplayPreferencesState,
  root: HTMLElement = document.documentElement,
): void {
  root.dataset.theme = resolvedTheme;
  if (highContrast) {
    root.dataset.contrast = 'high';
  } else {
    delete root.dataset.contrast;
  }
  if (dyslexiaMode) {
    root.dataset.dyslexia = 'true';
  } else {
    delete root.dataset.dyslexia;
  }
}

function matchesQuery(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(query).matches
    : false;
}

/** Forced colors (Windows High Contrast) counts as the OS asking for more contrast. */
function systemWantsMoreContrast(): boolean {
  return matchesQuery(MORE_CONTRAST_QUERY) || matchesQuery(FORCED_COLORS_QUERY);
}

export interface UseDisplayPreferences {
  readonly themePreference: ThemePreference;
  readonly resolvedTheme: ResolvedTheme;
  readonly systemDark: boolean;
  readonly contrastPreference: ContrastPreference;
  readonly highContrast: boolean;
  readonly systemHighContrast: boolean;
  readonly dyslexiaMode: boolean;
  readonly setThemePreference: (preference: ThemePreference) => void;
  readonly setContrastPreference: (preference: ContrastPreference) => void;
  readonly toggleHighContrast: () => void;
  readonly toggleDyslexiaMode: () => void;
}

/** Mirrors whether any of the (module-level, stable) media queries currently matches. */
function useMediaQuery(queries: readonly string[]): boolean {
  const [matches, setMatches] = useState<boolean>(() => queries.some(matchesQuery));

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const lists = queries.map((query) => window.matchMedia(query));
    const onChange = () => setMatches(queries.some(matchesQuery));
    onChange();
    lists.forEach((list) => list.addEventListener('change', onChange));
    return () => lists.forEach((list) => list.removeEventListener('change', onChange));
  }, [queries]);

  return matches;
}

const DARK_QUERIES = [DARK_QUERY] as const;
const CONTRAST_QUERIES = [MORE_CONTRAST_QUERY, FORCED_COLORS_QUERY] as const;

export function useDisplayPreferences(): UseDisplayPreferences {
  const [themePreference, setThemePreferenceState] = useState<ThemePreference>(() =>
    readThemePreference(),
  );
  const [contrastPreference, setContrastPreferenceState] = useState<ContrastPreference>(() =>
    readContrastPreference(),
  );
  const [dyslexiaMode, setDyslexiaModeState] = useState<boolean>(() => readDyslexiaMode());
  const systemDark = useMediaQuery(DARK_QUERIES);
  const systemHighContrast = useMediaQuery(CONTRAST_QUERIES);

  const resolvedTheme = useMemo(
    () => resolveTheme(themePreference, systemDark),
    [themePreference, systemDark],
  );
  const highContrast = useMemo(
    () => resolveHighContrast(contrastPreference, systemHighContrast),
    [contrastPreference, systemHighContrast],
  );

  useEffect(() => {
    applyDisplayPreferences({ resolvedTheme, highContrast, dyslexiaMode });
  }, [resolvedTheme, highContrast, dyslexiaMode]);

  const setThemePreference = useCallback((next: ThemePreference) => {
    saveThemePreference(next);
    setThemePreferenceState(next);
  }, []);

  const setContrastPreference = useCallback((next: ContrastPreference) => {
    saveContrastPreference(next);
    setContrastPreferenceState(next);
  }, []);

  const toggleHighContrast = useCallback(() => {
    setContrastPreference(highContrast ? 'normal' : 'high');
  }, [highContrast, setContrastPreference]);

  const toggleDyslexiaMode = useCallback(() => {
    const next = !dyslexiaMode;
    saveDyslexiaMode(next);
    setDyslexiaModeState(next);
  }, [dyslexiaMode]);

  return {
    themePreference,
    resolvedTheme,
    systemDark,
    contrastPreference,
    highContrast,
    systemHighContrast,
    dyslexiaMode,
    setThemePreference,
    setContrastPreference,
    toggleHighContrast,
    toggleDyslexiaMode,
  };
}
