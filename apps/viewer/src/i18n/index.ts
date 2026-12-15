import i18next, { type i18n as I18nInstance, type TFunction } from 'i18next';
import { initReactI18next } from 'react-i18next';
import ar from './locales/ar.json';
import de from './locales/de.json';
import en from './locales/en.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import ja from './locales/ja.json';
import zh from './locales/zh.json';

export type LanguageCode = 'en' | 'es' | 'fr' | 'de' | 'ja' | 'zh' | 'ar';
export type TextDirection = 'ltr' | 'rtl';

export interface SupportedLanguage {
  readonly code: LanguageCode;
  /** The language's own name, shown in the language switcher. */
  readonly nativeLabel: string;
  readonly englishLabel: string;
  readonly dir: TextDirection;
}

export const SUPPORTED_LANGUAGES: readonly SupportedLanguage[] = [
  { code: 'en', nativeLabel: 'English', englishLabel: 'English', dir: 'ltr' },
  { code: 'es', nativeLabel: 'Español', englishLabel: 'Spanish', dir: 'ltr' },
  { code: 'fr', nativeLabel: 'Français', englishLabel: 'French', dir: 'ltr' },
  { code: 'de', nativeLabel: 'Deutsch', englishLabel: 'German', dir: 'ltr' },
  { code: 'ja', nativeLabel: '日本語', englishLabel: 'Japanese', dir: 'ltr' },
  { code: 'zh', nativeLabel: '中文', englishLabel: 'Chinese', dir: 'ltr' },
  { code: 'ar', nativeLabel: 'العربية', englishLabel: 'Arabic', dir: 'rtl' },
];

export const DEFAULT_LANGUAGE: LanguageCode = 'en';
/** localStorage key holding the language the user explicitly chose. */
export const LANGUAGE_STORAGE_KEY = 'odv:lang';
/** URL query parameter that forces a language for one visit, e.g. `?lang=fr`. */
export const LANGUAGE_QUERY_PARAM = 'lang';

/** Matches a BCP 47 tag or bare code to a supported language by its primary subtag (`es-MX` → `es`). */
export function findSupportedLanguage(raw: unknown): SupportedLanguage | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const primary = raw.trim().toLowerCase().split(/[-_]/)[0];
  return SUPPORTED_LANGUAGES.find((language) => language.code === primary);
}

export function isRtlLanguage(code: string): boolean {
  return findSupportedLanguage(code)?.dir === 'rtl';
}

/** The browser-facing inputs used to pick an initial language. Injectable so tests can run without a DOM. */
export interface LanguageEnvironment {
  readonly search?: string | undefined;
  readonly storage?: { getItem(key: string): string | null } | null | undefined;
  readonly languages?: readonly string[] | undefined;
  readonly language?: string | undefined;
}

export function readBrowserLanguageEnvironment(): LanguageEnvironment {
  const env: {
    search?: string | undefined;
    storage?: { getItem(key: string): string | null } | null | undefined;
    languages?: readonly string[] | undefined;
    language?: string | undefined;
  } = {};
  try {
    if (typeof window !== 'undefined' && window.location) {
      env.search = window.location.search;
    }
  } catch {
    // Some embedded contexts expose no location; fall through to the other sources.
  }
  try {
    if (typeof localStorage !== 'undefined') {
      env.storage = localStorage;
    }
  } catch {
    // Storage can be blocked (privacy modes, sandboxed frames); treat it as absent.
  }
  try {
    if (typeof navigator !== 'undefined') {
      env.languages = Array.isArray(navigator.languages) ? navigator.languages : undefined;
      env.language = typeof navigator.language === 'string' ? navigator.language : undefined;
    }
  } catch {
    // Navigator access can throw in locked-down contexts; the default language applies.
  }
  return env;
}

/**
 * Precedence: `?lang=` → localStorage (`odv:lang`) → navigator languages (primary subtag) → `en`.
 * An unsupported value at any step is skipped, not treated as a final answer.
 */
export function resolveInitialLanguage(env: LanguageEnvironment = readBrowserLanguageEnvironment()): LanguageCode {
  let fromQuery: string | null = null;
  try {
    fromQuery = new URLSearchParams(env.search ?? '').get(LANGUAGE_QUERY_PARAM);
  } catch {
    fromQuery = null;
  }
  const queried = findSupportedLanguage(fromQuery);
  if (queried) {
    return queried.code;
  }

  let stored: string | null = null;
  try {
    stored = env.storage?.getItem(LANGUAGE_STORAGE_KEY) ?? null;
  } catch {
    stored = null;
  }
  const saved = findSupportedLanguage(stored);
  if (saved) {
    return saved.code;
  }

  const candidates = [...(env.languages ?? []), env.language ?? ''];
  for (const candidate of candidates) {
    const matched = findSupportedLanguage(candidate);
    if (matched) {
      return matched.code;
    }
  }
  return DEFAULT_LANGUAGE;
}

function persistLanguage(code: LanguageCode): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, code);
    }
  } catch {
    // Quota or privacy restrictions: the choice still applies for this page view.
  }
}

/** Sets `<html lang>` and `<html dir>` from a resolved language code. No-op without a document. */
export function applyDocumentLanguage(code: string): void {
  if (typeof document === 'undefined' || !document.documentElement) {
    return;
  }
  const resolved = findSupportedLanguage(code)?.code ?? DEFAULT_LANGUAGE;
  document.documentElement.lang = resolved;
  document.documentElement.dir = isRtlLanguage(resolved) ? 'rtl' : 'ltr';
}

const i18n: I18nInstance = i18next.createInstance();

void i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    es: { translation: es },
    fr: { translation: fr },
    de: { translation: de },
    ja: { translation: ja },
    zh: { translation: zh },
    ar: { translation: ar },
  },
  lng: resolveInitialLanguage(),
  fallbackLng: DEFAULT_LANGUAGE,
  supportedLngs: SUPPORTED_LANGUAGES.map((language) => language.code),
  nonExplicitSupportedLngs: false,
  load: 'currentOnly',
  returnNull: false,
  initAsync: false,
  interpolation: { escapeValue: false },
});

applyDocumentLanguage(i18n.language);
i18n.on('languageChanged', (code: string) => {
  applyDocumentLanguage(code);
});

/**
 * Switches the UI language. Only user-initiated calls persist the choice to `odv:lang`;
 * unsupported codes are ignored and resolve with the current language.
 */
export function changeLanguage(raw: string): Promise<TFunction> {
  const language = findSupportedLanguage(raw);
  if (!language) {
    return i18n.changeLanguage(i18n.language);
  }
  persistLanguage(language.code);
  return i18n.changeLanguage(language.code);
}

/** Drops `?lang=` from the address bar so a deliberate switch survives reloads. Keeps router history state. */
export function clearLanguageQueryParam(): void {
  try {
    if (typeof window === 'undefined' || !window.location) {
      return;
    }
    const url = new URL(window.location.href);
    if (!url.searchParams.has(LANGUAGE_QUERY_PARAM)) {
      return;
    }
    url.searchParams.delete(LANGUAGE_QUERY_PARAM);
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  } catch {
    // Address-bar cleanup is cosmetic; a failure here must not block the language change.
  }
}

export default i18n;
