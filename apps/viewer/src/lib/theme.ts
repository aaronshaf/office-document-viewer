import { useCallback, useEffect, useMemo, useState } from 'react';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'odv:theme:v1';
const DARK_QUERY = '(prefers-color-scheme: dark)';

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

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** Reads the saved preference; anything missing, unknown, or unreadable falls back to `'system'`. */
export function readThemePreference(storage: ThemeStorageLike | null = defaultStorage()): ThemePreference {
  if (storage === null) {
    return 'system';
  }
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : 'system';
  } catch {
    return 'system';
  }
}

/** Persists the preference; storage failures are swallowed because the theme still works in-session. */
export function saveThemePreference(
  preference: ThemePreference,
  storage: ThemeStorageLike | null = defaultStorage(),
): void {
  if (storage === null) {
    return;
  }
  try {
    storage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Quota / private mode: ignore.
  }
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): ResolvedTheme {
  if (preference === 'system') {
    return systemDark ? 'dark' : 'light';
  }
  return preference;
}

/**
 * Applies the chrome theme to `<html data-theme>`. High Contrast is orthogonal and wins; Dark sets
 * `dark`; Light removes the attribute so the `:root` defaults apply.
 */
export function applyDocumentTheme(
  resolvedTheme: ResolvedTheme,
  highContrast: boolean,
  root: HTMLElement = document.documentElement,
): void {
  if (highContrast) {
    root.dataset.theme = 'high-contrast';
  } else if (resolvedTheme === 'dark') {
    root.dataset.theme = 'dark';
  } else {
    delete root.dataset.theme;
  }
}

function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(DARK_QUERY).matches
    : false;
}

export interface UseTheme {
  readonly preference: ThemePreference;
  readonly resolvedTheme: ResolvedTheme;
  readonly toggleDarkMode: () => void;
  readonly setPreference: (preference: ThemePreference) => void;
}

export function useTheme(): UseTheme {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readThemePreference());
  const [systemDark, setSystemDark] = useState<boolean>(systemPrefersDark);

  // Follow OS changes live, but only while the reader has not chosen explicitly.
  useEffect(() => {
    if (preference !== 'system' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const query = window.matchMedia(DARK_QUERY);
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    setSystemDark(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [preference]);

  const resolvedTheme = useMemo(() => resolveTheme(preference, systemDark), [preference, systemDark]);

  // Keeps the chrome themed on Landing; Viewer re-applies with High Contrast and takes over.
  useEffect(() => {
    applyDocumentTheme(resolvedTheme, document.documentElement.dataset.theme === 'high-contrast');
  }, [resolvedTheme]);

  const setPreference = useCallback((next: ThemePreference) => {
    saveThemePreference(next);
    setPreferenceState(next);
  }, []);

  const toggleDarkMode = useCallback(() => {
    setPreference(resolvedTheme === 'dark' ? 'light' : 'dark');
  }, [resolvedTheme, setPreference]);

  return { preference, resolvedTheme, toggleDarkMode, setPreference };
}
