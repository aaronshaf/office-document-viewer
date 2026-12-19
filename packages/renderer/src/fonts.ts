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
  // Croscore / Liberation aliases (PDF + LibreOffice-authored documents).
  helvetica: 'Arimo',
  'helvetica neue': 'Arimo',
  'arial unicode ms': 'Arimo',
  times: 'Tinos',
  'times-roman': 'Tinos',
  courier: 'Cousine',
  menlo: 'Cousine',
  'liberation sans': 'Arimo',
  'liberation serif': 'Tinos',
  'liberation mono': 'Cousine',
  'arial narrow': 'Arimo',
  'arial black': 'Arimo',
  // Office + academic dissertation fonts → bundled open twins.
  'calibri light': 'Carlito',
  consolas: 'Inconsolata',
  'book antiqua': 'Crimson Pro',
  palatino: 'Crimson Pro',
  'palatino linotype': 'Crimson Pro',
  'trebuchet ms': 'Fira Sans',
  'fira sans': 'Fira Sans',
  'crimson pro': 'Crimson Pro',
  inconsolata: 'Inconsolata',
  baskerville: 'Libre Baskerville',
  'libre baskerville': 'Libre Baskerville',
  'computer modern': 'STIX Two Text',
  'cmu serif': 'STIX Two Text',
  'latin modern roman': 'STIX Two Text',
  'century schoolbook': 'STIX Two Text',
  'deja vu serif': 'Tinos',
  'deja vu sans': 'Arimo',
  'open sans': 'Open Sans',
  'source sans pro': 'Inter',
  'source sans 3': 'Inter',
  'source serif pro': 'STIX Two Text',
  'source serif 4': 'STIX Two Text',
  'linux libertine g': 'STIX Two Text',
  'linux libertine': 'STIX Two Text',
  'linux biolinum g': 'Inter',
  opensymbol: 'STIX Two Math',
  freesans: 'Arimo',
  freeserif: 'Tinos',
  freemono: 'Cousine',
  'arialmt': 'Arimo',
  'timesnewroman': 'Tinos',
  'timesnewromanps': 'Tinos',
  'couriernewps': 'Cousine',
  // 100-dissertation audit (Zenodo corpus) — Latin families that fall back unmapped.
  tahoma: 'Arimo',
  verdana: 'Arimo',
  'lucida sans': 'Arimo',
  'lucida sans unicode': 'Arimo',
  'lucida grande': 'Arimo',
  'dejavu sans': 'Arimo',
  'dejavu serif': 'Tinos',
  'dejavu sans mono': 'Cousine',
  'source sans pro light': 'Inter',
  'source sans pro semibold': 'Inter',
  'source sans pro bold': 'Inter',
  symbol: 'STIX Two Math',
  'segoe ui symbol': 'STIX Two Math',
  // CJK families (microsoft yahei, simsun, ms mincho, 源ノ角ゴシック, …) intentionally have NO
  // metric twin: Latin-only webfonts must never be ordered ahead of the CJK stacks below.
};

const APTOS_SANS_STACK = "'Aptos', 'Segoe UI', 'Inter', 'Noto Sans', 'Liberation Sans', system-ui, sans-serif";
const PALATINO_STACK =
  "'Palatino', 'Palatino Linotype', 'TeX Gyre Pagella', 'Crimson Pro', 'Liberation Serif', serif";

const BASKERVILLE_STACK = "'Baskerville', 'Libre Baskerville', 'STIX Two Text', 'Liberation Serif', serif";
const FRANKLIN_STACK = "'Franklin Gothic Medium', 'Franklin Gothic', 'Inter', 'Liberation Sans', sans-serif";
const LATIN_MODERN_SERIF_STACK = "'Latin Modern Roman', 'CMU Serif', 'STIX Two Text', 'Liberation Serif', serif";
const LATIN_MODERN_SANS_STACK = "'Latin Modern Sans', 'CMU Sans Serif', 'Inter', 'Liberation Sans', sans-serif";
const LATIN_MODERN_MONO_STACK =
  "'Latin Modern Mono', 'CMU Typewriter Text', 'Inconsolata', 'Liberation Mono', 'Cousine', monospace";
const DEJAVU_SERIF_STACK = "'DejaVu Serif', 'Liberation Serif', 'Tinos', serif";
const WINGDINGS_STACK = "'Wingdings', 'Noto Sans Symbols2', sans-serif";
const SYMBOL_STACK = "'Symbol', 'STIX Two Math', 'Noto Sans Symbols2', sans-serif";
const ZAPF_DINGBATS_STACK = "'ZapfDingbats', 'D050000L', 'Noto Sans Symbols2', sans-serif";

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
  helvetica: "'Helvetica', 'Arial', 'Liberation Sans', 'Arimo', sans-serif",
  'helvetica neue': "'Helvetica Neue', 'Helvetica', 'Arial', 'Liberation Sans', 'Arimo', sans-serif",
  'arial unicode ms': "'Arial Unicode MS', 'Arial', 'Liberation Sans', 'Arimo', sans-serif",
  times: "'Times', 'Times New Roman', 'Liberation Serif', 'Tinos', serif",
  'times-roman': "'Times', 'Times New Roman', 'Liberation Serif', 'Tinos', serif",
  courier: "'Courier', 'Courier New', 'Liberation Mono', 'Cousine', monospace",
  menlo: "'Menlo', 'DejaVu Sans Mono', 'Liberation Mono', 'Cousine', monospace",
  symbol: SYMBOL_STACK,
  // Liberation names fall back to bundled Croscore twins on hosts without Liberation installed.
  'liberation sans': "'Liberation Sans', 'Arimo', 'Arial', sans-serif",
  'liberation serif': "'Liberation Serif', 'Tinos', 'Times New Roman', serif",
  'liberation mono': "'Liberation Mono', 'Cousine', 'Courier New', monospace",
  'calibri light': "'Calibri Light', 'Calibri', 'Carlito', 'Liberation Sans', system-ui, sans-serif",
  consolas: "'Consolas', 'Inconsolata', 'Liberation Mono', 'Cousine', monospace",
  'book antiqua':
    "'Book Antiqua', 'Palatino', 'Palatino Linotype', 'TeX Gyre Pagella', 'Crimson Pro', 'Liberation Serif', serif",
  'crimson pro': "'Crimson Pro', 'Palatino', 'TeX Gyre Pagella', 'Liberation Serif', serif",
  verdana: "'Verdana', 'DejaVu Sans', 'Noto Sans', 'Liberation Sans', sans-serif",
  tahoma: "'Tahoma', 'Verdana', 'Arimo', 'Liberation Sans', sans-serif",
  'trebuchet ms': "'Trebuchet MS', 'Fira Sans', 'Noto Sans', 'Liberation Sans', sans-serif",
  'fira sans': "'Fira Sans', 'Trebuchet MS', 'Noto Sans', 'Liberation Sans', sans-serif",
  'arial narrow': "'Arial Narrow', 'Liberation Sans Narrow', 'Nimbus Sans Narrow', 'Arimo', sans-serif",
  'arial black': "'Arial Black', 'Noto Sans', 'Liberation Sans', 'Arimo', sans-serif",
  'century schoolbook': "'Century Schoolbook', 'C059', 'STIX Two Text', 'Liberation Serif', serif",
  'century gothic': "'Century Gothic', 'TeX Gyre Adventor', 'Inter', 'Liberation Sans', sans-serif",
  'bookman old style': "'Bookman Old Style', 'URW Bookman', 'Liberation Serif', serif",
  baskerville: BASKERVILLE_STACK,
  'libre baskerville': BASKERVILLE_STACK,
  'franklin gothic': FRANKLIN_STACK,
  'franklin gothic medium': FRANKLIN_STACK,
  'lucida console': "'Lucida Console', 'DejaVu Sans Mono', 'Liberation Mono', 'Cousine', monospace",
  'lucida sans unicode': "'Lucida Sans Unicode', 'Arimo', 'DejaVu Sans', 'Noto Sans', sans-serif",
  'comic sans ms': "'Comic Sans MS', 'Comic Neue', cursive, sans-serif",
  impact: "'Impact', 'Liberation Sans Narrow', 'Arimo', sans-serif",
  // TeX / dissertation families.
  'computer modern': LATIN_MODERN_SERIF_STACK,
  'cmu serif': LATIN_MODERN_SERIF_STACK,
  'latin modern roman': LATIN_MODERN_SERIF_STACK,
  'cmu sans serif': LATIN_MODERN_SANS_STACK,
  'latin modern sans': LATIN_MODERN_SANS_STACK,
  'cmu typewriter text': LATIN_MODERN_MONO_STACK,
  'latin modern mono': LATIN_MODERN_MONO_STACK,
  'dejavu sans': "'DejaVu Sans', 'Liberation Sans', 'Arimo', sans-serif",
  'dejavu serif': DEJAVU_SERIF_STACK,
  'dejavu sans mono': "'DejaVu Sans Mono', 'Liberation Mono', 'Cousine', monospace",
  // PDF producers often strip the camel-case space: "DejaVu Serif" → "Deja Vu Serif".
  'deja vu serif': DEJAVU_SERIF_STACK,
  'deja vu sans': "'DejaVu Sans', 'Liberation Sans', 'Arimo', sans-serif",
  'noto serif': "'Noto Serif', 'Liberation Serif', 'Tinos', serif",
  zapfdingbats: ZAPF_DINGBATS_STACK,
  'zapf dingbats': ZAPF_DINGBATS_STACK,
  wingdings: WINGDINGS_STACK,
  'wingdings 2': WINGDINGS_STACK,
  'wingdings 3': WINGDINGS_STACK,
  webdings: WINGDINGS_STACK,
  // Real-world academic dissertation & multilingual fonts (empirical 100-dissertation audit).
  'open sans': "'Open Sans', 'Inter', 'Noto Sans', 'Liberation Sans', sans-serif",
  'source sans pro': "'Source Sans Pro', 'Source Sans 3', 'Inter', 'Noto Sans', sans-serif",
  'source sans 3': "'Source Sans 3', 'Source Sans Pro', 'Inter', 'Noto Sans', sans-serif",
  'source serif pro': "'Source Serif Pro', 'Source Serif 4', 'STIX Two Text', 'Liberation Serif', serif",
  'source serif 4': "'Source Serif 4', 'Source Serif Pro', 'STIX Two Text', 'Liberation Serif', serif",
  'linux libertine g': "'Linux Libertine G', 'Linux Libertine', 'STIX Two Text', 'Liberation Serif', serif",
  'linux libertine': "'Linux Libertine', 'Linux Libertine G', 'STIX Two Text', 'Liberation Serif', serif",
  'linux biolinum g': "'Linux Biolinum G', 'Linux Biolinum', 'Inter', 'Noto Sans', sans-serif",
  nunito: "'Nunito', 'Inter', 'Noto Sans', sans-serif",
  'nunito light': "'Nunito Light', 'Nunito', 'Inter', 'Noto Sans', sans-serif",
  'nunito medium': "'Nunito Medium', 'Nunito', 'Inter', 'Noto Sans', sans-serif",
  'nunito semibold': "'Nunito SemiBold', 'Nunito', 'Inter', 'Noto Sans', sans-serif",
  'lucida sans': "'Lucida Sans', 'Lucida Sans Unicode', 'Arimo', 'DejaVu Sans', 'Noto Sans', sans-serif",
  'lucida grande': "'Lucida Grande', 'Lucida Sans', 'Arimo', 'DejaVu Sans', 'Noto Sans', sans-serif",
  'source sans pro light': "'Source Sans Pro Light', 'Source Sans Pro', 'Inter', 'Noto Sans', sans-serif",
  'source sans pro semibold': "'Source Sans Pro SemiBold', 'Source Sans Pro', 'Inter', 'Noto Sans', sans-serif",
  'source sans pro bold': "'Source Sans Pro Bold', 'Source Sans Pro', 'Inter', 'Noto Sans', sans-serif",
  freesans: "'FreeSans', 'Liberation Sans', 'Arimo', sans-serif",
  freeserif: "'FreeSerif', 'Liberation Serif', 'Tinos', serif",
  freemono: "'FreeMono', 'Liberation Mono', 'Cousine', monospace",
  opensymbol: "'OpenSymbol', 'STIX Two Math', 'Noto Sans Symbols2', sans-serif",
  'segoe ui symbol': "'Segoe UI Symbol', 'STIX Two Math', 'Noto Sans Symbols2', 'Noto Sans Symbols', sans-serif",
  'arabic typesetting': "'Arabic Typesetting', 'Noto Naskh Arabic', serif",
  mangal: "'Mangal', 'Noto Sans Devanagari', sans-serif",
  // CJK academic dissertation fonts → Noto CJK / IPA stacks.
  'microsoft yahei': "'Microsoft YaHei', 'Noto Sans CJK SC', 'Source Han Sans CN', sans-serif",
  simsun: "'SimSun', 'NSimSun', 'Noto Serif CJK SC', serif",
  nsimsun: "'NSimSun', 'SimSun', 'Noto Serif CJK SC', serif",
  '宋体': "'SimSun', 'Noto Serif CJK SC', serif",
  simhei: "'SimHei', 'Noto Sans CJK SC', sans-serif",
  '黑体': "'SimHei', 'Noto Sans CJK SC', sans-serif",
  dengxian: "'DengXian', 'Noto Sans CJK SC', sans-serif",
  '等线': "'DengXian', 'Noto Sans CJK SC', sans-serif",
  'source han sans cn': "'Source Han Sans CN', 'Noto Sans CJK SC', sans-serif",
  '源ノ角ゴシック normal': "'Source Han Sans JP', 'Noto Sans CJK JP', 'IPAPGothic', sans-serif",
  '源ノ角ゴシック light': "'Source Han Sans JP', 'Noto Sans CJK JP', 'IPAPGothic', sans-serif",
  '源ノ角ゴシック medium': "'Source Han Sans JP', 'Noto Sans CJK JP', 'IPAPGothic', sans-serif",
  'ms mincho': "'MS Mincho', 'Noto Serif CJK JP', serif",
  'ms pmincho': "'MS PMincho', 'MS Mincho', 'Noto Serif CJK JP', serif",
  'ms gothic': "'MS Gothic', 'Noto Sans CJK JP', 'IPAPGothic', sans-serif",
  'ms pgothic': "'MS PGothic', 'MS Gothic', 'Noto Sans CJK JP', 'IPAPGothic', sans-serif",
  'ipa p明朝': "'IPAPMincho', 'Noto Serif CJK JP', serif",
  'ipapmincho': "'IPAPMincho', 'Noto Serif CJK JP', serif",
  'ipa明朝': "'IPAMincho', 'Noto Serif CJK JP', serif",
  'ipa pゴシック': "'IPAPGothic', 'Noto Sans CJK JP', sans-serif",
  'noto sans cjk jp': "'Noto Sans CJK JP', 'Source Han Sans JP', 'IPAPGothic', sans-serif",
  'noto serif cjk jp': "'Noto Serif CJK JP', 'Source Han Serif JP', 'IPAPMincho', serif",
  'yu mincho': "'Yu Mincho', 'Noto Serif CJK JP', 'IPAPMincho', serif",
  'yu gothic': "'Yu Gothic', 'Noto Sans CJK JP', 'IPAPGothic', sans-serif",
  'yu gothic light': "'Yu Gothic', 'Noto Sans CJK JP', 'IPAPGothic', sans-serif",
};

/** Normalizes PostScript / PDF-exported font aliases (e.g. `ArialMT`, `TimesNewRoman,Bold`). */
export function normalizeOfficeFontLookupKey(rawLower: string): string {
  if (OFFICE_FONT_STACKS[rawLower] !== undefined) {
    return rawLower;
  }
  const stripped = rawLower
    .replace(/,(bold|italic|bolditalic|regular|oblique)$/i, '')
    .replace(/-(bold|italic|bolditalic|regular|oblique|mt|psmt|ps)$/i, '')
    .replace(/(psmt|mt)$/i, '')
    .trim();
  // Keynote/Core Text PostScript face names (`Helvetica-Light`, `HelveticaNeue-Medium`): not a family
  // in any font table, so they used to fall through to the generic sans (wider than Helvetica) and
  // wrap one line more than Keynote. Map them onto the Helvetica stacks (Arimo metric twin).
  const helvetica = /^helvetica(neue)?-(?:light|ultralight|thin|medium|semibold|black|heavy|condensed\w*)$/.exec(stripped);
  if (helvetica !== null) return helvetica[1] !== undefined ? 'helvetica neue' : 'helvetica';
  if (stripped === 'helveticaneue') return 'helvetica neue';
  if (stripped === 'timesnewroman' || stripped === 'timesnewromanps') return 'times new roman';
  if (stripped === 'couriernew' || stripped === 'couriernewps') return 'courier new';
  if (stripped === 'arial' || stripped === 'arialmt') return 'arial';
  if (stripped === 'calibri') return 'calibri';
  if (stripped === 'cambria') return 'cambria';
  return stripped;
}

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
 * Optional 5-tier host-font overlay applied on top of the built-in Office waterfall:
 * Host Exact > Embedded (requested family) > Host Substitute > Open Metric Twin > Generic.
 */
export interface HostFontStackOverride {
  readonly exactCssNames?: readonly string[];
  readonly substituteCssNames?: readonly string[];
  readonly skipMetricTwin?: boolean;
}

const METRIC_TWIN_NAME_SET: ReadonlySet<string> = new Set(
  Object.values(METRIC_TWIN_NAMES).map((name) => name.toLowerCase()),
);

function applyHostFontWaterfall(stack: string, host: HostFontStackOverride | undefined): string {
  if (host === undefined) {
    return stack;
  }
  const tokens = stack.split(',').map((t) => t.trim()).filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return stack;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (token: string): void => {
    const key = unquoteFontToken(token);
    if (key === '' || seen.has(key)) return;
    seen.add(key);
    out.push(token);
  };
  if (host.exactCssNames !== undefined) {
    for (const name of host.exactCssNames) {
      push(quoteFontName(name));
    }
  }
  push(tokens[0]!);
  if (host.substituteCssNames !== undefined) {
    for (const name of host.substituteCssNames) {
      push(quoteFontName(name));
    }
  }
  for (const token of tokens.slice(1)) {
    if (host.skipMetricTwin === true && METRIC_TWIN_NAME_SET.has(unquoteFontToken(token))) {
      continue;
    }
    push(token);
  }
  return out.join(', ');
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
  host?: HostFontStackOverride,
): string {
  const trimmedPrimary = fontFamily.trim();
  const normalized = normalizeOfficeFontLookupKey(trimmedPrimary.toLowerCase());
  const distinctAlts = normalizeAltNames(trimmedPrimary, altNames);
  const quotedAlts = distinctAlts.map(quoteFontName);
  const altLowerSet = new Set(distinctAlts.map((n) => n.toLowerCase()));

  const known = OFFICE_FONT_STACKS[normalized];
  let stack: string;
  if (known !== undefined) {
    // Keep a host-installed exact PostScript face (macOS `Helvetica-Light`) ahead of the metric twin.
    if (/^helvetica(neue)?-/i.test(trimmedPrimary)) {
      return applyHostFontWaterfall(`${quoteFontName(trimmedPrimary)}, ${known}`, host);
    }
    if (quotedAlts.length === 0) {
      stack = known;
    } else {
      const tokens = known.split(',').map((t) => t.trim());
      const first = tokens[0]!;
      const rest = tokens.slice(1).filter((t) => !altLowerSet.has(unquoteFontToken(t)));
      stack = [first, ...quotedAlts, ...rest].join(', ');
    }
  } else {
    const primary = quoteFontName(trimmedPrimary);
    const leading = quotedAlts.length > 0 ? [primary, ...quotedAlts].join(', ') : primary;
    const effectiveGeneric = genericFamily ?? genericFamilyFromPanose(panose1);
    if (effectiveGeneric !== undefined) {
      stack = `${leading}, ${effectiveGeneric}`;
    } else if (pitch === 'fixed') {
      const monoFallbacks = ["'Liberation Mono'", "'Cousine'", 'monospace'].filter(
        (t) => !altLowerSet.has(unquoteFontToken(t)),
      );
      stack = `${leading}, ${monoFallbacks.join(', ')}`;
    } else {
      stack = `${leading}, system-ui, sans-serif`;
    }
  }
  return applyHostFontWaterfall(stack, host);
}

export function resolveFontStackFromDescriptor(
  descriptor: FontDescriptor,
  host?: HostFontStackOverride,
): string {
  return resolveFontStack(
    descriptor.name,
    descriptor.genericFamily,
    descriptor.pitch,
    descriptor.panose1,
    descriptor.altNames,
    host,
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
  const normalized = normalizeOfficeFontLookupKey(descriptor.name.trim().toLowerCase());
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
  create(family: string, source: string | BufferSource, descriptors?: FontFaceDescriptors): FontFace;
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
      create(family: string, source: string | BufferSource, descriptors?: FontFaceDescriptors): FontFace {
        return descriptors !== undefined
          ? new FontFace(family, source, descriptors)
          : new FontFace(family, source);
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
      // Pass raw SFNT/WOFF bytes to FontFace — never mint `blob:` URLs (CSP font-src).
      const bytes = asset.bytes instanceof Uint8Array ? asset.bytes : new Uint8Array(asset.bytes);
      const source = bytes as BufferSource;
      let face: FontFace;
      try {
        face =
          descriptors !== undefined
            ? factory.create(font.name, source, descriptors)
            : factory.create(font.name, source);
      } catch {
        continue;
      }
      const outcome = face
        .load()
        .then(() => {
          document.fonts.add(face);
          return true;
        })
        .catch(() => false);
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