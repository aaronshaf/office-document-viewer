/**
 * Internationalization controller for `<office-document-viewer>` element chrome.
 *
 * Design constraints (see host-fonts-and-element-api-architecture.md §2.1):
 * - Zero runtime dependencies (no i18next). English is inlined; ar/de/es/fr/ja/zh
 *   are lazy ESM chunks.
 * - Never reads `window.location`, never touches `localStorage`, and never
 *   mutates `document.documentElement`. Resolved direction is returned as state
 *   for the element to apply to its own chrome only; document body direction is
 *   owned by the document itself and is intentionally isolated here.
 * - `locale="auto"` walks the composed tree (light DOM and shadow hosts) to find
 *   the nearest `[lang]` ancestor.
 */

import {
  EN_MESSAGES,
  type BuiltinLocaleCode,
  type OdvElementMessages,
  type OdvLocale,
} from './messages.js';

export type OdvI18nDir = 'auto' | 'ltr' | 'rtl';

/** Resolver a host can supply to provide dictionaries for arbitrary locale tags. */
export type OdvLocaleLoader = (
  code: string,
) =>
  | Partial<OdvElementMessages>
  | null
  | undefined
  | Promise<Partial<OdvElementMessages> | null | undefined>;

export interface OdvI18nConfig {
  /** `'auto'` (default) inherits the composed-tree `[lang]`; any BCP-47 tag is used as-is. */
  locale?: OdvLocale;
  /** Direction of element UI chrome only. Never applied to document body direction. */
  dir?: OdvI18nDir;
  /**
   * Either a flat partial dictionary (applied over the active locale) or a
   * locale-keyed map (`{ ko: {...}, 'pt-BR': {...} }`) merged for matching locales.
   * Keyed entries beat flat entries for the same key; both beat the dictionary.
   */
  messages?: Partial<OdvElementMessages> | Readonly<Record<string, Partial<OdvElementMessages>>>;
  numberFormat?: Intl.NumberFormatOptions;
  dateFormat?: Intl.DateTimeFormatOptions;
  /** Consulted after registered dictionaries and before built-in lazy locales. */
  localeLoader?: OdvLocaleLoader;
}

export interface ResolvedI18nState {
  readonly requestedLocale: string;
  /** Canonical BCP-47 tag used for `Intl` formatting and plural selection. */
  readonly locale: string;
  /** Tag whose dictionary was merged, or `null` when only the inline English applies. */
  readonly dictionaryLocale: string | null;
  readonly source: 'explicit' | 'composed-lang' | 'default';
  /** Element UI chrome direction. */
  readonly dir: 'ltr' | 'rtl';
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly messages: Readonly<Record<string, string>>;
  readonly numberFormat: Readonly<Intl.NumberFormatOptions>;
  readonly dateFormat: Readonly<Intl.DateTimeFormatOptions>;
}

// ---------------------------------------------------------------------------
// Registry & lazy built-ins
// ---------------------------------------------------------------------------

const REGISTERED_LOCALES = new Map<string, Record<string, string>>();

const BUILTIN_CODES: ReadonlySet<string> = new Set<BuiltinLocaleCode>([
  'en',
  'de',
  'es',
  'fr',
  'ja',
  'zh',
  'ar',
]);

const BUILTIN_LOADERS: Readonly<
  Record<Exclude<BuiltinLocaleCode, 'en'>, () => Promise<{ MESSAGES: OdvElementMessages }>>
> = {
  ar: () => import('./locales/ar.js'),
  de: () => import('./locales/de.js'),
  es: () => import('./locales/es.js'),
  fr: () => import('./locales/fr.js'),
  ja: () => import('./locales/ja.js'),
  zh: () => import('./locales/zh.js'),
};

/**
 * Register a host-defined dictionary for a locale tag (e.g. `ko`, `pt-BR`).
 * Registered entries are merged over the inline English fallback and take
 * precedence over `localeLoader` and built-in locales for that tag.
 * Calling again for the same tag merges into the existing entry.
 */
export function registerOdvLocale(code: string, messages: Partial<OdvElementMessages>): void {
  const canonical = canonicalTag(code);
  if (canonical === null) {
    throw new RangeError(`registerOdvLocale: invalid locale tag "${code}"`);
  }
  const key = canonical.toLowerCase();
  const merged: Record<string, string> = { ...REGISTERED_LOCALES.get(key) };
  assignStrings(merged, messages);
  REGISTERED_LOCALES.set(key, merged);
}

/** Remove a dictionary previously added with {@link registerOdvLocale}. */
export function unregisterOdvLocale(code: string): boolean {
  const canonical = canonicalTag(code);
  return canonical !== null && REGISTERED_LOCALES.delete(canonical.toLowerCase());
}

// ---------------------------------------------------------------------------
// Locale resolution
// ---------------------------------------------------------------------------

const RTL_LANGUAGES: ReadonlySet<string> = new Set([
  'ar',
  'arc',
  'dv',
  'fa',
  'he',
  'iw',
  'ku',
  'ps',
  'sd',
  'ug',
  'ur',
  'yi',
]);

const RTL_SCRIPTS: ReadonlySet<string> = new Set([
  'Adlm',
  'Arab',
  'Hebr',
  'Mand',
  'Nkoo',
  'Rohg',
  'Samr',
  'Syrc',
  'Thaa',
]);

/** Whether a locale's script/language reads right-to-left. */
export function isRtlLocale(locale: string | null | undefined): boolean {
  if (!locale) return false;
  const tag = canonicalTag(locale) ?? locale;
  if (RTL_LANGUAGES.has(baseLanguage(tag))) return true;
  try {
    const script = new Intl.Locale(tag).maximize().script;
    return script !== undefined && RTL_SCRIPTS.has(script);
  } catch {
    return false;
  }
}

/** Element UI chrome direction for a preference and resolved locale. */
export function resolveUiDir(pref: OdvI18nDir | undefined, locale: string): 'ltr' | 'rtl' {
  if (pref === 'ltr' || pref === 'rtl') return pref;
  return isRtlLocale(locale) ? 'rtl' : 'ltr';
}

/**
 * Nearest `[lang]` value in the composed tree. Crosses shadow boundaries by
 * stepping from a shadow root to its host, so a host inside `<div lang="ar">`
 * inherits `ar` even from within its own shadow tree.
 */
export function resolveComposedLang(node: Node | null | undefined): string | null {
  let current: Node | null | undefined = node;
  while (current) {
    if (current.nodeType === 1) {
      const lang = (current as Element).getAttribute('lang');
      if (lang !== null && lang.trim() !== '') return lang.trim();
    }
    current = composedParent(current);
  }
  return null;
}

/**
 * Resolve the locale a requested value maps to. `'auto'` (or missing) walks the
 * composed tree from `hostEl`, falling back to `'en'`.
 */
export function resolveLocaleCode(
  requested: OdvLocale | string | null | undefined,
  hostEl?: Node | null,
): string {
  return resolveLocaleWithSource(requested, hostEl).locale;
}

interface LocaleResolution {
  readonly locale: string;
  readonly source: ResolvedI18nState['source'];
}

/** Best-effort browser locale list without reading `window.location`. */
export function resolveNavigatorLocale(): string | null {
  if (typeof navigator === 'undefined') {
    return null;
  }
  const languages = navigator.languages;
  if (Array.isArray(languages)) {
    for (const tag of languages) {
      const canonical = canonicalTag(tag);
      if (canonical !== null) {
        return canonical;
      }
    }
  }
  return canonicalTag(navigator.language);
}

function resolveLocaleWithSource(
  requested: OdvLocale | string | null | undefined,
  hostEl: Node | null | undefined,
): LocaleResolution {
  if (requested && requested !== 'auto') {
    const explicit = canonicalTag(requested);
    if (explicit !== null) return { locale: explicit, source: 'explicit' };
  }
  const composed = canonicalTag(resolveComposedLang(hostEl));
  if (composed !== null) return { locale: composed, source: 'composed-lang' };
  const navigatorLocale = resolveNavigatorLocale();
  if (navigatorLocale !== null) {
    return { locale: navigatorLocale, source: 'default' };
  }
  return { locale: 'en', source: 'default' };
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

export interface ElementI18nControllerOptions {
  /** Element (or any node inside its shadow tree) used for `locale="auto"` resolution. */
  host?: Node | null;
  config?: OdvI18nConfig;
  onChange?: (state: ResolvedI18nState) => void;
}

interface Formatters {
  readonly number: Intl.NumberFormat;
  readonly date: Intl.DateTimeFormat;
  readonly plural: Intl.PluralRules;
}

interface Resolution {
  readonly locale: string;
  readonly source: ResolvedI18nState['source'];
  readonly dir: 'ltr' | 'rtl';
  readonly candidates: readonly string[];
  readonly dict: Partial<OdvElementMessages> | null;
  readonly dictionaryLocale: string | null;
  readonly loading: boolean;
  readonly loadError: string | null;
}

export class ElementI18nController {
  #host: Node | null;
  #config: OdvI18nConfig;
  #state: ResolvedI18nState;
  #formatters: Formatters;
  #onChange: ((state: ResolvedI18nState) => void) | undefined;
  #generation = 0;
  #disposed = false;
  #pending: Promise<ResolvedI18nState>;

  constructor(options: ElementI18nControllerOptions = {}) {
    this.#host = options.host ?? null;
    this.#config = { ...options.config };
    this.#formatters = createFormatters('en');
    this.#state = undefined as unknown as ResolvedI18nState;
    // The synchronous first commit is silent: the caller has not received a state yet.
    // Later commits (including an async locale load) notify `onChange` as usual.
    const handler = options.onChange;
    this.#onChange = undefined;
    this.#pending = this.#apply();
    this.#onChange = handler;
  }

  /** Latest resolved state. Synchronous; may still be `loading` for lazy locales. */
  get state(): ResolvedI18nState {
    return this.#state;
  }

  /** Resolves when the most recently requested configuration has been applied. */
  get ready(): Promise<ResolvedI18nState> {
    return this.#pending;
  }

  /** Shallow-merge a partial configuration and re-resolve. Keys set to `undefined` are removed. */
  setConfig(patch: OdvI18nConfig): Promise<ResolvedI18nState> {
    const target = this.#config as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(patch as unknown as Record<string, unknown>)) {
      if (value === undefined) delete target[key];
      else target[key] = value;
    }
    this.#pending = this.#apply();
    return this.#pending;
  }

  /** Re-resolve against a (possibly new) host, e.g. after an ancestor's `lang` changed. */
  setHost(host: Node | null): Promise<ResolvedI18nState> {
    this.#host = host;
    this.#pending = this.#apply();
    return this.#pending;
  }

  /** Re-resolve against the current host without changing configuration. */
  refresh(): Promise<ResolvedI18nState> {
    this.#pending = this.#apply();
    return this.#pending;
  }

  /**
   * Translate a message key. Unknown keys return the key itself. Placeholders
   * `{{name}}` are replaced from `params`; numbers use `Intl.NumberFormat`,
   * dates use `Intl.DateTimeFormat`. Missing params leave the placeholder intact.
   */
  t(key: keyof OdvElementMessages, params?: Readonly<Record<string, unknown>>): string {
    const template = this.#state.messages[key as string] ?? EN_MESSAGES[key] ?? (key as string);
    return interpolate(template, params, this.#formatters);
  }

  /**
   * Plural-aware lookup: selects `${baseKey}_${category}` via `Intl.PluralRules`
   * for the active locale, falling back to `${baseKey}_other` and then English.
   * `count` is always available as `{{count}}`.
   */
  tPlural(baseKey: string, count: number, params?: Readonly<Record<string, unknown>>): string {
    const category = this.#formatters.plural.select(count);
    const messages = this.#state.messages;
    const template =
      messages[`${baseKey}_${category}`] ??
      messages[`${baseKey}_other`] ??
      EN_MESSAGES[`${baseKey}_${category}` as keyof OdvElementMessages] ??
      EN_MESSAGES[`${baseKey}_other` as keyof OdvElementMessages] ??
      baseKey;
    return interpolate(template, { ...params, count }, this.#formatters);
  }

  formatNumber(value: number): string {
    return this.#formatters.number.format(value);
  }

  formatDate(value: Date | number): string {
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? '' : this.#formatters.date.format(date);
  }

  /** Cancel pending loads and stop notifying. Safe to call more than once. */
  dispose(): void {
    this.#disposed = true;
    this.#generation += 1;
    this.#onChange = undefined;
  }

  // -- internals -----------------------------------------------------------

  #apply(): Promise<ResolvedI18nState> {
    if (this.#disposed) return Promise.resolve(this.#state);
    const generation = ++this.#generation;
    const { locale, source } = resolveLocaleWithSource(this.#config.locale, this.#host);
    const candidates = localeCandidates(locale);
    const base = { locale, source, dir: resolveUiDir(this.#config.dir, locale), candidates };

    const needsAsync = this.#config.localeLoader !== undefined || candidates.some(isLazyBuiltin);
    // Registered dictionaries and the inline English are available synchronously, so a
    // purely registered or English locale is fully resolved before this method returns.
    const synchronous = finalizeDictionary(candidates, initialLayers(candidates));
    if (!needsAsync) {
      this.#commit(generation, {
        ...base,
        dict: synchronous.dict,
        dictionaryLocale: synchronous.dictionaryLocale,
        loading: false,
        loadError: null,
      });
      return Promise.resolve(this.#state);
    }

    this.#commit(generation, {
      ...base,
      dict: synchronous.dict,
      dictionaryLocale: synchronous.dictionaryLocale,
      loading: true,
      loadError: null,
    });
    return this.#loadDictionary(candidates).then((loaded) => {
      this.#commit(generation, {
        ...base,
        dict: loaded.dict,
        dictionaryLocale: loaded.dictionaryLocale,
        loading: false,
        loadError: loaded.loadError,
      });
      return this.#state;
    });
  }

  /**
   * Collect every layer for the candidate chain. Within one candidate the order is
   * built-in < localeLoader < registered; across candidates the exact tag beats its
   * base language (see {@link finalizeDictionary}). A failing loader or lazy chunk
   * is recorded in `loadError` and never blocks the other layers.
   */
  async #loadDictionary(candidates: readonly string[]): Promise<LoadedDictionary> {
    // Registry layers are added last, after the awaits, so built-in and loader layers
    // can never shadow an explicit registration for the same tag.
    const layers = englishMarkers(candidates);
    const loader = this.#config.localeLoader;
    let loadError: string | null = null;
    for (const candidate of candidates) {
      const builtin = builtinCodeFor(candidate);
      if (builtin !== null && builtin !== 'en') {
        try {
          addLayer(layers, candidate, (await BUILTIN_LOADERS[builtin]()).MESSAGES);
        } catch (error) {
          loadError = describeError(error);
        }
      }
      if (loader) {
        try {
          const loaded = await loader(candidate);
          if (loaded && typeof loaded === 'object') addLayer(layers, candidate, loaded);
        } catch (error) {
          loadError = describeError(error);
        }
      }
    }
    // Re-read registrations after the awaits so a registration made meanwhile still applies.
    for (const candidate of candidates) {
      const registered = REGISTERED_LOCALES.get(candidate);
      if (registered) addLayer(layers, candidate, registered);
    }
    return { ...finalizeDictionary(candidates, layers), loadError };
  }

  #commit(generation: number, resolution: Resolution): void {
    if (this.#disposed || generation !== this.#generation) return;
    this.#formatters = createFormatters(
      resolution.locale,
      this.#config.numberFormat,
      this.#config.dateFormat,
    );
    const next: ResolvedI18nState = Object.freeze({
      requestedLocale: this.#config.locale ?? 'auto',
      locale: resolution.locale,
      dictionaryLocale: resolution.dictionaryLocale,
      source: resolution.source,
      dir: resolution.dir,
      loading: resolution.loading,
      loadError: resolution.loadError,
      messages: buildMessages(resolution.dict, this.#config, resolution.candidates),
      numberFormat: Object.freeze({ ...this.#config.numberFormat }),
      dateFormat: Object.freeze({ ...this.#config.dateFormat }),
    });
    this.#state = next;
    this.#onChange?.(next);
  }
}

interface LoadedDictionary {
  readonly dict: Partial<OdvElementMessages> | null;
  readonly dictionaryLocale: string | null;
  readonly loadError: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

function canonicalTag(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  try {
    return Intl.getCanonicalLocales(trimmed)[0] ?? null;
  } catch {
    return null;
  }
}

function baseLanguage(tag: string): string {
  return (tag.split('-')[0] ?? tag).toLowerCase();
}

/** Lowercased tag, then its base language when different (most specific first). */
function localeCandidates(tag: string): string[] {
  const lower = tag.toLowerCase();
  const base = baseLanguage(lower);
  return base === lower ? [lower] : [lower, base];
}

function builtinCodeFor(candidate: string): BuiltinLocaleCode | null {
  return BUILTIN_CODES.has(candidate) ? (candidate as BuiltinLocaleCode) : null;
}

function isLazyBuiltin(candidate: string): boolean {
  const builtin = builtinCodeFor(candidate);
  return builtin !== null && builtin !== 'en';
}

type LayerMap = Map<string, Partial<OdvElementMessages>[]>;

function addLayer(layers: LayerMap, candidate: string, layer: Partial<OdvElementMessages>): void {
  const list = layers.get(candidate) ?? [];
  list.push(layer);
  layers.set(candidate, list);
}

/**
 * Synchronously known layers: registered dictionaries, plus a marker for the inline
 * English so `dictionaryLocale` can report `'en'` without loading anything.
 */
function initialLayers(candidates: readonly string[]): LayerMap {
  const layers = englishMarkers(candidates);
  for (const candidate of candidates) {
    const registered = REGISTERED_LOCALES.get(candidate);
    if (registered) addLayer(layers, candidate, registered);
  }
  return layers;
}

function englishMarkers(candidates: readonly string[]): LayerMap {
  const layers: LayerMap = new Map();
  for (const candidate of candidates) {
    if (builtinCodeFor(candidate) === 'en') layers.set(candidate, []);
  }
  return layers;
}

/**
 * Fold layers into one dictionary, least specific candidate first so the exact tag
 * overrides its base language. `dictionaryLocale` is the most specific candidate that
 * contributed anything.
 */
function finalizeDictionary(
  candidates: readonly string[],
  layers: LayerMap,
): { dict: Partial<OdvElementMessages> | null; dictionaryLocale: string | null } {
  const dict: Record<string, string> = {};
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    for (const layer of layers.get(candidates[i] ?? '') ?? []) assignStrings(dict, layer);
  }
  const dictionaryLocale = candidates.find((c) => layers.has(c)) ?? null;
  return {
    dict: dictionaryLocale === null ? null : (dict as Partial<OdvElementMessages>),
    dictionaryLocale,
  };
}

function composedParent(node: Node): Node | null {
  if (node.parentElement) return node.parentElement;
  if (typeof node.getRootNode !== 'function') {
    return null;
  }
  const root = node.getRootNode() as ShadowRoot | undefined;
  return root?.host ?? null;
}

function assignStrings(target: Record<string, string>, source: object | null | undefined): void {
  if (!source) return;
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (typeof value === 'string') target[key] = value;
  }
}

function buildMessages(
  dict: Partial<OdvElementMessages> | null,
  config: OdvI18nConfig,
  candidates: readonly string[],
): Readonly<Record<string, string>> {
  const merged: Record<string, string> = {};
  assignStrings(merged, EN_MESSAGES);
  assignStrings(merged, dict);

  const flat: Record<string, string> = {};
  const keyed = new Map<string, Record<string, string>>();
  const input = config.messages as Record<string, unknown> | undefined;
  if (input && typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) {
      if (typeof value === 'string') {
        flat[key] = value;
      } else if (value && typeof value === 'object') {
        const tag = key.trim().toLowerCase();
        const entry = keyed.get(tag) ?? {};
        assignStrings(entry, value);
        keyed.set(tag, entry);
      }
    }
  }
  assignStrings(merged, flat);
  // Least specific first so the exact tag overrides its base language.
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = keyed.get(candidates[i] ?? '');
    if (entry) assignStrings(merged, entry);
  }
  return Object.freeze(merged);
}

function createFormatters(
  locale: string,
  numberFormat?: Intl.NumberFormatOptions,
  dateFormat?: Intl.DateTimeFormatOptions,
): Formatters {
  return {
    number: safely(
      () => new Intl.NumberFormat(locale, numberFormat),
      () => new Intl.NumberFormat(locale),
    ),
    date: safely(
      () => new Intl.DateTimeFormat(locale, dateFormat),
      () => new Intl.DateTimeFormat(locale),
    ),
    plural: safely(
      () => new Intl.PluralRules(locale),
      () => new Intl.PluralRules('en'),
    ),
  };
}

function safely<T>(make: () => T, fallback: () => T): T {
  try {
    return make();
  } catch {
    return fallback();
  }
}

function interpolate(
  template: string,
  params: Readonly<Record<string, unknown>> | undefined,
  formatters: Formatters,
): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (match: string, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match;
    return formatValue(params[name], formatters);
  });
}

function formatValue(value: unknown, formatters: Formatters): string {
  if (typeof value === 'number') return formatters.number.format(value);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : formatters.date.format(value);
  }
  return String(value);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
