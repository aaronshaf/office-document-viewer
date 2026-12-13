import { describe, expect, it } from 'vitest';
import {
  CONTRAST_STORAGE_KEY,
  DYSLEXIA_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyDisplayPreferences,
  readContrastPreference,
  readDyslexiaMode,
  readThemePreference,
  resolveHighContrast,
  resolveTheme,
  saveContrastPreference,
  saveDyslexiaMode,
  saveThemePreference,
  type ContrastPreference,
  type ResolvedTheme,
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

describe('contrast preference', () => {
  it('defaults to system and ignores unknown values', () => {
    expect(readContrastPreference(memoryStorage())).toBe('system');
    expect(readContrastPreference(memoryStorage({ [CONTRAST_STORAGE_KEY]: 'extreme' }))).toBe(
      'system',
    );
  });

  it.each(['system', 'normal', 'high'] as const)('round-trips %s', (pref) => {
    const storage = memoryStorage();
    saveContrastPreference(pref, storage);
    expect(storage.data.get(CONTRAST_STORAGE_KEY)).toBe(pref);
    expect(readContrastPreference(storage)).toBe(pref);
  });

  it('survives unavailable or throwing storage', () => {
    expect(readContrastPreference(null)).toBe('system');
    expect(readContrastPreference(throwingStorage)).toBe('system');
    expect(() => saveContrastPreference('high', throwingStorage)).not.toThrow();
    expect(() => saveContrastPreference('high', null)).not.toThrow();
  });
});

describe('resolveHighContrast', () => {
  it('follows OS prefers-contrast: more while on system', () => {
    expect(resolveHighContrast('system', true)).toBe(true);
    expect(resolveHighContrast('system', false)).toBe(false);
  });

  it('lets explicit choices override the OS in both directions', () => {
    expect(resolveHighContrast('high', false)).toBe(true);
    expect(resolveHighContrast('normal', true)).toBe(false);
  });
});

describe('dyslexia mode', () => {
  it('defaults to off', () => {
    expect(readDyslexiaMode(memoryStorage())).toBe(false);
    expect(readDyslexiaMode(memoryStorage({ [DYSLEXIA_STORAGE_KEY]: 'yes' }))).toBe(false);
  });

  it('round-trips on and off', () => {
    const storage = memoryStorage();
    saveDyslexiaMode(true, storage);
    expect(storage.data.get(DYSLEXIA_STORAGE_KEY)).toBe('true');
    expect(readDyslexiaMode(storage)).toBe(true);
    saveDyslexiaMode(false, storage);
    expect(readDyslexiaMode(storage)).toBe(false);
  });

  it('survives unavailable or throwing storage', () => {
    expect(readDyslexiaMode(null)).toBe(false);
    expect(readDyslexiaMode(throwingStorage)).toBe(false);
    expect(() => saveDyslexiaMode(true, throwingStorage)).not.toThrow();
    expect(() => saveDyslexiaMode(true, null)).not.toThrow();
  });
});

/** The vitest environment is node (no DOM): a dataset-only stand-in is all `applyDisplayPreferences` needs. */
function fakeRoot(): HTMLElement {
  return { dataset: {} as DOMStringMap } as unknown as HTMLElement;
}

describe('applyDisplayPreferences', () => {
  const combos: readonly {
    resolvedTheme: ResolvedTheme;
    highContrast: boolean;
    dyslexiaMode: boolean;
  }[] = (['light', 'dark'] as const).flatMap((resolvedTheme) =>
    [false, true].flatMap((highContrast) =>
      [false, true].map((dyslexiaMode) => ({ resolvedTheme, highContrast, dyslexiaMode })),
    ),
  );

  it.each(combos)('sets the three axes for %o', (state) => {
    const root = fakeRoot();
    applyDisplayPreferences(state, root);
    expect(root.dataset.theme).toBe(state.resolvedTheme);
    expect(root.dataset.contrast).toBe(state.highContrast ? 'high' : undefined);
    expect(root.dataset.dyslexia).toBe(state.dyslexiaMode ? 'true' : undefined);
  });

  it('removes contrast and dyslexia attributes when turned off again', () => {
    const root = fakeRoot();
    applyDisplayPreferences({ resolvedTheme: 'dark', highContrast: true, dyslexiaMode: true }, root);
    applyDisplayPreferences({ resolvedTheme: 'light', highContrast: false, dyslexiaMode: false }, root);
    expect(root.dataset.theme).toBe('light');
    expect('contrast' in root.dataset).toBe(false);
    expect('dyslexia' in root.dataset).toBe(false);
  });

  it('composes OS dark + OS more-contrast + explicit overrides end to end', () => {
    const cases: readonly [ContrastPreference, boolean, boolean][] = [
      ['system', true, true],
      ['system', false, false],
      ['normal', true, false],
      ['high', false, true],
    ];
    for (const [pref, systemMore, expected] of cases) {
      const root = fakeRoot();
      applyDisplayPreferences(
        {
          resolvedTheme: resolveTheme('system', true),
          highContrast: resolveHighContrast(pref, systemMore),
          dyslexiaMode: false,
        },
        root,
      );
      expect(root.dataset.theme).toBe('dark');
      expect(root.dataset.contrast).toBe(expected ? 'high' : undefined);
    }
  });
});
