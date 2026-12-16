import type { FontDescriptor, FontGenericFamily, OfficeDocumentIR } from '@office-document-viewer/core';

const METRIC_TWIN_NAMES: Readonly<Record<string, string>> = {
  calibri: 'Carlito',
  cambria: 'Caladea',
  arial: 'Liberation Sans',
  'times new roman': 'Liberation Serif',
  'courier new': 'Liberation Mono',
  georgia: 'Gelasio',
  garamond: 'EB Garamond',
  'eb garamond': 'EB Garamond',
  aptos: 'Inter',
  'aptos display': 'Inter',
  'segoe ui': 'Inter',
  'cambria math': 'STIX Two Math',
  'stix two math': 'STIX Two Math',
  'stix two text': 'STIX Two Text',
};

const APTOS_SANS_STACK = "'Aptos', 'Segoe UI', 'Inter', 'Noto Sans', 'Liberation Sans', system-ui, sans-serif";
const PALATINO_STACK =
  "'Palatino', 'Palatino Linotype', 'TeX Gyre Pagella', 'Crimson Pro', 'Liberation Serif', serif";

const OFFICE_FONT_STACKS: Readonly<Record<string, string>> = {
  calibri: "'Calibri', 'Carlito', 'Liberation Sans', system-ui, sans-serif",
  cambria: "'Cambria', 'Caladea', 'Liberation Serif', Georgia, serif",
  arial: "'Arial', 'Liberation Sans', 'Arimo', Helvetica, sans-serif",
  'times new roman': "'Times New Roman', 'Liberation Serif', 'Tinos', Times, serif",
  'courier new': "'Courier New', 'Liberation Mono', 'Cousine', monospace",
  georgia: "'Georgia', 'Gelasio', 'Liberation Serif', serif",
  garamond: "'Garamond', 'EB Garamond', 'Liberation Serif', Georgia, serif",
  'eb garamond': "'EB Garamond', 'Garamond', 'Liberation Serif', Georgia, serif",
  'segoe ui': "'Segoe UI', 'Aptos', 'Inter', 'Noto Sans', 'Liberation Sans', system-ui, sans-serif",
  aptos: APTOS_SANS_STACK,
  'aptos display': "'Aptos Display', 'Aptos', 'Inter', 'Noto Sans', 'Liberation Sans', system-ui, sans-serif",
  inter: "'Inter', 'Aptos', 'Segoe UI', 'Noto Sans', 'Liberation Sans', system-ui, sans-serif",
  'noto sans': "'Noto Sans', 'Inter', 'Aptos', 'Segoe UI', 'Liberation Sans', system-ui, sans-serif",
  'cambria math': "'Cambria Math', 'STIX Two Math', 'STIX Two Text', 'Cambria', 'Caladea', serif",
  'stix two math': "'STIX Two Math', 'Cambria Math', 'STIX Two Text', serif",
  'stix two text': "'STIX Two Text', 'Cambria', 'Caladea', 'Liberation Serif', serif",
  palatino: PALATINO_STACK,
  'palatino linotype': PALATINO_STACK,
  helvetica: "'Helvetica', 'Arial', 'Liberation Sans', sans-serif",
  times: "'Times', 'Times New Roman', 'Liberation Serif', serif",
  'times-roman': "'Times', 'Times New Roman', 'Liberation Serif', serif",
  courier: "'Courier', 'Courier New', 'Liberation Mono', monospace",
  symbol: "'Symbol', sans-serif",
};

function parsePanoseBytes(panose1: string): number[] | undefined {
  const trimmed = panose1.trim();
  if (trimmed === '') return undefined;
  // OOXML w:panose1/@w:val is a 20-char contiguous hex string (10 bytes).
  if (/^[0-9a-fA-F]{20}$/.test(trimmed)) {
    const bytes: number[] = [];
    for (let i = 0; i < 20; i += 2) {
      bytes.push(Number.parseInt(trimmed.slice(i, i + 2), 16));
    }
    return bytes;
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length < 4) return undefined;
  const bytes = parts.map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : Number.NaN));
  if (bytes.some((n) => !Number.isFinite(n))) return undefined;
  return bytes;
}

function genericFamilyFromPanose(panose1: string | undefined): FontGenericFamily | undefined {
  if (panose1 === undefined) return undefined;
  const bytes = parsePanoseBytes(panose1);
  if (bytes === undefined || bytes.length < 4) return undefined;
  const familyKind = bytes[0]!;
  const serifStyle = bytes[1]!;
  const proportion = bytes[3]!;
  if (proportion === 9 && (familyKind === 2 || familyKind === 0)) return 'monospace';
  if (familyKind === 3) return 'cursive';
  if (familyKind === 4) return 'fantasy';
  if (familyKind === 2) {
    // PANOSE-1 bSerifStyle: 2..10 = serif styles (Cove..Triangle), 11..15 = sans-serif styles.
    if (serifStyle >= 2 && serifStyle <= 10) return 'serif';
    return 'sans-serif';
  }
  return undefined;
}

function quoteFontName(name: string): string {
  const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return `'${escaped}'`;
}

function normalizeAltNames(primaryName: string, altNames: readonly string[] | undefined): string[] {
  if (altNames === undefined || altNames.length === 0) return [];
  const seen = new Set<string>([primaryName.trim().toLowerCase()]);
  const result: string[] = [];
  for (const raw of altNames) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    result.push(trimmed);
  }
  return result;
}

function unquoteFontToken(token: string): string {
  const trimmed = token.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).replace(/\\(['"\\])/g, '$1').toLowerCase();
  }
  return trimmed.toLowerCase();
}

/**
 * Metric-compatible Office → open-font fallback stacks for CSS `font-family`.
 */
export function resolveFontStack(
  fontFamily: string,
  genericFamily?: FontGenericFamily,
  pitch?: FontDescriptor['pitch'],
  panose1?: string,
  altNames?: readonly string[],
): string {
  const trimmedPrimary = fontFamily.trim();
  const normalized = trimmedPrimary.toLowerCase();
  const distinctAlts = normalizeAltNames(trimmedPrimary, altNames);
  const quotedAlts = distinctAlts.map(quoteFontName);
  const altLowerSet = new Set(distinctAlts.map((n) => n.toLowerCase()));

  const known = OFFICE_FONT_STACKS[normalized];
  if (known !== undefined) {
    if (quotedAlts.length === 0) {
      return known;
    }
    const tokens = known.split(',').map((t) => t.trim());
    const first = tokens[0]!;
    const rest = tokens.slice(1).filter((t) => !altLowerSet.has(unquoteFontToken(t)));
    return [first, ...quotedAlts, ...rest].join(', ');
  }

  const primary = quoteFontName(trimmedPrimary);
  const leading = quotedAlts.length > 0 ? [primary, ...quotedAlts].join(', ') : primary;
  const effectiveGeneric = genericFamily ?? genericFamilyFromPanose(panose1);
  if (effectiveGeneric !== undefined) {
    return `${leading}, ${effectiveGeneric}`;
  }
  if (pitch === 'fixed') {
    const monoFallbacks = ["'Liberation Mono'", "'Cousine'", 'monospace'].filter(
      (t) => !altLowerSet.has(unquoteFontToken(t)),
    );
    return `${leading}, ${monoFallbacks.join(', ')}`;
  }
  return `${leading}, system-ui, sans-serif`;
}

export function resolveFontStackFromDescriptor(descriptor: FontDescriptor): string {
  return resolveFontStack(
    descriptor.name,
    descriptor.genericFamily,
    descriptor.pitch,
    descriptor.panose1,
    descriptor.altNames,
  );
}

export type FontPlanSource = 'embedded-odttf' | 'metric-twin' | 'open-web' | 'panose-fallback';

export interface FontPlanEntry {
  readonly requestedName: string;
  readonly resolvedStack: string;
  readonly source: FontPlanSource;
  readonly twinName?: string;
}

function hasEmbeddedFont(descriptor: FontDescriptor, doc: OfficeDocumentIR): boolean {
  const embedded = descriptor.embedded;
  if (embedded === undefined) return false;
  const ids = [
    embedded.regularAssetId,
    embedded.boldAssetId,
    embedded.italicAssetId,
    embedded.boldItalicAssetId,
  ];
  return ids.some((id) => id !== undefined && doc.assets[id] !== undefined);
}

function classifyFontSource(
  descriptor: FontDescriptor,
  doc: OfficeDocumentIR,
): Pick<FontPlanEntry, 'source' | 'twinName'> {
  if (hasEmbeddedFont(descriptor, doc)) {
    return { source: 'embedded-odttf' };
  }
  const normalized = descriptor.name.trim().toLowerCase();
  const twin = METRIC_TWIN_NAMES[normalized];
  if (twin !== undefined) {
    return { source: 'metric-twin', twinName: twin };
  }
  if (OFFICE_FONT_STACKS[normalized] !== undefined) {
    return { source: 'open-web' };
  }
  if (descriptor.genericFamily === undefined && genericFamilyFromPanose(descriptor.panose1) !== undefined) {
    return { source: 'panose-fallback' };
  }
  return { source: 'open-web' };
}

/** Summarizes how each document font maps through the CSS font waterfall. */
export function buildFontPlan(doc: OfficeDocumentIR): readonly FontPlanEntry[] {
  return doc.fonts.map((font) => {
    const { source, twinName } = classifyFontSource(font, doc);
    const resolvedStack = resolveFontStackFromDescriptor(font);
    return {
      requestedName: font.name,
      resolvedStack,
      source,
      ...(twinName !== undefined ? { twinName } : {}),
    };
  });
}

export interface FontFaceFactory {
  create(family: string, source: string, descriptors?: FontFaceDescriptors): FontFace;
}

export type FontLoadCleanup = () => void;

function sanitizeCssFontUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('vbscript:')) {
    return undefined;
  }
  const escaped = trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `url("${escaped}")`;
}

/**
 * Inline `@font-face` rules for SSR/HTML when embedded font asset URLs are available.
 */
export function buildEmbeddedFontFaceCss(
  doc: OfficeDocumentIR,
  assetUrls: ReadonlyMap<string, string>,
): string {
  const rules: string[] = [];

  for (const font of doc.fonts) {
    const embedded = font.embedded;
    if (embedded === undefined) {
      continue;
    }

    const family = quoteFontName(font.name);
    const variants: ReadonlyArray<{
      assetId: string | undefined;
      weight?: string;
      style?: string;
    }> = [
      { assetId: embedded.regularAssetId },
      { assetId: embedded.boldAssetId, weight: 'bold' },
      { assetId: embedded.italicAssetId, style: 'italic' },
      { assetId: embedded.boldItalicAssetId, weight: 'bold', style: 'italic' },
    ];

    for (const { assetId, weight, style } of variants) {
      if (assetId === undefined) {
        continue;
      }
      const assetUrl = assetUrls.get(assetId);
      if (assetUrl === undefined) {
        continue;
      }
      const src = sanitizeCssFontUrl(assetUrl);
      if (src === undefined) {
        continue;
      }
      const decls = [`font-family: ${family}`, `src: ${src}`, 'font-display: swap'];
      if (weight !== undefined) {
        decls.push(`font-weight: ${weight}`);
      }
      if (style !== undefined) {
        decls.push(`font-style: ${style}`);
      }
      rules.push(`@font-face{${decls.join(';')}}`);
    }
  }

  return rules.join('');
}

export interface FontLoadWithReady {
  readonly cleanup: FontLoadCleanup;
  readonly ready: Promise<boolean>;
}

/**
 * Registers embedded font assets from the document via the browser `FontFace` API.
 * No-ops in non-DOM / SSR environments.
 */
export function loadEmbeddedFontsWithReady(
  doc: OfficeDocumentIR,
  fontFaceFactory?: FontFaceFactory,
): FontLoadWithReady {
  if (typeof document === 'undefined' || (fontFaceFactory === undefined && typeof FontFace === 'undefined')) {
    return { cleanup: () => {}, ready: Promise.resolve(false) };
  }

  const factory: FontFaceFactory =
    fontFaceFactory ?? {
      create(family: string, source: string, descriptors?: FontFaceDescriptors): FontFace {
        return new FontFace(family, source, descriptors);
      },
    };

  const loaded: FontFace[] = [];
  const loadOutcomes: Promise<boolean>[] = [];

  for (const font of doc.fonts) {
    const embedded = font.embedded;
    if (embedded === undefined) {
      continue;
    }

    const variants: ReadonlyArray<{
      assetId: string | undefined;
      descriptors?: FontFaceDescriptors;
    }> = [
      { assetId: embedded.regularAssetId },
      { assetId: embedded.boldAssetId, descriptors: { weight: 'bold' } },
      { assetId: embedded.italicAssetId, descriptors: { style: 'italic' } },
      { assetId: embedded.boldItalicAssetId, descriptors: { weight: 'bold', style: 'italic' } },
    ];

    for (const { assetId, descriptors } of variants) {
      if (assetId === undefined) {
        continue;
      }
      const asset = doc.assets[assetId];
      if (asset === undefined) {
        continue;
      }
      const blob = new Blob([new Uint8Array(asset.bytes)], { type: asset.mimeType });
      const url = URL.createObjectURL(blob);
      const face =
        descriptors !== undefined
          ? factory.create(font.name, `url(${url})`, descriptors)
          : factory.create(font.name, `url(${url})`);
      const outcome = face
        .load()
        .then(() => {
          document.fonts.add(face);
          return true;
        })
        .catch(() => false)
        .finally(() => {
          URL.revokeObjectURL(url);
        });
      loadOutcomes.push(outcome);
      loaded.push(face);
    }
  }

  const ready =
    loadOutcomes.length === 0
      ? Promise.resolve(false)
      : Promise.all(loadOutcomes).then((results) => results.some((ok) => ok));

  return {
    cleanup: () => {
      for (const face of loaded) {
        void document.fonts.delete(face);
      }
    },
    ready,
  };
}

export function loadEmbeddedFonts(
  doc: OfficeDocumentIR,
  fontFaceFactory?: FontFaceFactory,
): FontLoadCleanup {
  return loadEmbeddedFontsWithReady(doc, fontFaceFactory).cleanup;
}