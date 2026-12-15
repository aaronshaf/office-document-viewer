import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ar from '../locales/ar.json';
import de from '../locales/de.json';
import en from '../locales/en.json';
import es from '../locales/es.json';
import fr from '../locales/fr.json';
import ja from '../locales/ja.json';
import zh from '../locales/zh.json';
import i18n, {
  LANGUAGE_STORAGE_KEY,
  SUPPORTED_LANGUAGES,
  changeLanguage,
  findSupportedLanguage,
  isRtlLanguage,
  resolveInitialLanguage,
  type LanguageEnvironment,
} from '../index';

type Tree = { readonly [key: string]: string | Tree };

const LOCALES: Readonly<Record<string, Tree>> = { en, es, fr, de, ja, zh, ar } as unknown as Readonly<
  Record<string, Tree>
>;
const NON_ENGLISH = ['es', 'fr', 'de', 'ja', 'zh', 'ar'] as const;
const PLACEHOLDER = /\{\{\s*([\w.-]+)\s*\}\}/g;

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (typeof value === 'string') {
      out.set(path, value);
    } else {
      for (const [nestedPath, nestedValue] of flatten(value, path)) {
        out.set(nestedPath, nestedValue);
      }
    }
  }
  return out;
}

function placeholdersOf(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER)].map((match) => match[1] ?? '').sort();
}

class MemoryStorage {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

const globals = globalThis as unknown as Record<string, unknown>;

function installBrowserStubs(): { readonly storage: MemoryStorage; readonly root: { lang: string; dir: string } } {
  const storage = new MemoryStorage();
  const root = { lang: '', dir: '' };
  globals.localStorage = storage;
  globals.document = { documentElement: root };
  return { storage, root };
}

describe('locale bundle parity', () => {
  const englishFlat = flatten(en as unknown as Tree);
  const englishKeys = [...englishFlat.keys()].sort();

  it('ships every supported language with a bundle', () => {
    expect(SUPPORTED_LANGUAGES.map((language) => language.code).sort()).toEqual(
      Object.keys(LOCALES).sort(),
    );
  });

  it('English has a non-empty value for every key', () => {
    expect(englishKeys.length).toBeGreaterThan(200);
    for (const [key, value] of englishFlat) {
      expect(value.trim(), key).not.toBe('');
    }
  });

  for (const code of NON_ENGLISH) {
    describe(`${code}`, () => {
      const flat = flatten(LOCALES[code] as Tree);

      it('has every English key and no stale extras', () => {
        expect([...flat.keys()].sort()).toEqual(englishKeys);
      });

      it('has a non-empty value for every key', () => {
        for (const [key, value] of flat) {
          expect(value.trim(), key).not.toBe('');
        }
      });

      it('keeps the same {{placeholders}} as English', () => {
        for (const key of englishKeys) {
          expect(placeholdersOf(flat.get(key) ?? ''), key).toEqual(
            placeholdersOf(englishFlat.get(key) ?? ''),
          );
        }
      });
    });
  }
});

describe('language metadata', () => {
  it('marks only Arabic as right-to-left', () => {
    expect(isRtlLanguage('ar')).toBe(true);
    expect(isRtlLanguage('ar-EG')).toBe(true);
    for (const code of ['en', 'es', 'fr', 'de', 'ja', 'zh']) {
      expect(isRtlLanguage(code)).toBe(false);
    }
  });

  it('matches regional and script tags by primary subtag', () => {
    expect(findSupportedLanguage('es-MX')?.code).toBe('es');
    expect(findSupportedLanguage('zh-Hans')?.code).toBe('zh');
    expect(findSupportedLanguage('ar-EG')?.code).toBe('ar');
    expect(findSupportedLanguage('pt-BR')).toBeUndefined();
    expect(findSupportedLanguage(null)).toBeUndefined();
  });
});

describe('changeLanguage', () => {
  let storage: MemoryStorage;
  let root: { lang: string; dir: string };

  beforeEach(() => {
    ({ storage, root } = installBrowserStubs());
  });

  afterEach(async () => {
    await changeLanguage('en');
    delete globals.localStorage;
    delete globals.document;
  });

  it('updates i18n.language, document lang and dir, and persists the choice', async () => {
    await changeLanguage('ar');
    expect(i18n.language).toBe('ar');
    expect(root.lang).toBe('ar');
    expect(root.dir).toBe('rtl');
    expect(storage.getItem(LANGUAGE_STORAGE_KEY)).toBe('ar');

    await changeLanguage('fr');
    expect(i18n.language).toBe('fr');
    expect(root.lang).toBe('fr');
    expect(root.dir).toBe('ltr');
    expect(storage.getItem(LANGUAGE_STORAGE_KEY)).toBe('fr');
  });

  it('normalises regional codes before applying them', async () => {
    await changeLanguage('es-MX');
    expect(i18n.language).toBe('es');
    expect(root.lang).toBe('es');
    expect(storage.getItem(LANGUAGE_STORAGE_KEY)).toBe('es');
  });

  it('ignores unsupported codes without persisting them', async () => {
    await changeLanguage('de');
    await changeLanguage('pt');
    expect(i18n.language).toBe('de');
    expect(storage.getItem(LANGUAGE_STORAGE_KEY)).toBe('de');
  });
});

describe('resolveInitialLanguage', () => {
  const storageWith = (value: string | null): LanguageEnvironment['storage'] => ({
    getItem: () => value,
  });

  it('prefers ?lang= over every other source', () => {
    expect(
      resolveInitialLanguage({
        search: '?file=/x.docx&lang=fr',
        storage: storageWith('de'),
        languages: ['es-MX'],
      }),
    ).toBe('fr');
  });

  it('skips an unsupported ?lang= value and falls through to storage', () => {
    expect(
      resolveInitialLanguage({ search: '?lang=pt', storage: storageWith('de'), languages: ['es'] }),
    ).toBe('de');
  });

  it('uses localStorage before navigator languages', () => {
    expect(
      resolveInitialLanguage({ search: '', storage: storageWith('zh'), languages: ['fr-CA'] }),
    ).toBe('zh');
  });

  it('ignores an invalid stored value', () => {
    expect(
      resolveInitialLanguage({ storage: storageWith('klingon'), languages: ['ja-JP'] }),
    ).toBe('ja');
  });

  it('matches navigator languages by primary subtag, in order', () => {
    expect(resolveInitialLanguage({ languages: ['es-MX'] })).toBe('es');
    expect(resolveInitialLanguage({ languages: ['zh-Hans', 'en'] })).toBe('zh');
    expect(resolveInitialLanguage({ languages: ['ar-EG'] })).toBe('ar');
    expect(resolveInitialLanguage({ languages: ['pt-BR', 'fr'] })).toBe('fr');
  });

  it('falls back to the singular navigator.language when languages is empty', () => {
    expect(resolveInitialLanguage({ languages: [], language: 'de-AT' })).toBe('de');
  });

  it('defaults to English when nothing matches or no environment exists', () => {
    expect(resolveInitialLanguage({})).toBe('en');
    expect(resolveInitialLanguage({ languages: ['pt-BR'], language: 'ko' })).toBe('en');
  });

  it('does not throw when run in the node environment with no browser globals', () => {
    expect(() => resolveInitialLanguage()).not.toThrow();
  });
});

describe('source code t() key coverage', () => {
  function walkTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (entry === '__tests__' || entry === 'locales') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        out.push(...walkTsFiles(full));
      } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
        out.push(full);
      }
    }
    return out;
  }

  it('every static t("...") key referenced in viewer source exists in en.json', () => {
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), '../..');
    const valid = new Set(flatten(en).keys());
    const missing: string[] = [];
    const callRe = /(?<![a-zA-Z0-9_])t\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
    for (const file of walkTsFiles(srcDir)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(callRe)) {
        const key = m[1]!;
        const exists = valid.has(key) || (valid.has(`${key}_one`) && valid.has(`${key}_other`));
        if (!exists) {
          missing.push(`${key} (${file.slice(srcDir.length + 1)})`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
