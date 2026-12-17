import {
  collectDocumentFontUsage,
  type OfficeDocumentIR,
} from '@office-document-viewer/core';

export type MetricTwinId =
  | 'arimo'
  | 'caladea'
  | 'carlito'
  | 'cousine'
  | 'crimson-pro'
  | 'eb-garamond'
  | 'fira-sans'
  | 'gelasio'
  | 'inconsolata'
  | 'inter'
  | 'libre-baskerville'
  | 'open-sans'
  | 'stix-two-math'
  | 'stix-two-text'
  | 'tinos';

const METRIC_TWIN_IDS: readonly MetricTwinId[] = [
  'arimo',
  'caladea',
  'carlito',
  'cousine',
  'crimson-pro',
  'eb-garamond',
  'fira-sans',
  'gelasio',
  'inconsolata',
  'inter',
  'libre-baskerville',
  'open-sans',
  'stix-two-math',
  'stix-two-text',
  'tinos',
] as const;

function normalizeFontFamilyName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return '';
  }
  const primary = trimmed.split(',')[0]?.trim() ?? trimmed;
  return primary.replace(/^['"]|['"]$/g, '').toLowerCase();
}

function mapFamilyToMetricTwin(normalized: string): MetricTwinId | null {
  switch (normalized) {
    case 'calibri':
    case 'calibri light':
    case 'carlito':
      return 'carlito';
    case 'cambria':
    case 'caladea':
      return 'caladea';
    case 'times new roman':
    case 'times':
    case 'times-roman':
    case 'timesnewroman':
    case 'timesnewromanpsmt':
    case 'liberation serif':
    case 'freeserif':
    case 'deja vu serif':
    case 'tinos':
      return 'tinos';
    case 'arial':
    case 'arialmt':
    case 'arial unicode ms':
    case 'helvetica':
    case 'helvetica neue':
    case 'liberation sans':
    case 'freesans':
    case 'arial narrow':
    case 'arial black':
    case 'deja vu sans':
    case 'dejavu sans':
    case 'tahoma':
    case 'lucida sans':
    case 'lucida sans unicode':
    case 'lucida grande':
    case 'arimo':
      return 'arimo';
    case 'dejavu serif':
      return 'tinos';
    case 'dejavu sans mono':
      return 'cousine';
    case 'source sans pro light':
    case 'source sans pro semibold':
    case 'source sans pro bold':
      return 'inter';
    case 'symbol':
    case 'segoe ui symbol':
      return 'stix-two-math';
    case 'courier new':
    case 'couriernewpsmt':
    case 'courier':
    case 'menlo':
    case 'liberation mono':
    case 'freemono':
    case 'cousine':
      return 'cousine';
    case 'open sans':
    case 'open-sans':
      return 'open-sans';
    case 'consolas':
    case 'inconsolata':
      return 'inconsolata';
    case 'palatino':
    case 'palatino linotype':
    case 'book antiqua':
    case 'crimson pro':
      return 'crimson-pro';
    case 'trebuchet ms':
    case 'fira sans':
      return 'fira-sans';
    case 'baskerville':
    case 'libre baskerville':
      return 'libre-baskerville';
    case 'georgia':
    case 'gelasio':
      return 'gelasio';
    case 'garamond':
    case 'eb garamond':
    case 'eb-garamond':
      return 'eb-garamond';
    case 'aptos':
    case 'aptos display':
    case 'segoe ui':
    case 'inter':
      return 'inter';
    case 'cambria math':
    case 'stix two math':
    case 'stix-two-math':
      return 'stix-two-math';
    case 'stix two text':
    case 'stix-two-text':
    case 'computer modern':
    case 'cmu serif':
    case 'latin modern roman':
    case 'century schoolbook':
    case 'linux libertine g':
    case 'linux libertine':
    case 'source serif pro':
    case 'source serif 4':
      return 'stix-two-text';
    default:
      return null;
  }
}

/**
 * Families already covered by a host-licensed or embedded font.
 * The matching open metric twin is not downloaded.
 * `hostSatisfiedFamilies` is an alias; either or both may be set.
 */
export interface MetricFontLoadOptions {
  readonly satisfiedFamilies?: ReadonlySet<string>;
  readonly hostSatisfiedFamilies?: ReadonlySet<string>;
}

function satisfiedKeys(options: MetricFontLoadOptions | undefined): ReadonlySet<string> {
  const keys = new Set<string>();
  if (options === undefined) {
    return keys;
  }
  for (const source of [options.satisfiedFamilies, options.hostSatisfiedFamilies]) {
    if (source === undefined) {
      continue;
    }
    for (const name of source) {
      const norm = normalizeFontFamilyName(name);
      if (norm !== '') {
        keys.add(norm);
      }
    }
  }
  return keys;
}

function altNamesForFamily(doc: OfficeDocumentIR, normalizedFamily: string): readonly string[] {
  const fonts = doc.fonts ?? [];
  for (const font of fonts) {
    if (normalizeFontFamilyName(font.name) !== normalizedFamily) {
      continue;
    }
    return font.altNames ?? [];
  }
  return [];
}

function considerFamily(raw: string, satisfied: ReadonlySet<string>, found: Set<MetricTwinId>): void {
  const normalized = normalizeFontFamilyName(raw);
  if (normalized === '' || satisfied.has(normalized)) {
    return;
  }
  const twin = mapFamilyToMetricTwin(normalized);
  if (twin === null || satisfied.has(twin)) {
    return;
  }
  found.add(twin);
}

/**
 * Open metric twins for families that `collectDocumentFontUsage` marks actively used.
 * Unused `word/fontTable.xml` entries (`declaredOnly`) do not trigger a download.
 * Alt names are consulted only for an actively used family.
 */
export function detectMetricTwinFamilies(
  doc: OfficeDocumentIR,
  options?: MetricFontLoadOptions,
): MetricTwinId[] {
  const satisfied = satisfiedKeys(options);
  const usage = collectDocumentFontUsage(doc);
  const found = new Set<MetricTwinId>();
  for (const entry of usage.activelyUsed) {
    if (
      satisfied.has(entry.normalizedFamily) ||
      satisfied.has(normalizeFontFamilyName(entry.family))
    ) {
      continue;
    }
    considerFamily(entry.family, satisfied, found);
    for (const alt of altNamesForFamily(doc, entry.normalizedFamily)) {
      considerFamily(alt, satisfied, found);
    }
  }
  return METRIC_TWIN_IDS.filter((id) => found.has(id));
}

/**
 * Lazy per-family loaders. Each import is a separate CSS chunk, pulled in only when a
 * document references the family. The full (not `latin-*`) CSS files carry every subset
 * (latin-ext, greek, cyrillic, hebrew, vietnamese…) behind `unicode-range`, so browsers fetch
 * a subset's woff2 only when a glyph in that range is actually rendered.
 */
async function defaultMetricFontLoader(id: MetricTwinId): Promise<void> {
  switch (id) {
    case 'carlito':
      await Promise.all([
        import('@fontsource/carlito/400.css'),
        import('@fontsource/carlito/400-italic.css'),
        import('@fontsource/carlito/700.css'),
        import('@fontsource/carlito/700-italic.css'),
      ]);
      break;
    case 'caladea':
      await Promise.all([
        import('@fontsource/caladea/400.css'),
        import('@fontsource/caladea/400-italic.css'),
        import('@fontsource/caladea/700.css'),
        import('@fontsource/caladea/700-italic.css'),
      ]);
      break;
    case 'tinos':
      await Promise.all([
        import('@fontsource/tinos/400.css'),
        import('@fontsource/tinos/400-italic.css'),
        import('@fontsource/tinos/700.css'),
        import('@fontsource/tinos/700-italic.css'),
      ]);
      break;
    case 'arimo':
      await Promise.all([
        import('@fontsource/arimo/400.css'),
        import('@fontsource/arimo/400-italic.css'),
        import('@fontsource/arimo/700.css'),
        import('@fontsource/arimo/700-italic.css'),
      ]);
      break;
    case 'cousine':
      await Promise.all([
        import('@fontsource/cousine/400.css'),
        import('@fontsource/cousine/400-italic.css'),
        import('@fontsource/cousine/700.css'),
        import('@fontsource/cousine/700-italic.css'),
      ]);
      break;
    case 'gelasio':
      await Promise.all([
        import('@fontsource/gelasio/400.css'),
        import('@fontsource/gelasio/400-italic.css'),
        import('@fontsource/gelasio/700.css'),
        import('@fontsource/gelasio/700-italic.css'),
      ]);
      break;
    case 'inter':
      await Promise.all([
        import('@fontsource/inter/400.css'),
        import('@fontsource/inter/400-italic.css'),
        import('@fontsource/inter/700.css'),
        import('@fontsource/inter/700-italic.css'),
      ]);
      break;
    case 'eb-garamond':
      await Promise.all([
        import('@fontsource/eb-garamond/400.css'),
        import('@fontsource/eb-garamond/400-italic.css'),
        import('@fontsource/eb-garamond/700.css'),
        import('@fontsource/eb-garamond/700-italic.css'),
      ]);
      break;
    case 'stix-two-text':
      await Promise.all([
        import('@fontsource/stix-two-text/400.css'),
        import('@fontsource/stix-two-text/400-italic.css'),
        import('@fontsource/stix-two-text/700.css'),
        import('@fontsource/stix-two-text/700-italic.css'),
      ]);
      break;
    case 'crimson-pro':
      await Promise.all([
        import('@fontsource/crimson-pro/400.css'),
        import('@fontsource/crimson-pro/400-italic.css'),
        import('@fontsource/crimson-pro/700.css'),
        import('@fontsource/crimson-pro/700-italic.css'),
      ]);
      break;
    case 'fira-sans':
      await Promise.all([
        import('@fontsource/fira-sans/400.css'),
        import('@fontsource/fira-sans/400-italic.css'),
        import('@fontsource/fira-sans/700.css'),
        import('@fontsource/fira-sans/700-italic.css'),
      ]);
      break;
    case 'libre-baskerville':
      await Promise.all([
        import('@fontsource/libre-baskerville/400.css'),
        import('@fontsource/libre-baskerville/400-italic.css'),
        import('@fontsource/libre-baskerville/700.css'),
        import('@fontsource/libre-baskerville/700-italic.css'),
      ]);
      break;
    case 'open-sans':
      await Promise.all([
        import('@fontsource/open-sans/400.css'),
        import('@fontsource/open-sans/400-italic.css'),
        import('@fontsource/open-sans/700.css'),
        import('@fontsource/open-sans/700-italic.css'),
      ]);
      break;
    case 'inconsolata':
      await Promise.all([
        import('@fontsource/inconsolata/400.css'),
        import('@fontsource/inconsolata/700.css'),
      ]);
      break;
    case 'stix-two-math':
      await import('@fontsource/stix-two-math/400.css');
      break;
    default: {
      const _exhaustive: never = id;
      throw new Error(`Unknown metric font twin: ${String(_exhaustive)}`);
    }
  }
}

const loadCache = new Map<MetricTwinId, Promise<void>>();

/** Clears the default-loader dedupe cache (unit tests only). */
export function resetMetricFontLoadCacheForTests(): void {
  loadCache.clear();
}

export async function ensureMetricFontsForDocument(
  doc: OfficeDocumentIR,
  loaderOrOptions?: ((id: MetricTwinId) => Promise<void>) | MetricFontLoadOptions,
  options?: MetricFontLoadOptions,
): Promise<MetricTwinId[]> {
  const loader = typeof loaderOrOptions === 'function' ? loaderOrOptions : undefined;
  const resolvedOptions = (typeof loaderOrOptions === 'function' ? options : loaderOrOptions) ?? options;
  const families = detectMetricTwinFamilies(doc, resolvedOptions);
  if (families.length === 0) {
    return families;
  }

  const loadFont = loader ?? defaultMetricFontLoader;
  await Promise.all(
    families.map((id) => {
      let pending = loadCache.get(id);
      if (pending === undefined) {
        pending = loadFont(id);
        loadCache.set(id, pending);
      }
      return pending;
    }),
  );
  return families;
}