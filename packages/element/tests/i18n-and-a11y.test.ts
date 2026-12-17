import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EN_MESSAGES, type OdvElementMessages } from '../src/messages.js';
import { MESSAGES as AR } from '../src/locales/ar.js';
import { MESSAGES as DE } from '../src/locales/de.js';
import { MESSAGES as ES } from '../src/locales/es.js';
import { MESSAGES as FR } from '../src/locales/fr.js';
import { MESSAGES as JA } from '../src/locales/ja.js';
import { MESSAGES as ZH } from '../src/locales/zh.js';
import {
  ElementI18nController,
  isRtlLocale,
  registerOdvLocale,
  resolveComposedLang,
  resolveLocaleCode,
  resolveUiDir,
  unregisterOdvLocale,
} from '../src/i18n.js';
import {
  A11Y_MEDIA_QUERIES,
  DEFAULT_MEDIA_STATE,
  createA11yMediaWatcher,
  normalizeLineSpacing,
  normalizeTextScale,
  normalizeThemeAndContrast,
  normalizeViewMode,
  resolveA11yState,
  type MediaQueryState,
} from '../src/a11y.js';

// A DOM implementation for the composed-tree and documentElement checks. The code under
// test only uses the Node/Element API, so a standalone window keeps this file in the
// default node environment (no globals are patched).
const dom = new Window();
const doc = dom.document;

const LOCALES: Record<string, Partial<OdvElementMessages>> = {
  ar: AR,
  de: DE,
  es: ES,
  fr: FR,
  ja: JA,
  zh: ZH,
};

const EN_KEYS = Object.keys(EN_MESSAGES).sort();

const placeholdersOf = (template: string): string[] =>
  [...template.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)].map((m) => m[1] ?? '').sort();

const ORIGINAL_DIR = doc.documentElement.getAttribute('dir');
const ORIGINAL_LANG = doc.documentElement.getAttribute('lang');

afterEach(() => {
  for (const code of ['ko', 'de', 'pt-BR']) unregisterOdvLocale(code);
  if (ORIGINAL_DIR === null) doc.documentElement.removeAttribute('dir');
  else doc.documentElement.setAttribute('dir', ORIGINAL_DIR);
  if (ORIGINAL_LANG === null) doc.documentElement.removeAttribute('lang');
  else doc.documentElement.setAttribute('lang', ORIGINAL_LANG);
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Dictionary parity
// ---------------------------------------------------------------------------

describe('message dictionaries', () => {
  it('English inline dictionary covers every required key family', () => {
    for (const prefix of [
      'region.',
      'status.',
      'mode.',
      'error.',
      'readerNav.',
      'export.',
      'structure.',
    ]) {
      expect(EN_KEYS.some((k) => k.startsWith(prefix)), prefix).toBe(true);
    }
    expect(EN_KEYS.length).toBeGreaterThanOrEqual(40);
    for (const key of EN_KEYS) {
      const value: string = EN_MESSAGES[key as keyof OdvElementMessages] ?? '';
      expect(value.trim(), key).not.toBe('');
    }
  });

  it('English defines all six Arabic plural categories so the key set is shared', () => {
    for (const category of ['zero', 'one', 'two', 'few', 'many', 'other']) {
      expect(EN_KEYS).toContain(`status.loaded_${category}`);
    }
  });

  it.each(Object.keys(LOCALES))('%s has exactly the English key set', (code) => {
    expect(Object.keys(LOCALES[code] ?? {}).sort()).toEqual(EN_KEYS);
  });

  it.each(Object.keys(LOCALES))('%s has non-empty values for every key', (code) => {
    for (const key of EN_KEYS) {
      const value = LOCALES[code]?.[key as keyof OdvElementMessages];
      expect(typeof value, `${code}:${key}`).toBe('string');
      expect(value?.trim(), `${code}:${key}`).not.toBe('');
    }
  });

  it.each(Object.keys(LOCALES))('%s keeps the same {{placeholders}} as English per key', (code) => {
    for (const key of EN_KEYS) {
      const en: string = EN_MESSAGES[key as keyof OdvElementMessages] ?? '';
      const localized = LOCALES[code]?.[key as keyof OdvElementMessages] ?? '';
      expect(placeholdersOf(localized), `${code}:${key}`).toEqual(placeholdersOf(en));
    }
  });

  it('Arabic plural categories all exist and are distinct from the English form', () => {
    for (const category of ['zero', 'one', 'two', 'few', 'many', 'other']) {
      expect(AR[`status.loaded_${category}` as keyof OdvElementMessages]).toContain('{{count}}');
    }
    expect(AR['status.loaded_two']).not.toBe(AR['status.loaded_other']);
    expect(AR['status.loaded_few']).not.toBe(AR['status.loaded_one']);
  });

  it('lazy builtin chunks load and merge over English', async () => {
    const controller = new ElementI18nController({ config: { locale: 'de' } });
    expect(controller.state.loading).toBe(true);
    await controller.ready;
    expect(controller.state.loading).toBe(false);
    expect(controller.state.dictionaryLocale).toBe('de');
    expect(controller.t('mode.reader')).toBe(DE['mode.reader']);
    controller.dispose();
  });

  it('English locale is resolved synchronously with no loading phase', () => {
    const controller = new ElementI18nController({ config: { locale: 'en' } });
    expect(controller.state.loading).toBe(false);
    expect(controller.state.dictionaryLocale).toBe('en');
    expect(controller.t('mode.pages')).toBe('Pages');
    controller.dispose();
  });
});

// ---------------------------------------------------------------------------
// Overrides, custom locales, loaders
// ---------------------------------------------------------------------------

describe('message overrides and custom locales', () => {
  it('flat partial overrides change only the given keys', () => {
    const controller = new ElementI18nController({
      config: { messages: { 'mode.pages': 'Sheets' } },
    });
    expect(controller.t('mode.pages')).toBe('Sheets');
    expect(controller.t('mode.reader')).toBe(EN_MESSAGES['mode.reader']);
    controller.dispose();
  });

  it('flat overrides apply on top of a lazily loaded builtin locale', async () => {
    const controller = new ElementI18nController({
      config: { locale: 'de', messages: { 'common.close': 'Zumachen' } },
    });
    await controller.ready;
    expect(controller.t('common.close')).toBe('Zumachen');
    expect(controller.t('mode.reader')).toBe(DE['mode.reader']);
    controller.dispose();
  });

  it('locale-keyed maps supply a custom locale and fall back to English per key', async () => {
    const controller = new ElementI18nController({
      config: {
        locale: 'ko',
        messages: { ko: { 'mode.pages': '페이지', 'common.close': '닫기' } },
      },
    });
    await controller.ready;
    expect(controller.t('mode.pages')).toBe('페이지');
    expect(controller.t('common.close')).toBe('닫기');
    expect(controller.t('mode.reader')).toBe(EN_MESSAGES['mode.reader']);
    expect(controller.state.dictionaryLocale).toBeNull();
    controller.dispose();
  });

  it('a keyed map for another locale is ignored', () => {
    const controller = new ElementI18nController({
      config: { locale: 'en', messages: { ko: { 'mode.pages': '페이지' } } },
    });
    expect(controller.t('mode.pages')).toBe('Pages');
    controller.dispose();
  });

  it('base-language keyed entries apply to a regional tag, and the exact tag wins', async () => {
    const base = new ElementI18nController({
      config: { locale: 'pt-BR', messages: { pt: { 'mode.pages': 'Páginas (pt)' } } },
    });
    expect(base.t('mode.pages')).toBe('Páginas (pt)');
    base.dispose();

    const exact = new ElementI18nController({
      config: {
        locale: 'pt-BR',
        messages: {
          pt: { 'mode.pages': 'Páginas (pt)' },
          'pt-BR': { 'mode.pages': 'Páginas (pt-BR)' },
        },
      },
    });
    expect(exact.t('mode.pages')).toBe('Páginas (pt-BR)');
    exact.dispose();
  });

  it('keyed entries beat flat entries for the same key', () => {
    const controller = new ElementI18nController({
      config: {
        locale: 'ko',
        messages: { 'mode.pages': 'flat', ko: { 'mode.pages': 'keyed' } },
      },
    });
    expect(controller.t('mode.pages')).toBe('keyed');
    controller.dispose();
  });

  it('custom.* keys interpolate with params', () => {
    const controller = new ElementI18nController({
      config: { messages: { 'custom.greeting': 'Hi {{name}}' } },
    });
    expect(controller.t('custom.greeting' as keyof OdvElementMessages, { name: 'Ada' })).toBe(
      'Hi Ada',
    );
    controller.dispose();
  });

  it('unknown keys return the key and missing params keep their placeholder', () => {
    const controller = new ElementI18nController();
    expect(controller.t('custom.missing' as keyof OdvElementMessages)).toBe('custom.missing');
    expect(controller.t('status.pageOf', { current: 2 })).toBe('Page 2 of {{total}}');
    controller.dispose();
  });

  it('registerOdvLocale supplies a dictionary for a tag and unregister removes it', async () => {
    registerOdvLocale('ko', { 'mode.reader': '리더' });
    const controller = new ElementI18nController({ config: { locale: 'ko' } });
    await controller.ready;
    expect(controller.t('mode.reader')).toBe('리더');
    expect(controller.t('mode.pages')).toBe('Pages');
    expect(controller.state.dictionaryLocale).toBe('ko');

    expect(unregisterOdvLocale('ko')).toBe(true);
    const after = new ElementI18nController({ config: { locale: 'ko' } });
    expect(after.t('mode.reader')).toBe('Reader');
    controller.dispose();
    after.dispose();
  });

  it('registerOdvLocale layers over a builtin dictionary instead of replacing it', async () => {
    registerOdvLocale('de', { 'mode.pages': 'Registriert' });
    const controller = new ElementI18nController({ config: { locale: 'de' } });
    await controller.ready;
    expect(controller.t('mode.pages')).toBe('Registriert');
    expect(controller.t('mode.reader')).toBe(DE['mode.reader']);
    controller.dispose();
  });

  it('registerOdvLocale rejects invalid tags', () => {
    expect(() => registerOdvLocale('not a tag!!', { 'mode.pages': 'x' })).toThrow(RangeError);
  });

  it('localeLoader is called for the requested tag and its dictionary is used', async () => {
    const loader = vi.fn(async (code: string) =>
      code === 'ko' ? { 'mode.pages': '페이지 (loader)' } : null,
    );
    const controller = new ElementI18nController({
      config: { locale: 'ko', localeLoader: loader },
    });
    await controller.ready;
    expect(loader).toHaveBeenCalledWith('ko');
    expect(controller.t('mode.pages')).toBe('페이지 (loader)');
    expect(controller.state.dictionaryLocale).toBe('ko');
    controller.dispose();
  });

  it('localeLoader partials layer over the builtin dictionary for that locale', async () => {
    const loader = vi.fn(() => ({ 'mode.pages': 'Custom pages' }));
    const controller = new ElementI18nController({
      config: { locale: 'de', localeLoader: loader },
    });
    await controller.ready;
    expect(controller.t('mode.pages')).toBe('Custom pages');
    expect(controller.t('mode.reader')).toBe(DE['mode.reader']);
    controller.dispose();
  });

  it('a null localeLoader result falls back to the builtin locale', async () => {
    const loader = vi.fn(() => null);
    const controller = new ElementI18nController({
      config: { locale: 'fr', localeLoader: loader },
    });
    await controller.ready;
    expect(loader).toHaveBeenCalledWith('fr');
    expect(controller.t('mode.reader')).toBe(FR['mode.reader']);
    expect(controller.state.loadError).toBeNull();
    controller.dispose();
  });

  it('a throwing localeLoader is reported in loadError and never blocks rendering', async () => {
    const loader = vi.fn(() => Promise.reject(new Error('network down')));
    const controller = new ElementI18nController({
      config: { locale: 'fr', localeLoader: loader },
    });
    await controller.ready;
    expect(controller.state.loadError).toBe('network down');
    expect(controller.state.loading).toBe(false);
    // Built-in French still applies because the loader failure is independent.
    expect(controller.t('mode.reader')).toBe(FR['mode.reader']);
    controller.dispose();
  });

  it('a stale slow load cannot overwrite a newer locale', async () => {
    let releaseDe: ((value: Partial<OdvElementMessages>) => void) | undefined;
    const loader = vi.fn((code: string) =>
      code === 'de'
        ? new Promise<Partial<OdvElementMessages>>((resolve) => {
            releaseDe = resolve;
          })
        : null,
    );
    const controller = new ElementI18nController({
      config: { locale: 'de', localeLoader: loader },
    });
    const newer = controller.setConfig({ locale: 'ja' });
    await newer;
    expect(controller.state.locale).toBe('ja');
    expect(controller.t('mode.reader')).toBe(JA['mode.reader']);

    releaseDe?.({ 'mode.reader': 'STALE' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controller.state.locale).toBe('ja');
    expect(controller.t('mode.reader')).toBe(JA['mode.reader']);
    controller.dispose();
  });

  it('subscribers are notified on each committed state but not for the silent initial one', async () => {
    const onChange = vi.fn();
    const controller = new ElementI18nController({ config: { locale: 'de' }, onChange });
    expect(onChange).not.toHaveBeenCalled();
    await controller.ready;
    expect(onChange).toHaveBeenCalled();
    const last = onChange.mock.calls.at(-1)?.[0];
    expect(last?.dictionaryLocale).toBe('de');
    controller.dispose();
  });

  it('dispose stops notifications and pending loads', async () => {
    const onChange = vi.fn();
    const controller = new ElementI18nController({ config: { locale: 'es' }, onChange });
    controller.dispose();
    await controller.ready;
    expect(onChange).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Intl formatting & plurals
// ---------------------------------------------------------------------------

describe('Intl formatting and plural selection', () => {
  it('interpolated numbers use Intl.NumberFormat for the active locale', () => {
    const controller = new ElementI18nController({ config: { locale: 'en' } });
    expect(controller.t('readerNav.found', { noun: 'Heading', index: 1234, total: 5 })).toBe(
      `Heading ${new Intl.NumberFormat('en').format(1234)} of 5`,
    );
    controller.dispose();
  });

  it('formatNumber matches Intl for German decimal separators', async () => {
    const controller = new ElementI18nController({ config: { locale: 'de' } });
    await controller.ready;
    expect(controller.formatNumber(1234.5)).toBe(new Intl.NumberFormat('de').format(1234.5));
    controller.dispose();
  });

  it('numberFormat options flow into interpolation', () => {
    const controller = new ElementI18nController({
      config: { locale: 'en', numberFormat: { useGrouping: false } },
    });
    expect(controller.tPlural('status.loaded', 1000)).toBe('1000 pages loaded');
    controller.dispose();
  });

  it('dateFormat options flow into formatDate', async () => {
    const options: Intl.DateTimeFormatOptions = {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    };
    const controller = new ElementI18nController({
      config: { locale: 'de', dateFormat: options },
    });
    await controller.ready;
    const date = new Date(Date.UTC(2026, 0, 2));
    expect(controller.formatDate(date)).toBe(new Intl.DateTimeFormat('de', options).format(date));
    expect(controller.formatDate(Number.NaN)).toBe('');
    controller.dispose();
  });

  it('English plurals select one vs other', () => {
    const controller = new ElementI18nController({ config: { locale: 'en' } });
    expect(controller.tPlural('status.loaded', 1)).toBe('1 page loaded');
    expect(controller.tPlural('status.loaded', 2)).toBe('2 pages loaded');
    expect(controller.tPlural('status.loaded', 0)).toBe('0 pages loaded');
    controller.dispose();
  });

  it('Arabic plural forms select zero, one, two, few, many and other correctly', async () => {
    const controller = new ElementI18nController({ config: { locale: 'ar' } });
    await controller.ready;
    const nf = new Intl.NumberFormat('ar');
    const seen: string[] = [];
    for (const n of [0, 1, 2, 3, 11, 100]) {
      const category = new Intl.PluralRules('ar').select(n);
      seen.push(category);
      const expected = (AR[`status.loaded_${category}` as keyof OdvElementMessages] ?? '').replace(
        '{{count}}',
        nf.format(n),
      );
      expect(controller.tPlural('status.loaded', n), `n=${n}`).toBe(expected);
    }
    expect(seen).toEqual(['zero', 'one', 'two', 'few', 'many', 'other']);
    controller.dispose();
  });

  it('interpolated numerals follow Intl default numbering for the locale', async () => {
    const controller = new ElementI18nController({ config: { locale: 'ar-EG' } });
    await controller.ready;
    expect(controller.formatNumber(3)).toBe(new Intl.NumberFormat('ar-EG').format(3));
    controller.dispose();
  });

  it('a non-plural key with numeric placeholders still formats via Intl', async () => {
    const controller = new ElementI18nController({ config: { locale: 'ja' } });
    await controller.ready;
    expect(controller.t('status.pageOf', { current: 2, total: 10 })).toBe('2 / 10 ページ');
    controller.dispose();
  });
});

// ---------------------------------------------------------------------------
// RTL and direction isolation
// ---------------------------------------------------------------------------

describe('direction and RTL handling', () => {
  it('isRtlLocale recognises RTL languages and RTL scripts', () => {
    for (const tag of ['ar', 'ar-EG', 'he', 'fa', 'ur', 'ps', 'sd-Arab']) {
      expect(isRtlLocale(tag), tag).toBe(true);
    }
    for (const tag of ['en', 'en-GB', 'de', 'ja', 'zh-Hant', 'ko', 'fr']) {
      expect(isRtlLocale(tag), tag).toBe(false);
    }
    expect(isRtlLocale(undefined)).toBe(false);
  });

  it('resolveUiDir honours explicit values and otherwise follows the locale', () => {
    expect(resolveUiDir('auto', 'ar')).toBe('rtl');
    expect(resolveUiDir('auto', 'en')).toBe('ltr');
    expect(resolveUiDir('ltr', 'ar')).toBe('ltr');
    expect(resolveUiDir('rtl', 'en')).toBe('rtl');
    expect(resolveUiDir(undefined, 'ar')).toBe('rtl');
  });

  it('chrome direction is a state value and never writes the document', async () => {
    doc.documentElement.setAttribute('dir', 'ltr');
    doc.documentElement.setAttribute('lang', 'en');

    const arabic = new ElementI18nController({ config: { locale: 'ar' } });
    await arabic.ready;
    expect(arabic.state.dir).toBe('rtl');
    expect(doc.documentElement.getAttribute('dir')).toBe('ltr');
    expect(doc.documentElement.getAttribute('lang')).toBe('en');
    arabic.dispose();
  });

  it('an RTL document does not flip English chrome', () => {
    doc.documentElement.setAttribute('dir', 'rtl');
    const english = new ElementI18nController({ config: { locale: 'en', dir: 'auto' } });
    expect(english.state.dir).toBe('ltr');
    expect(doc.documentElement.getAttribute('dir')).toBe('rtl');
    english.dispose();
  });

  it('an explicit dir overrides the locale default for chrome only', async () => {
    const controller = new ElementI18nController({ config: { locale: 'ar', dir: 'ltr' } });
    await controller.ready;
    expect(controller.state.dir).toBe('ltr');
    controller.dispose();
  });
});

// ---------------------------------------------------------------------------
// Composed-tree language inheritance
// ---------------------------------------------------------------------------

describe('composed-tree [lang] resolution', () => {
  // happy-dom elements are structurally DOM-like but not the lib.dom `Node` type.
  type AnyNode = NonNullable<Parameters<typeof resolveComposedLang>[0]>;
  const asNode = (n: unknown): AnyNode => n as AnyNode;

  function hostInside(parentLang: string | null, innerLang: string | null = null) {
    const parent = doc.createElement('div');
    if (parentLang !== null) parent.setAttribute('lang', parentLang);
    const host = doc.createElement('x-odv-host');
    parent.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const section = doc.createElement('section');
    if (innerLang !== null) section.setAttribute('lang', innerLang);
    const inner = doc.createElement('span');
    section.appendChild(inner);
    shadow.appendChild(section);
    return { parent, host: asNode(host), shadow, section, inner: asNode(inner) };
  }

  it('walks out of a shadow root to the host and up the light DOM', () => {
    const { inner, host } = hostInside('ar');
    expect(resolveComposedLang(inner)).toBe('ar');
    expect(resolveComposedLang(host)).toBe('ar');
  });

  it('the nearest lang wins, including one set inside the shadow tree', () => {
    const { inner } = hostInside('ar', 'de');
    expect(resolveComposedLang(inner)).toBe('de');
  });

  it('returns null when no ancestor declares a language', () => {
    const { inner } = hostInside(null);
    expect(resolveComposedLang(inner)).toBeNull();
    expect(resolveComposedLang(null)).toBeNull();
  });

  it('ignores blank lang attributes', () => {
    const { inner } = hostInside('   ');
    expect(resolveComposedLang(inner)).toBeNull();
  });

  it('resolveLocaleCode: auto inherits the composed lang, explicit tags win', () => {
    const { inner } = hostInside('fr');
    expect(resolveLocaleCode('auto', inner)).toBe('fr');
    expect(resolveLocaleCode('ja', inner)).toBe('ja');
    const nav = globalThis.navigator as Navigator & { languages?: string[] };
    const origLang = nav.language;
    const origLangs = nav.languages;
    try {
      Object.defineProperty(nav, 'language', { value: '', configurable: true });
      Object.defineProperty(nav, 'languages', { value: [], configurable: true });
      expect(resolveLocaleCode(undefined, null)).toBe('en');
      expect(resolveLocaleCode('not a tag!!', null)).toBe('en');
    } finally {
      Object.defineProperty(nav, 'language', { value: origLang, configurable: true });
      Object.defineProperty(nav, 'languages', { value: origLangs, configurable: true });
    }
  });

  it('resolveLocaleCode: auto falls back to navigator.languages before English', () => {
    const nav = globalThis.navigator as Navigator & { languages?: string[] };
    const origLang = nav.language;
    const origLangs = nav.languages;
    try {
      Object.defineProperty(nav, 'language', { value: 'en-US', configurable: true });
      Object.defineProperty(nav, 'languages', { value: ['de-DE', 'en-US'], configurable: true });
      expect(resolveLocaleCode('auto', null)).toBe('de-DE');
    } finally {
      Object.defineProperty(nav, 'language', { value: origLang, configurable: true });
      Object.defineProperty(nav, 'languages', { value: origLangs, configurable: true });
    }
  });

  it('a controller hosted inside a shadow tree inherits the ancestor language', async () => {
    const { inner } = hostInside('zh');
    const controller = new ElementI18nController({ host: inner, config: { locale: 'auto' } });
    await controller.ready;
    expect(controller.state.source).toBe('composed-lang');
    expect(controller.state.locale).toBe('zh');
    expect(controller.t('mode.reader')).toBe(ZH['mode.reader']);
    controller.dispose();
  });

  it('setHost and refresh re-resolve after the ancestor language changes', async () => {
    const { parent, inner } = hostInside('en');
    const controller = new ElementI18nController({ host: inner });
    expect(controller.state.locale).toBe('en');
    parent.setAttribute('lang', 'es');
    await controller.refresh();
    expect(controller.state.locale).toBe('es');
    await controller.ready;
    expect(controller.t('mode.reader')).toBe(ES['mode.reader']);
    controller.dispose();
  });
});

// ---------------------------------------------------------------------------
// Accessibility: normalization
// ---------------------------------------------------------------------------

describe('a11y normalization', () => {
  it('legacy theme="high-contrast" maps to dark + high contrast', () => {
    expect(normalizeThemeAndContrast('high-contrast', undefined)).toEqual({
      theme: 'dark',
      contrast: 'high',
    });
    expect(normalizeThemeAndContrast('high-contrast', 'normal')).toEqual({
      theme: 'dark',
      contrast: 'high',
    });
  });

  it('theme and contrast pass through when valid and default to system otherwise', () => {
    expect(normalizeThemeAndContrast('light', 'high')).toEqual({
      theme: 'light',
      contrast: 'high',
    });
    expect(normalizeThemeAndContrast('bogus', 42)).toEqual({
      theme: 'system',
      contrast: 'system',
    });
  });

  it('normalizeViewMode accepts legacy element modes and falls back to pages', () => {
    expect(normalizeViewMode('paginated')).toBe('pages');
    expect(normalizeViewMode('reflow')).toBe('reader');
    expect(normalizeViewMode('reader')).toBe('reader');
    expect(normalizeViewMode('structure')).toBe('structure');
    expect(normalizeViewMode(undefined)).toBe('pages');
    expect(normalizeViewMode('nope')).toBe('pages');
  });

  it('normalizeTextScale accepts multipliers and percentages and clamps to 0.5..3', () => {
    expect(normalizeTextScale(1.25)).toBe(1.25);
    expect(normalizeTextScale('1.25')).toBe(1.25);
    expect(normalizeTextScale('125%')).toBe(1.25);
    expect(normalizeTextScale(' 90% ')).toBe(0.9);
    expect(normalizeTextScale('10%')).toBe(0.5);
    expect(normalizeTextScale(7)).toBe(3);
    expect(normalizeTextScale('400%')).toBe(3);
    expect(normalizeTextScale('abc')).toBe(1);
    expect(normalizeTextScale('1.2abc')).toBe(1);
    expect(normalizeTextScale(undefined)).toBe(1);
  });

  it('normalizeLineSpacing accepts preset names', () => {
    expect(normalizeLineSpacing('comfortable')).toBe(1.5);
    expect(normalizeLineSpacing('loose')).toBe(2);
    expect(normalizeLineSpacing('document')).toBe(1);
  });

  it('normalizeLineSpacing accepts multipliers and percentages and clamps to 1..3', () => {
    expect(normalizeLineSpacing(1.5)).toBe(1.5);
    expect(normalizeLineSpacing('150%')).toBe(1.5);
    expect(normalizeLineSpacing(0.5)).toBe(1);
    expect(normalizeLineSpacing('400%')).toBe(3);
    expect(normalizeLineSpacing(Number.NaN)).toBe(1);
  });

  it('unknown enumerated values fall back to their documented defaults', () => {
    const state = resolveA11yState({
      pdfA11y: 'bogus' as never,
      announcePageChanges: 'assertive',
      keyboardShortcuts: 'bogus' as never,
      focusRing: 'bogus' as never,
      initialFocus: 'first-heading',
    });
    expect(state.pdfA11y).toBe('auto');
    expect(state.announcePageChanges).toBe('assertive');
    expect(state.keyboardShortcuts).toBe('element');
    expect(state.focusRing).toBe('auto');
    expect(state.initialFocus).toBe('first-heading');
  });

  it('ariaLabel is trimmed and blank values become null', () => {
    expect(resolveA11yState({ ariaLabel: '  Viewer  ' }).ariaLabel).toBe('Viewer');
    expect(resolveA11yState({ ariaLabel: '   ' }).ariaLabel).toBeNull();
    expect(resolveA11yState({}).ariaLabel).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Accessibility: resolveA11yState
// ---------------------------------------------------------------------------

describe('resolveA11yState', () => {
  const MEDIA_ON: MediaQueryState = {
    prefersDark: true,
    prefersHighContrast: true,
    forcedColors: false,
    prefersReducedMotion: true,
  };

  it('theme × contrast are orthogonal: explicit values beat conflicting media', () => {
    for (const theme of ['light', 'dark'] as const) {
      for (const contrast of ['normal', 'high'] as const) {
        const state = resolveA11yState({ theme, contrast }, MEDIA_ON);
        expect(state.theme).toBe(theme);
        expect(state.contrast).toBe(contrast);
        const expected =
          contrast === 'high' ? (`high-contrast-${theme}` as const) : theme;
        expect(state.palette, `${theme}/${contrast}`).toBe(expected);
      }
    }
  });

  it('system values defer to prefers-color-scheme and prefers-contrast', () => {
    const dark = resolveA11yState({}, { ...DEFAULT_MEDIA_STATE, prefersDark: true });
    expect(dark.theme).toBe('dark');
    expect(dark.contrast).toBe('normal');
    expect(dark.palette).toBe('dark');

    const hc = resolveA11yState({ contrast: 'system' }, { ...DEFAULT_MEDIA_STATE, prefersHighContrast: true });
    expect(hc.contrast).toBe('high');
    expect(hc.palette).toBe('high-contrast-light');
  });

  it('forced-colors counts as high contrast when contrast is system', () => {
    const forced = resolveA11yState({}, { ...DEFAULT_MEDIA_STATE, forcedColors: true });
    expect(forced.forcedColors).toBe(true);
    expect(forced.contrast).toBe('high');
    expect(forced.palette).toBe('high-contrast-light');

    const explicitNormal = resolveA11yState(
      { contrast: 'normal' },
      { ...DEFAULT_MEDIA_STATE, forcedColors: true },
    );
    expect(explicitNormal.forcedColors).toBe(true);
    expect(explicitNormal.contrast).toBe('normal');
  });

  it('legacy theme="high-contrast" resolves to high-contrast-dark regardless of OS theme', () => {
    const state = resolveA11yState({ theme: 'high-contrast' }, DEFAULT_MEDIA_STATE);
    expect(state.themePreference).toBe('dark');
    expect(state.contrastPreference).toBe('high');
    expect(state.palette).toBe('high-contrast-dark');
  });

  it('textScale "125%" resolves to 1.25 in the resolved state', () => {
    expect(resolveA11yState({ textScale: '125%' }).textScale).toBe(1.25);
    expect(resolveA11yState({ textScale: 1.25 }).textScale).toBe(1.25);
    expect(resolveA11yState({}).textScale).toBe(1);
  });

  it('lineSpacing resolves percentages and clamps', () => {
    expect(resolveA11yState({ lineSpacing: '150%' }).lineSpacing).toBe(1.5);
    expect(resolveA11yState({ lineSpacing: 0.2 }).lineSpacing).toBe(1);
    expect(resolveA11yState({}).lineSpacing).toBe(1);
  });

  it('reducedMotion: system defers to the media query, explicit values override it', () => {
    expect(resolveA11yState({ reducedMotion: 'system' }, MEDIA_ON).reducedMotion).toBe(true);
    expect(resolveA11yState({}, DEFAULT_MEDIA_STATE).reducedMotion).toBe(false);
    expect(
      resolveA11yState({ reducedMotion: 'no-preference' }, MEDIA_ON).reducedMotion,
    ).toBe(false);
    expect(
      resolveA11yState({ reducedMotion: 'reduce' }, DEFAULT_MEDIA_STATE).reducedMotion,
    ).toBe(true);
  });

  it('viewMode normalises legacy values through resolveA11yState', () => {
    expect(resolveA11yState({ viewMode: 'reflow' }).viewMode).toBe('reader');
    expect(resolveA11yState({ viewMode: 'paginated' }).viewMode).toBe('pages');
    expect(resolveA11yState({ mode: 'page-sheet' }).viewMode).toBe('pages');
  });

  it('dyslexiaFont is a strict boolean flag', () => {
    expect(resolveA11yState({ dyslexiaFont: true }).dyslexiaFont).toBe(true);
    expect(resolveA11yState({ dyslexiaFont: 'yes' as unknown as boolean }).dyslexiaFont).toBe(
      false,
    );
    expect(resolveA11yState({}).dyslexiaFont).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Accessibility: media watcher
// ---------------------------------------------------------------------------

class FakeMediaQueryList {
  readonly listeners = new Set<() => void>();
  constructor(
    readonly media: string,
    public matches: boolean,
  ) {}
  addEventListener(type: string, listener: () => void): void {
    if (type === 'change') this.listeners.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    if (type === 'change') this.listeners.delete(listener);
  }
  fire(matches: boolean): void {
    this.matches = matches;
    for (const listener of this.listeners) listener();
  }
}

function fakeWindow(initial: Partial<Record<string, boolean>> = {}) {
  const lists = new Map<string, FakeMediaQueryList>();
  const host = {
    matchMedia: (query: string): MediaQueryList => {
      let list = lists.get(query);
      if (!list) {
        list = new FakeMediaQueryList(query, initial[query] ?? false);
        lists.set(query, list);
      }
      return list as unknown as MediaQueryList;
    },
  };
  return { host, lists };
}

describe('createA11yMediaWatcher', () => {
  it('observes exactly the four spec media queries and reports their state', () => {
    const { host, lists } = fakeWindow({
      [A11Y_MEDIA_QUERIES.prefersDark]: true,
      [A11Y_MEDIA_QUERIES.prefersReducedMotion]: true,
    });
    const watcher = createA11yMediaWatcher(host, () => {});
    expect([...lists.keys()].sort()).toEqual(Object.values(A11Y_MEDIA_QUERIES).sort());
    expect(watcher.snapshot()).toEqual({
      prefersDark: true,
      prefersHighContrast: false,
      forcedColors: false,
      prefersReducedMotion: true,
    });
    watcher.dispose();
  });

  it('calls onChange with a fresh snapshot when any query flips', () => {
    const { host, lists } = fakeWindow();
    const onChange = vi.fn();
    const watcher = createA11yMediaWatcher(host, onChange);
    lists.get(A11Y_MEDIA_QUERIES.forcedColors)?.fire(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ forcedColors: true });
    watcher.dispose();
  });

  it('dispose removes every listener and ignores later changes', () => {
    const { host, lists } = fakeWindow();
    const onChange = vi.fn();
    const watcher = createA11yMediaWatcher(host, onChange);
    for (const list of lists.values()) expect(list.listeners.size).toBe(1);
    watcher.dispose();
    watcher.dispose();
    for (const list of lists.values()) expect(list.listeners.size).toBe(0);
    lists.get(A11Y_MEDIA_QUERIES.prefersDark)?.fire(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('without matchMedia every flag is false and nothing throws', () => {
    const onChange = vi.fn();
    const watcher = createA11yMediaWatcher(undefined, onChange);
    expect(watcher.snapshot()).toEqual(DEFAULT_MEDIA_STATE);
    expect(() => watcher.dispose()).not.toThrow();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('falls back to addListener/removeListener on older MediaQueryList implementations', () => {
    // An array, not a Set: each of the four lists registers the same listener reference.
    const registrations: Array<() => void> = [];
    const host = {
      matchMedia: () =>
        ({
          matches: false,
          addListener: (l: () => void) => registrations.push(l),
          removeListener: (l: () => void) => {
            registrations.splice(registrations.indexOf(l), 1);
          },
        }) as unknown as MediaQueryList,
    };
    const onChange = vi.fn();
    const watcher = createA11yMediaWatcher(host, onChange);
    expect(registrations.length).toBe(4);
    watcher.dispose();
    expect(registrations.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Guard rails: no host side effects
// ---------------------------------------------------------------------------

describe('side-effect boundaries', () => {
  it.each(['i18n.ts', 'a11y.ts'])(
    '%s never touches window.location, localStorage or documentElement',
    (file) => {
      const raw = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      // Prose in comments may name these APIs; only executable code is checked.
      const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code).not.toMatch(/window\.location|localStorage|documentElement/);
      expect(code).not.toMatch(/from ['"]i18next['"]/);
    },
  );
});
