import { describe, expect, it } from 'vitest';
import {
  THEME_STORAGE_KEY,
  readThemePreference,
  resolveTheme,
  saveThemePreference,
  type ThemeStorageLike,
} from '../theme';

function memoryStorage(initial: Record<string, string> = {}): ThemeStorageLike & {
  readonly data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

const throwingStorage: ThemeStorageLike = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

describe('readThemePreference', () => {
  it('defaults to system when nothing is stored', () => {
    expect(readThemePreference(memoryStorage())).toBe('system');
  });

  it.each(['system', 'light', 'dark'] as const)('round-trips %s', (pref) => {
    const storage = memoryStorage();
    saveThemePreference(pref, storage);
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe(pref);
    expect(readThemePreference(storage)).toBe(pref);
  });

  it('ignores unknown stored values', () => {
    expect(readThemePreference(memoryStorage({ [THEME_STORAGE_KEY]: 'sepia' }))).toBe('system');
  });

  it('survives unavailable or throwing storage', () => {
    expect(readThemePreference(null)).toBe('system');
    expect(readThemePreference(throwingStorage)).toBe('system');
    expect(() => saveThemePreference('dark', throwingStorage)).not.toThrow();
    expect(() => saveThemePreference('dark', null)).not.toThrow();
  });
});

describe('resolveTheme', () => {
  it('follows the system when preference is system', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
  });

  it('lets explicit choices override the system', () => {
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
  });
});
