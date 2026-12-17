import type { FontGenericFamily } from '@office-document-viewer/core';

import type { HostFontStackOverride } from './fonts.js';

export type HostFontFormat = 'woff2' | 'woff' | 'ttf' | 'otf' | 'ttc';
export type HostFontWeight = number | `${number}` | `${number} ${number}` | 'normal' | 'bold';
export type HostFontStyle = 'normal' | 'italic' | 'oblique' | `oblique ${string}`;
export type HostFontDisplay = 'auto' | 'block' | 'swap' | 'fallback' | 'optional';
export type MissingVariantPolicy = 'synthesize' | 'fallback-to-twin' | 'strict';
export type ResolvedFontTier =
  | 'host-exact'
  | 'embedded'
  | 'host-substitute'
  | 'document-css'
  | 'metric-twin'
  | 'generic-fallback';

/** Single font face variant (one weight/style/subset file or collection face). */
export interface HostFontFaceDescriptor {
  /** Primary CSS / browser URL (typically `.woff2`, `.ttf`, or `.otf`). Optional when `fetchFont` supplies bytes. */
  readonly url?: string;
  /** Format hint for `url`; inferred from URL extension or magic bytes when omitted. */
  readonly format?: HostFontFormat;
  /**
   * Optional raw SFNT (`.ttf` / `.otf` / `.ttc`) URL dedicated to `@office-document-viewer/wasm-shaper`
   * when `url` is `.woff2` and deterministic WASM pagination is requested without a WOFF2 decoder.
   */
  readonly shaperUrl?: string;
  /** 0-based collection index for `.ttc` / `.otc` packages. */
  readonly faceIndex?: number;
  /** CSS `font-weight` descriptor (`400`, `700`, `'100 900'` for variable fonts). Default `'400'`. */
  readonly weight?: HostFontWeight;
  /** CSS `font-style` descriptor. Default `'normal'`. */
  readonly style?: HostFontStyle;
  /** CSS `font-stretch` descriptor (e.g. `'condensed'`, `'75% 125%'`). Default `'normal'`. */
  readonly stretch?: string;
  /** CSS `unicode-range` subset filter (e.g. `'U+0000-00FF'`). */
  readonly unicodeRange?: string;
  /** OpenType feature settings override, if required by a publisher font. */
  readonly featureSettings?: string;
  /** Arbitrary host metadata passed back to `resolveFont` / `fetchFont`. */
  readonly meta?: Readonly<Record<string, string>>;
}

/** Family-level descriptor grouping all faces + alias/substitution and licensing rules. */
export interface HostFontFamily {
  /** Canonical family name (e.g. `'Calibri'`, `'Minion Pro'`, `'Meiryo'`). */
  readonly family: string;
  /** Faces belonging to this family. */
  readonly faces: readonly HostFontFaceDescriptor[];
  /** Tier-1 exact synonyms (PostScript names, localized CJK names, legacy Office names). */
  readonly aliases?: readonly string[];
  /** Tier-3 substitute targets used only when no exact host family exists. */
  readonly replaces?: readonly string[];
  /** Fallback generic family if all faces fail to load. */
  readonly genericFamily?: FontGenericFamily;
  /** Behavior when a document requests a weight/style missing from `faces` (default `'synthesize'`). */
  readonly missingVariantPolicy?: MissingVariantPolicy;
  /**
   * Explicit licensing opt-in before archival HTML / EPUB may embed these bytes.
   * Default `false` (never exported).
   */
  readonly allowExportEmbedding?: boolean;
}

/** Serializable JSON Font Manifest (Level 1). */
export interface FontManifest {
  readonly schemaVersion: 1;
  /** Base URL resolved against the manifest's own URL (or `document.baseURI` when inline). */
  readonly baseUrl?: string;
  readonly display?: HostFontDisplay;
  /** Either an array of `HostFontFamily` objects or a map keyed by canonical family name. */
  readonly families:
    | readonly HostFontFamily[]
    | Readonly<Record<string, Omit<HostFontFamily, 'family'> | readonly HostFontFaceDescriptor[]>>;
}

export interface FontResolveRequest {
  readonly family: string;
  readonly normalizedFamily: string;
  readonly face?: HostFontFaceDescriptor;
  readonly purpose: 'css' | 'shaper' | 'both';
  readonly neededWeights: readonly number[];
  readonly neededStyles: readonly ('normal' | 'italic')[];
  readonly signal: AbortSignal;
}

export type FontResolveResult =
  | {
      readonly kind: 'url';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly credentials?: RequestCredentials;
      readonly format?: HostFontFormat;
      readonly faceIndex?: number;
    }
  | {
      readonly kind: 'bytes';
      readonly bytes: Uint8Array | ArrayBuffer;
      readonly format?: HostFontFormat;
      readonly faceIndex?: number;
    }
  | { readonly kind: 'faces'; readonly faces: readonly HostFontFaceDescriptor[] };

export interface FontFetchContext {
  readonly family: string;
  readonly url: string;
  readonly purpose: 'css' | 'shaper' | 'both';
  readonly credentials: RequestCredentials;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

/** Full programmatic `el.fonts` / `MountDocumentOptions.hostFonts` configuration. */
export interface OdvFontConfig {
  /** Level 1a: URL to a `FontManifest` JSON document. */
  readonly manifestUrl?: string;
  /** Level 1b: Inline `FontManifest` object. */
  readonly manifest?: FontManifest;
  /** Level 2: Direct family descriptors or shorthand map `{ Calibri: [{ url, weight: 400 }, ...] }`. */
  readonly families?: FontManifest['families'];

  /** Level 3: Authenticated / signed-URL / paid-access delivery. */
  readonly credentials?: RequestCredentials;
  readonly headers?: Readonly<Record<string, string>>;
  /** Dynamic resolver: mint short-lived signed URLs, inject rotated Bearer tokens, or return raw bytes. */
  readonly resolveFont?: (
    req: FontResolveRequest,
  ) => Promise<FontResolveResult | null | undefined> | FontResolveResult | null | undefined;
  /** Custom byte transport: overrides `fetch()` for all manifest/descriptor URLs. */
  readonly fetchFont?: (ctx: FontFetchContext) => Promise<Uint8Array | ArrayBuffer | Response>;

  /**
   * Level 4: Pre-registered browser `FontFace` / light-DOM CSS `@font-face` hand-off.
   * Inspects `ownerDocument.fonts` directly rather than `document.fonts.check()`.
   */
  readonly useDocumentFonts?: boolean | readonly string[];
  /** Pre-constructed `FontFace` instances to add to `ownerDocument.fonts`. */
  readonly fontFaces?: readonly FontFace[];

  /** Optional WOFF2 → SFNT decompressor so `.woff2`-only manifests can feed `wasm-shaper`. */
  readonly decompressWoff2?: (woff2Bytes: Uint8Array) => Promise<Uint8Array>;

  /** Network & caching policy. Default `'memory-only'` (`fetch` uses `{ cache: 'no-store' }`). */
  readonly cachePolicy?: 'memory-only' | 'browser-http-cache';
  /** `@font-face` `font-display` behavior (default `'swap'`). */
  readonly display?: HostFontDisplay;
  /** Max ms to wait for initial font batch before first paint; `0` = immediate (default `120`). */
  readonly firstPaintTimeoutMs?: number;
  /** Per-font network timeout in ms before falling back (default `8000`). */
  readonly fetchTimeoutMs?: number;
  /** Disable ODV's bundled open metric twins (`Carlito`, `Arimo`, etc.). */
  readonly disableBundledTwins?: boolean;
}

export interface HostFontUsage {
  readonly family: string;
  readonly weights?: readonly number[];
  readonly styles?: readonly ('normal' | 'italic')[];
  readonly sampleCodepoints?: readonly number[];
  readonly declaredOnly?: boolean;
}

export interface FontResolutionEntry {
  readonly requestedFamily: string;
  readonly resolvedStack: string;
  readonly tier: ResolvedFontTier;
  readonly matchedHostFamily?: string;
  readonly loadedVariants: readonly {
    readonly weight: string;
    readonly style: string;
    readonly shaperFontId?: number;
  }[];
  readonly missingVariants: readonly {
    readonly weight: number;
    readonly style: 'normal' | 'italic';
    readonly policyApplied: string;
  }[];
  readonly failures: readonly {
    readonly redactedUrl?: string;
    readonly kind: 'auth' | 'cors' | 'network' | 'timeout' | 'decode' | 'csp';
    readonly status?: number;
    readonly message: string;
  }[];
  readonly durationMs: number;
  readonly allowExportEmbedding: boolean;
}

export interface FontResolutionReport {
  readonly entries: readonly FontResolutionEntry[];
  readonly unusedDeclaredFamilies: readonly string[];
  readonly repaginated: boolean;
  readonly totalDurationMs: number;
  /** Raw SFNT bytes keyed by `${family}|${weight}|${style}` for `wasm-shaper`. */
  readonly sfntBytes: ReadonlyMap<string, Uint8Array>;
}

export const DEFAULT_FIRST_PAINT_TIMEOUT_MS = 120;
export const DEFAULT_FETCH_TIMEOUT_MS = 8000;

const TTCF = 0x7474_6366;
const SFNT_TRUE = 0x0001_0000;
const SFNT_TRUE_TAG = 0x7472_7565;
const SFNT_OTTO = 0x4f54_544f;
const WOFF = 0x774f_4646;
const WOFF2 = 0x774f_4632;

type FaceCacheKey = string;

interface FaceSlot {
  face: FontFace;
  refCount: number;
}

const documentFaceSlots = new WeakMap<Document, Map<FaceCacheKey, FaceSlot>>();

function slotsFor(doc: Document): Map<FaceCacheKey, FaceSlot> {
  let slots = documentFaceSlots.get(doc);
  if (slots === undefined) {
    slots = new Map();
    documentFaceSlots.set(doc, slots);
  }
  return slots;
}

function normalizeFamilyKey(name: string): string {
  const rawLower = name.trim().toLowerCase();
  const stripped = rawLower
    .replace(/,(bold|italic|bolditalic|regular|oblique)$/i, '')
    .replace(/-(bold|italic|bolditalic|regular|oblique|mt|psmt|ps)$/i, '')
    .replace(/(psmt|mt)$/i, '')
    .trim();
  if (stripped === 'timesnewroman' || stripped === 'timesnewromanps') return 'times new roman';
  if (stripped === 'couriernew' || stripped === 'couriernewps') return 'courier new';
  if (stripped === 'arial' || stripped === 'arialmt') return 'arial';
  return stripped;
}

function quoteCssFamily(name: string): string {
  const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return `'${escaped}'`;
}

function fnv1a(text: string): string {
  let h = 0x811c_9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x0100_0193);
  }
  return (h >>> 0).toString(16);
}

export function scopedHostFamilyName(family: string): string {
  const safe = family.replace(/[^A-Za-z0-9_-]+/g, '_');
  return `__odv_host_${fnv1a(family)}_${safe}`;
}

/**
 * Strips query strings and fragments so signed CDN tokens never appear in telemetry.
 */
export function redactFontUrl(url: string): string {
  const q = url.indexOf('?');
  const h = url.indexOf('#');
  let cut = url.length;
  if (q >= 0) cut = Math.min(cut, q);
  if (h >= 0) cut = Math.min(cut, h);
  if (cut === url.length) return url;
  return `${url.slice(0, cut)}?[REDACTED]`;
}

export function detectFontMagic(bytes: Uint8Array): HostFontFormat | undefined {
  if (bytes.length < 4) return undefined;
  const b0 = bytes[0]!;
  const b1 = bytes[1]!;
  const b2 = bytes[2]!;
  const b3 = bytes[3]!;
  const tag = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
  if (tag === TTCF) return 'ttc';
  if (tag === SFNT_TRUE || tag === SFNT_TRUE_TAG) return 'ttf';
  if (tag === SFNT_OTTO) return 'otf';
  if (tag === WOFF) return 'woff';
  if (tag === WOFF2) return 'woff2';
  return undefined;
}

function formatFromUrl(url: string): HostFontFormat | undefined {
  const path = url.split(/[?#]/, 1)[0] ?? url;
  const lower = path.toLowerCase();
  if (lower.endsWith('.woff2')) return 'woff2';
  if (lower.endsWith('.woff')) return 'woff';
  if (lower.endsWith('.otf') || lower.endsWith('.otc')) return lower.endsWith('.otc') ? 'ttc' : 'otf';
  if (lower.endsWith('.ttf')) return 'ttf';
  if (lower.endsWith('.ttc')) return 'ttc';
  return undefined;
}

/**
 * Rebuilds a standalone SFNT (TTF/OTF) from one face of a TrueType Collection so
 * `new FontFace(family, bytes)` can consume raw `.ttc` packages in the browser.
 */
export function extractTtcFaceAsSfnt(ttcBytes: Uint8Array, faceIndex: number): Uint8Array {
  if (ttcBytes.length < 12) {
    throw new Error('TTC too short');
  }
  const dv = new DataView(ttcBytes.buffer, ttcBytes.byteOffset, ttcBytes.byteLength);
  if (dv.getUint32(0) !== TTCF) {
    throw new Error('Not a TTC collection');
  }
  const numFonts = dv.getUint32(8);
  if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex >= numFonts) {
    throw new Error(`TTC faceIndex ${faceIndex} out of range (numFonts=${numFonts})`);
  }
  const listOff = 12 + faceIndex * 4;
  if (listOff + 4 > ttcBytes.length) {
    throw new Error('TTC offset table truncated');
  }
  const sfntOffset = dv.getUint32(listOff);
  if (sfntOffset + 12 > ttcBytes.length) {
    throw new Error('TTC face offset out of range');
  }
  const sfntVersion = dv.getUint32(sfntOffset);
  const numTables = dv.getUint16(sfntOffset + 4);
  const searchRange = dv.getUint16(sfntOffset + 6);
  const entrySelector = dv.getUint16(sfntOffset + 8);
  const rangeShift = dv.getUint16(sfntOffset + 10);

  type Rec = { tag: number; checksum: number; offset: number; length: number };
  const tables: Rec[] = [];
  for (let i = 0; i < numTables; i += 1) {
    const rec = sfntOffset + 12 + i * 16;
    if (rec + 16 > ttcBytes.length) {
      throw new Error('TTC table directory truncated');
    }
    const offset = dv.getUint32(rec + 8);
    const length = dv.getUint32(rec + 12);
    if (offset < 0 || length < 0 || offset + length > ttcBytes.length) {
      throw new Error('TTC table data out of range');
    }
    tables.push({
      tag: dv.getUint32(rec),
      checksum: dv.getUint32(rec + 4),
      offset,
      length,
    });
  }

  const headerSize = 12 + 16 * numTables;
  let cursor = headerSize;
  const placements: { rec: Rec; dest: number }[] = [];
  for (const rec of tables) {
    const dest = cursor;
    placements.push({ rec, dest });
    cursor += rec.length;
    const pad = (4 - (cursor % 4)) % 4;
    cursor += pad;
  }

  const out = new Uint8Array(cursor);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, sfntVersion);
  outDv.setUint16(4, numTables);
  outDv.setUint16(6, searchRange);
  outDv.setUint16(8, entrySelector);
  outDv.setUint16(10, rangeShift);
  for (let i = 0; i < placements.length; i += 1) {
    const { rec, dest } = placements[i]!;
    const dir = 12 + i * 16;
    outDv.setUint32(dir, rec.tag);
    outDv.setUint32(dir + 4, rec.checksum);
    outDv.setUint32(dir + 8, dest);
    outDv.setUint32(dir + 12, rec.length);
    out.set(ttcBytes.subarray(rec.offset, rec.offset + rec.length), dest);
  }
  return out;
}

function parseUnicodeRange(range: string): Array<readonly [number, number]> {
  const out: Array<readonly [number, number]> = [];
  for (const raw of range.split(',')) {
    const m = /^\s*U\+([0-9A-Fa-f?]{1,6})(?:-([0-9A-Fa-f]{1,6}))?\s*$/i.exec(raw);
    if (m === null) continue;
    const startRaw = m[1]!;
    if (startRaw.includes('?')) {
      const lo = Number.parseInt(startRaw.replace(/\?/g, '0'), 16);
      const hi = Number.parseInt(startRaw.replace(/\?/g, 'F'), 16);
      if (Number.isFinite(lo) && Number.isFinite(hi)) {
        out.push([Math.min(lo, hi), Math.max(lo, hi)]);
      }
      continue;
    }
    const start = Number.parseInt(startRaw, 16);
    const end = m[2] !== undefined ? Number.parseInt(m[2], 16) : start;
    if (Number.isFinite(start) && Number.isFinite(end)) {
      out.push([Math.min(start, end), Math.max(start, end)]);
    }
  }
  return out;
}

/**
 * Returns true when `range` is empty/unspecified, no sample codepoints were given,
 * or at least one sample codepoint intersects the CSS `unicode-range`.
 */
export function unicodeRangeMatchesCodepoints(
  range: string | undefined,
  codepoints: readonly number[] | undefined,
): boolean {
  if (range === undefined || range.trim() === '') return true;
  if (codepoints === undefined || codepoints.length === 0) return true;
  const parsed = parseUnicodeRange(range);
  if (parsed.length === 0) return true;
  return codepoints.some((cp) => parsed.some(([lo, hi]) => cp >= lo && cp <= hi));
}

function isHostFontDisplay(value: unknown): value is HostFontDisplay {
  return value === 'auto' || value === 'block' || value === 'swap' || value === 'fallback' || value === 'optional';
}

function isSafeFontUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return (
    !lower.startsWith('javascript:') &&
    !lower.startsWith('vbscript:') &&
    !lower.startsWith('file:') &&
    !lower.startsWith('data:')
  );
}

function resolveMaybeUrl(url: string, baseUrl: string | undefined): string {
  if (baseUrl === undefined || baseUrl === '') return url;
  try {
    return new URL(url, baseUrl).href;
  } catch {
    return url;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseFace(raw: unknown, baseUrl: string | undefined): HostFontFaceDescriptor | undefined {
  const obj = asRecord(raw);
  if (obj === undefined) return undefined;
  const face: {
    url?: string;
    format?: HostFontFormat;
    shaperUrl?: string;
    faceIndex?: number;
    weight?: HostFontWeight;
    style?: HostFontStyle;
    stretch?: string;
    unicodeRange?: string;
    featureSettings?: string;
    meta?: Readonly<Record<string, string>>;
  } = {};
  if (typeof obj.url === 'string' && obj.url.trim() !== '') {
    const resolved = resolveMaybeUrl(obj.url.trim(), baseUrl);
    if (!isSafeFontUrl(resolved)) return undefined;
    face.url = resolved;
  }
  if (
    obj.format === 'woff2' ||
    obj.format === 'woff' ||
    obj.format === 'ttf' ||
    obj.format === 'otf' ||
    obj.format === 'ttc'
  ) {
    face.format = obj.format;
  }
  if (typeof obj.shaperUrl === 'string' && obj.shaperUrl.trim() !== '') {
    const resolved = resolveMaybeUrl(obj.shaperUrl.trim(), baseUrl);
    if (isSafeFontUrl(resolved)) face.shaperUrl = resolved;
  }
  if (typeof obj.faceIndex === 'number' && Number.isInteger(obj.faceIndex) && obj.faceIndex >= 0) {
    face.faceIndex = obj.faceIndex;
  }
  if (
    typeof obj.weight === 'number' ||
    typeof obj.weight === 'string'
  ) {
    face.weight = obj.weight as HostFontWeight;
  }
  if (typeof obj.style === 'string') {
    face.style = obj.style as HostFontStyle;
  }
  if (typeof obj.stretch === 'string') face.stretch = obj.stretch;
  if (typeof obj.unicodeRange === 'string') face.unicodeRange = obj.unicodeRange;
  if (typeof obj.featureSettings === 'string') face.featureSettings = obj.featureSettings;
  const meta = asRecord(obj.meta);
  if (meta !== undefined) {
    const entries: Record<string, string> = {};
    for (const [k, v] of Object.entries(meta)) {
      if (typeof v === 'string') entries[k] = v;
    }
    face.meta = entries;
  }
  return face;
}

function parseFamily(name: string, raw: unknown, baseUrl: string | undefined): HostFontFamily | undefined {
  const familyName = name.trim();
  if (familyName === '') return undefined;
  if (Array.isArray(raw)) {
    const faces = raw
      .map((face) => parseFace(face, baseUrl))
      .filter((face): face is HostFontFaceDescriptor => face !== undefined);
    return { family: familyName, faces };
  }
  const obj = asRecord(raw);
  if (obj === undefined) return undefined;
  const facesRaw = obj.faces;
  const faces = Array.isArray(facesRaw)
    ? facesRaw
        .map((face) => parseFace(face, baseUrl))
        .filter((face): face is HostFontFaceDescriptor => face !== undefined)
    : [];
  const aliases = Array.isArray(obj.aliases)
    ? obj.aliases.filter((a): a is string => typeof a === 'string' && a.trim() !== '')
    : undefined;
  const replaces = Array.isArray(obj.replaces)
    ? obj.replaces.filter((a): a is string => typeof a === 'string' && a.trim() !== '')
    : undefined;
  const generic =
    obj.genericFamily === 'sans-serif' ||
    obj.genericFamily === 'serif' ||
    obj.genericFamily === 'monospace' ||
    obj.genericFamily === 'cursive' ||
    obj.genericFamily === 'fantasy'
      ? obj.genericFamily
      : undefined;
  const policy =
    obj.missingVariantPolicy === 'synthesize' ||
    obj.missingVariantPolicy === 'fallback-to-twin' ||
    obj.missingVariantPolicy === 'strict'
      ? obj.missingVariantPolicy
      : undefined;
  const allowExportEmbedding = obj.allowExportEmbedding === true ? true : undefined;
  const family: HostFontFamily = {
    family: familyName,
    faces,
    ...(aliases !== undefined && aliases.length > 0 ? { aliases } : {}),
    ...(replaces !== undefined && replaces.length > 0 ? { replaces } : {}),
    ...(generic !== undefined ? { genericFamily: generic } : {}),
    ...(policy !== undefined ? { missingVariantPolicy: policy } : {}),
    ...(allowExportEmbedding !== undefined ? { allowExportEmbedding } : {}),
  };
  return family;
}

export function normalizeHostFamilies(
  families: FontManifest['families'] | undefined,
  baseUrl?: string,
): HostFontFamily[] {
  if (families === undefined) return [];
  if (Array.isArray(families)) {
    return families
      .map((entry) => parseFamily(entry.family, entry, baseUrl))
      .filter((f): f is HostFontFamily => f !== undefined);
  }
  const out: HostFontFamily[] = [];
  for (const [name, value] of Object.entries(families)) {
    const parsed = parseFamily(name, value, baseUrl);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}

export function parseFontManifest(input: unknown, baseUrl?: string): FontManifest {
  const raw: unknown = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  const obj = asRecord(raw);
  if (obj === undefined) {
    throw new Error('Font manifest must be an object');
  }
  if (obj.schemaVersion !== 1) {
    throw new Error(`Unsupported font manifest schemaVersion: ${String(obj.schemaVersion)}`);
  }
  const declaredBase = typeof obj.baseUrl === 'string' ? obj.baseUrl : undefined;
  const resolvedBase =
    declaredBase !== undefined ? resolveMaybeUrl(declaredBase, baseUrl) : baseUrl;
  const families = normalizeHostFamilies(obj.families as FontManifest['families'] | undefined, resolvedBase);
  const display = isHostFontDisplay(obj.display) ? obj.display : undefined;
  return {
    schemaVersion: 1,
    families,
    ...(resolvedBase !== undefined ? { baseUrl: resolvedBase } : {}),
    ...(display !== undefined ? { display } : {}),
  };
}

function weightCovers(face: HostFontFaceDescriptor, needed: number): boolean {
  const w = face.weight ?? 400;
  if (w === 'normal') return needed === 400;
  if (w === 'bold') return needed === 700;
  if (typeof w === 'number') return w === needed;
  const s = String(w).trim();
  if (/^\d+$/.test(s)) return Number(s) === needed;
  const m = /^(\d+)\s+(\d+)$/.exec(s);
  if (m !== null) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return needed >= Math.min(a, b) && needed <= Math.max(a, b);
  }
  return false;
}

function styleKind(style: HostFontStyle | undefined): 'normal' | 'italic' {
  if (style === undefined || style === 'normal') return 'normal';
  return 'italic';
}

function faceStyleCovers(face: HostFontFaceDescriptor, needed: 'normal' | 'italic'): boolean {
  return styleKind(face.style) === needed;
}

function weightLabel(face: HostFontFaceDescriptor): string {
  if (face.weight === undefined) return '400';
  return String(face.weight);
}

function toUint8(data: Uint8Array | ArrayBuffer): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function classifyFetchFailure(
  err: unknown,
  status: number | undefined,
): FontResolutionEntry['failures'][number]['kind'] {
  if (status === 401 || status === 403) return 'auth';
  const name = err instanceof Error ? err.name : '';
  const message = err instanceof Error ? err.message : String(err);
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout/i.test(message)) return 'timeout';
  if (/cors/i.test(message)) return 'cors';
  if (/csp|content security/i.test(message)) return 'csp';
  if (status !== undefined && status >= 400) return 'network';
  return 'network';
}

function documentHasFamily(ownerDocument: Document, family: string): boolean {
  const fonts = ownerDocument.fonts;
  if (fonts === undefined) return false;
  const target = normalizeFamilyKey(family);
  for (const face of fonts) {
    const raw = face.family.replace(/^['"]|['"]$/g, '');
    if (normalizeFamilyKey(raw) === target) return true;
  }
  return false;
}

function mergeFamilies(groups: Array<readonly HostFontFamily[]>): HostFontFamily[] {
  const map = new Map<string, HostFontFamily>();
  for (const group of groups) {
    for (const family of group) {
      map.set(normalizeFamilyKey(family.family), family);
    }
  }
  return [...map.values()];
}

function cssStackFor(
  requested: string,
  override: HostFontStackOverride | undefined,
  generic: FontGenericFamily | undefined,
): string {
  const names: string[] = [];
  const seen = new Set<string>();
  const push = (name: string): void => {
    const key = normalizeFamilyKey(name);
    if (seen.has(key)) return;
    seen.add(key);
    names.push(quoteCssFamily(name));
  };
  if (override?.exactCssNames) {
    for (const n of override.exactCssNames) push(n);
  }
  push(requested);
  if (override?.substituteCssNames) {
    for (const n of override.substituteCssNames) push(n);
  }
  if (generic !== undefined) names.push(generic);
  else names.push('sans-serif');
  return names.join(', ');
}

export interface HostFontManagerOptions {
  readonly ownerDocument?: Document;
}

/**
 * Loads host-licensed fonts for the families a document actually uses, registers
 * binary `FontFace` objects on `ownerDocument.fonts` (never `blob:` URLs / Shadow
 * `<style>` `@font-face`), and exposes SFNT bytes for `wasm-shaper`.
 */
export class HostFontManager {
  private readonly config: OdvFontConfig;
  private readonly ownerDocument: Document | undefined;
  private readonly registeredKeys: FaceCacheKey[] = [];
  private readonly preaddedFaces: FontFace[] = [];
  private readonly loadedExact = new Map<string, HostFontFamily>();
  private readonly loadedSubstitutes = new Map<string, HostFontFamily>();
  private readonly missingByFamily = new Map<string, MissingVariantPolicy>();
  private families: HostFontFamily[] = [];
  private disposed = false;

  constructor(config: OdvFontConfig = {}, options: HostFontManagerOptions = {}) {
    this.config = config;
    this.ownerDocument =
      options.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);
  }

  get firstPaintTimeoutMs(): number {
    return this.config.firstPaintTimeoutMs ?? DEFAULT_FIRST_PAINT_TIMEOUT_MS;
  }

  get fetchTimeoutMs(): number {
    return this.config.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  }

  stackOverrideFor(family: string): HostFontStackOverride | undefined {
    const key = normalizeFamilyKey(family);
    const exact = this.loadedExact.get(key) ?? this.findExact(family);
    const substitute = exact === undefined ? (this.loadedSubstitutes.get(key) ?? this.findSubstitute(family)) : undefined;
    if (exact === undefined && substitute === undefined) {
      if (this.usesDocumentFont(family)) {
        return { exactCssNames: [family] };
      }
      return undefined;
    }
    const matched = exact ?? substitute!;
    const policy = this.missingByFamily.get(key) ?? matched.missingVariantPolicy ?? 'synthesize';
    const scoped = scopedHostFamilyName(matched.family);
    if (exact !== undefined) {
      const skipHost = policy === 'fallback-to-twin' && this.missingByFamily.get(key) === 'fallback-to-twin';
      if (skipHost) {
        return { skipMetricTwin: false };
      }
      return {
        exactCssNames: [scoped, matched.family],
        skipMetricTwin: policy === 'strict' || this.config.disableBundledTwins === true,
      };
    }
    return {
      substituteCssNames: [scoped, matched.family],
      skipMetricTwin: policy === 'strict' || this.config.disableBundledTwins === true,
    };
  }

  async loadForUsage(usage: readonly HostFontUsage[]): Promise<FontResolutionReport> {
    const started = nowMs();
    const active = usage.filter((u) => u.declaredOnly !== true);
    const unusedDeclaredFamilies = usage.filter((u) => u.declaredOnly === true).map((u) => u.family);
    const entries: FontResolutionEntry[] = [];
    const sfntBytes = new Map<string, Uint8Array>();

    try {
      this.families = await this.collectFamilies();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const item of active) {
        entries.push(
          this.entry(item.family, 'generic-fallback', nowMs() - started, {
            failures: [{ kind: 'network', message }],
          }),
        );
      }
      return {
        entries,
        unusedDeclaredFamilies,
        repaginated: false,
        totalDurationMs: nowMs() - started,
        sfntBytes,
      };
    }

    await this.registerPreconstructedFaces();

    const usedKeys = new Set(active.map((u) => normalizeFamilyKey(u.family)));
    const needed = this.families.filter((family) => this.familyNeeded(family, usedKeys, active));

    for (const item of active) {
      const itemStarted = nowMs();
      const entry = await this.resolveOne(item, needed, sfntBytes);
      entries.push({ ...entry, durationMs: nowMs() - itemStarted });
    }

    return {
      entries,
      unusedDeclaredFamilies,
      repaginated: false,
      totalDurationMs: nowMs() - started,
      sfntBytes,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const doc = this.ownerDocument;
    if (doc?.fonts !== undefined) {
      const slots = slotsFor(doc);
      for (const key of this.registeredKeys) {
        const slot = slots.get(key);
        if (slot === undefined) continue;
        slot.refCount -= 1;
        if (slot.refCount <= 0) {
          try {
            doc.fonts.delete(slot.face);
          } catch {
            // FontFaceSet.delete is best-effort during teardown.
          }
          slots.delete(key);
        }
      }
      for (const face of this.preaddedFaces) {
        try {
          doc.fonts.delete(face);
        } catch {
          // ignore
        }
      }
    }
    this.registeredKeys.length = 0;
    this.preaddedFaces.length = 0;
    this.loadedExact.clear();
    this.loadedSubstitutes.clear();
  }

  private familyNeeded(
    family: HostFontFamily,
    usedKeys: Set<string>,
    usage: readonly HostFontUsage[],
  ): boolean {
    const keys = [
      normalizeFamilyKey(family.family),
      ...(family.aliases ?? []).map(normalizeFamilyKey),
      ...(family.replaces ?? []).map(normalizeFamilyKey),
    ];
    if (!keys.some((k) => usedKeys.has(k))) return false;
    const sample = usage.find((u) => keys.includes(normalizeFamilyKey(u.family)));
    if (sample === undefined) return false;
    return family.faces.some((face) =>
      unicodeRangeMatchesCodepoints(face.unicodeRange, sample.sampleCodepoints),
    ) || family.faces.length === 0;
  }

  private findExact(family: string): HostFontFamily | undefined {
    const key = normalizeFamilyKey(family);
    for (const candidate of this.families) {
      if (normalizeFamilyKey(candidate.family) === key) return candidate;
      if (candidate.aliases?.some((alias) => normalizeFamilyKey(alias) === key)) return candidate;
    }
    return undefined;
  }

  private findSubstitute(family: string): HostFontFamily | undefined {
    const key = normalizeFamilyKey(family);
    for (const candidate of this.families) {
      if (candidate.replaces?.some((name) => normalizeFamilyKey(name) === key)) return candidate;
    }
    return undefined;
  }

  private usesDocumentFont(family: string): boolean {
    const flag = this.config.useDocumentFonts;
    if (flag === undefined || flag === false) return false;
    const doc = this.ownerDocument;
    if (doc === undefined) return false;
    if (flag === true) return documentHasFamily(doc, family);
    const allow = new Set(flag.map(normalizeFamilyKey));
    if (!allow.has(normalizeFamilyKey(family))) return false;
    return documentHasFamily(doc, family);
  }

  private async collectFamilies(): Promise<HostFontFamily[]> {
    const groups: Array<readonly HostFontFamily[]> = [];
    if (this.config.manifestUrl !== undefined && this.config.manifestUrl.trim() !== '') {
      const url = this.config.manifestUrl.trim();
      if (!isSafeFontUrl(url)) {
        throw new Error('Unsafe font-manifest URL');
      }
      const text = await this.fetchText(url);
      groups.push(parseFontManifest(text, url).families as HostFontFamily[]);
    }
    if (this.config.manifest !== undefined) {
      const parsed = parseFontManifest(this.config.manifest, this.config.manifest.baseUrl);
      groups.push(normalizeHostFamilies(parsed.families, parsed.baseUrl));
    }
    if (this.config.families !== undefined) {
      groups.push(normalizeHostFamilies(this.config.families));
    }
    return mergeFamilies(groups);
  }

  private async registerPreconstructedFaces(): Promise<void> {
    const faces = this.config.fontFaces;
    const doc = this.ownerDocument;
    if (faces === undefined || doc?.fonts === undefined) return;
    for (const face of faces) {
      try {
        await face.load();
        doc.fonts.add(face);
        this.preaddedFaces.push(face);
      } catch {
        // Host-supplied FontFace failures must not block render.
      }
    }
  }

  private async resolveOne(
    item: HostFontUsage,
    _needed: readonly HostFontFamily[],
    sfntBytes: Map<string, Uint8Array>,
  ): Promise<FontResolutionEntry> {
    const failures: FontResolutionEntry['failures'][number][] = [];
    const loadedVariants: FontResolutionEntry['loadedVariants'][number][] = [];
    const exact = this.findExact(item.family);
    const substitute = exact === undefined ? this.findSubstitute(item.family) : undefined;
    const matched = exact ?? substitute;
    const documentCss = this.usesDocumentFont(item.family);

    if (matched === undefined && documentCss) {
      await this.warmDocumentFont(item);
      return this.entry(item.family, 'document-css', 0, {
        loadedVariants: [{ weight: '400', style: 'normal' }],
      });
    }

    if (matched === undefined) {
      return this.entry(item.family, 'generic-fallback', 0, {});
    }

    const weights = item.weights !== undefined && item.weights.length > 0 ? item.weights : [400, 700];
    const styles = item.styles !== undefined && item.styles.length > 0 ? item.styles : (['normal', 'italic'] as const);
    const policy = matched.missingVariantPolicy ?? 'synthesize';
    const covering = matched.faces.filter((face) =>
      unicodeRangeMatchesCodepoints(face.unicodeRange, item.sampleCodepoints),
    );
    const missingVariants: FontResolutionEntry['missingVariants'][number][] = [];
    for (const weight of weights) {
      for (const style of styles) {
        const hit = covering.find((face) => weightCovers(face, weight) && faceStyleCovers(face, style));
        if (hit === undefined) {
          missingVariants.push({ weight, style, policyApplied: policy });
        }
      }
    }
    if (missingVariants.length > 0 && policy === 'fallback-to-twin') {
      this.missingByFamily.set(normalizeFamilyKey(item.family), 'fallback-to-twin');
    } else if (policy === 'strict') {
      this.missingByFamily.set(normalizeFamilyKey(item.family), 'strict');
    }

    const facesToLoad =
      covering.length > 0
        ? covering.filter((face) => {
            if (weights.length === 0 && styles.length === 0) return true;
            const weightHit = weights.some((w) => weightCovers(face, w));
            const styleHit = styles.some((s) => faceStyleCovers(face, s));
            return weightHit && styleHit;
          })
        : covering;

    const loadList = facesToLoad.length > 0 ? facesToLoad : covering;
    let resolvedFaces = loadList;
    const resolved = await this.tryResolveFont(matched, item, loadList);
    if (resolved !== undefined) {
      if (resolved.kind === 'faces') {
        resolvedFaces = [...resolved.faces];
      } else {
        const injected: HostFontFaceDescriptor =
          resolved.kind === 'url'
            ? {
                url: resolved.url,
                ...(resolved.format !== undefined ? { format: resolved.format } : {}),
                ...(resolved.faceIndex !== undefined ? { faceIndex: resolved.faceIndex } : {}),
              }
            : {
                ...(resolved.format !== undefined ? { format: resolved.format } : {}),
                ...(resolved.faceIndex !== undefined ? { faceIndex: resolved.faceIndex } : {}),
              };
        if (resolved.kind === 'bytes') {
          const bytes = toUint8(resolved.bytes);
          const variant = await this.ingestBytes(matched, injected, bytes, item, sfntBytes, failures);
          if (variant !== undefined) loadedVariants.push(variant);
          this.rememberMatch(item.family, matched, exact !== undefined);
          return this.finishEntry(item, matched, exact !== undefined, documentCss, loadedVariants, missingVariants, failures);
        }
        resolvedFaces = [injected];
      }
    }

    for (const face of resolvedFaces) {
      try {
        const bytes = await this.loadFaceBytes(matched, face, item);
        if (bytes === undefined) continue;
        const variant = await this.ingestBytes(matched, face, bytes, item, sfntBytes, failures);
        if (variant !== undefined) loadedVariants.push(variant);
      } catch (err) {
        failures.push(this.failureFrom(err, face.url));
      }
    }

    this.rememberMatch(item.family, matched, exact !== undefined);
    if (loadedVariants.length === 0 && documentCss) {
      await this.warmDocumentFont(item);
      return this.entry(item.family, 'document-css', 0, {
        matchedHostFamily: matched.family,
        failures,
        missingVariants,
        loadedVariants: [{ weight: '400', style: 'normal' }],
      });
    }
    return this.finishEntry(item, matched, exact !== undefined, documentCss, loadedVariants, missingVariants, failures);
  }

  private rememberMatch(requested: string, matched: HostFontFamily, isExact: boolean): void {
    const key = normalizeFamilyKey(requested);
    if (isExact) this.loadedExact.set(key, matched);
    else this.loadedSubstitutes.set(key, matched);
  }

  private finishEntry(
    item: HostFontUsage,
    matched: HostFontFamily,
    isExact: boolean,
    documentCss: boolean,
    loadedVariants: FontResolutionEntry['loadedVariants'][number][],
    missingVariants: FontResolutionEntry['missingVariants'][number][],
    failures: FontResolutionEntry['failures'][number][],
  ): FontResolutionEntry {
    const tier: ResolvedFontTier =
      loadedVariants.length === 0 && documentCss
        ? 'document-css'
        : loadedVariants.length === 0
          ? 'generic-fallback'
          : isExact
            ? 'host-exact'
            : 'host-substitute';
    const override = this.stackOverrideFor(item.family);
    return this.entry(item.family, tier, 0, {
      matchedHostFamily: matched.family,
      loadedVariants,
      missingVariants,
      failures,
      resolvedStack: cssStackFor(item.family, override, matched.genericFamily),
      allowExportEmbedding: matched.allowExportEmbedding === true,
    });
  }

  private entry(
    requestedFamily: string,
    tier: ResolvedFontTier,
    durationMs: number,
    rest: {
      matchedHostFamily?: string;
      loadedVariants?: FontResolutionEntry['loadedVariants'][number][];
      missingVariants?: FontResolutionEntry['missingVariants'][number][];
      failures?: FontResolutionEntry['failures'][number][];
      resolvedStack?: string;
      allowExportEmbedding?: boolean;
    },
  ): FontResolutionEntry {
    return {
      requestedFamily,
      resolvedStack: rest.resolvedStack ?? quoteCssFamily(requestedFamily),
      tier,
      loadedVariants: rest.loadedVariants ?? [],
      missingVariants: rest.missingVariants ?? [],
      failures: rest.failures ?? [],
      durationMs,
      allowExportEmbedding: rest.allowExportEmbedding === true,
      ...(rest.matchedHostFamily !== undefined ? { matchedHostFamily: rest.matchedHostFamily } : {}),
    };
  }

  private async tryResolveFont(
    family: HostFontFamily,
    item: HostFontUsage,
    faces: readonly HostFontFaceDescriptor[],
  ): Promise<FontResolveResult | undefined> {
    const hook = this.config.resolveFont;
    if (hook === undefined) return undefined;
    const ctrl = new AbortController();
    const req: FontResolveRequest = {
      family: family.family,
      normalizedFamily: normalizeFamilyKey(item.family),
      ...(faces[0] !== undefined ? { face: faces[0] } : {}),
      purpose: 'both',
      neededWeights: item.weights ?? [400],
      neededStyles: item.styles ?? ['normal'],
      signal: ctrl.signal,
    };
    try {
      const result = await hook(req);
      return result ?? undefined;
    } catch {
      return undefined;
    }
  }

  private async loadFaceBytes(
    family: HostFontFamily,
    face: HostFontFaceDescriptor,
    item: HostFontUsage,
  ): Promise<Uint8Array | undefined> {
    if (face.url === undefined) {
      const resolved = await this.tryResolveFont(family, item, [face]);
      if (resolved?.kind === 'bytes') return toUint8(resolved.bytes);
      if (resolved?.kind === 'url') return this.fetchBytes(family.family, resolved.url, resolved.headers, resolved.credentials);
      return undefined;
    }
    return this.fetchBytes(family.family, face.url);
  }

  private async ingestBytes(
    family: HostFontFamily,
    face: HostFontFaceDescriptor,
    bytes: Uint8Array,
    _item: HostFontUsage,
    sfntBytes: Map<string, Uint8Array>,
    failures: FontResolutionEntry['failures'][number][],
  ): Promise<FontResolutionEntry['loadedVariants'][number] | undefined> {
    const magic = detectFontMagic(bytes) ?? face.format ?? formatFromUrl(face.url ?? '');
    let cssBytes = bytes;
    let shaperBytes: Uint8Array | undefined;
    try {
      if (magic === 'ttc') {
        const unpacked = extractTtcFaceAsSfnt(bytes, face.faceIndex ?? 0);
        cssBytes = unpacked;
        shaperBytes = bytes;
      } else if (magic === 'ttf' || magic === 'otf') {
        shaperBytes = bytes;
      } else if (magic === 'woff2' && this.config.decompressWoff2 !== undefined) {
        shaperBytes = await this.config.decompressWoff2(bytes);
      } else if (magic === 'woff2' && face.shaperUrl !== undefined) {
        shaperBytes = await this.fetchBytes(family.family, face.shaperUrl);
      }
    } catch (err) {
      failures.push(this.failureFrom(err, face.url, 'decode'));
      return undefined;
    }

    const cssFamily = scopedHostFamilyName(family.family);
    await this.registerBinaryFace(cssFamily, cssBytes, face);
    await this.registerBinaryFace(family.family, cssBytes, face);

    const weight = weightLabel(face);
    const style = face.style ?? 'normal';
    if (shaperBytes !== undefined) {
      sfntBytes.set(`${family.family}|${weight}|${style}`, shaperBytes);
    }
    return { weight, style };
  }

  private async registerBinaryFace(
    family: string,
    bytes: Uint8Array,
    face: HostFontFaceDescriptor,
  ): Promise<void> {
    const doc = this.ownerDocument;
    if (doc?.fonts === undefined || typeof FontFace === 'undefined') return;
    const key: FaceCacheKey = `${family}|${weightLabel(face)}|${face.style ?? 'normal'}|${face.unicodeRange ?? ''}|${face.stretch ?? ''}`;
    const slots = slotsFor(doc);
    const existing = slots.get(key);
    if (existing !== undefined) {
      existing.refCount += 1;
      this.registeredKeys.push(key);
      return;
    }
    const descriptors: FontFaceDescriptors = {
      weight: weightLabel(face),
      style: face.style ?? 'normal',
      display: this.config.display ?? 'swap',
      ...(face.stretch !== undefined ? { stretch: face.stretch } : {}),
      ...(face.unicodeRange !== undefined ? { unicodeRange: face.unicodeRange } : {}),
      ...(face.featureSettings !== undefined ? { featureSettings: face.featureSettings } : {}),
    };
    let loaded: FontFace;
    try {
      loaded = new FontFace(family, bytes as BufferSource, descriptors);
      await loaded.load();
      doc.fonts.add(loaded);
    } catch {
      return;
    }
    slots.set(key, { face: loaded, refCount: 1 });
    this.registeredKeys.push(key);
  }

  private async warmDocumentFont(item: HostFontUsage): Promise<void> {
    const doc = this.ownerDocument;
    if (doc?.fonts === undefined || typeof doc.fonts.load !== 'function') return;
    const weight = item.weights?.[0] ?? 400;
    const style = item.styles?.[0] ?? 'normal';
    try {
      await doc.fonts.load(`${weight} ${style} 16px "${item.family}"`);
    } catch {
      // Presence in FontFaceSet is enough for CSS paint; load() is best-effort.
    }
  }

  private async fetchText(url: string): Promise<string> {
    const bytes = await this.fetchBytes('', url);
    return new TextDecoder().decode(bytes);
  }

  private async fetchBytes(
    family: string,
    url: string,
    extraHeaders?: Readonly<Record<string, string>>,
    credentials?: RequestCredentials,
  ): Promise<Uint8Array> {
    if (!isSafeFontUrl(url)) {
      throw new Error('Unsafe font URL');
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.fetchTimeoutMs);
    const creds = credentials ?? this.config.credentials ?? 'same-origin';
    const headers = { ...this.config.headers, ...extraHeaders };
    const cache: RequestCache = this.config.cachePolicy === 'browser-http-cache' ? 'default' : 'no-store';
    try {
      if (this.config.fetchFont !== undefined) {
        const ctx: FontFetchContext = {
          family,
          url,
          purpose: 'both',
          credentials: creds,
          signal: ctrl.signal,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        };
        const result = await this.config.fetchFont(ctx);
        if (result instanceof Response) {
          if (!result.ok) {
            const err = new Error(`Font fetch failed: ${result.status}`);
            (err as { status?: number }).status = result.status;
            throw err;
          }
          return new Uint8Array(await result.arrayBuffer());
        }
        return toUint8(result);
      }
      const response = await fetch(url, {
        cache,
        credentials: creds,
        signal: ctrl.signal,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      });
      if (!response.ok) {
        const err = new Error(`Font fetch failed: ${response.status}`);
        (err as { status?: number }).status = response.status;
        throw err;
      }
      return new Uint8Array(await response.arrayBuffer());
    } finally {
      clearTimeout(timer);
    }
  }

  private failureFrom(
    err: unknown,
    url: string | undefined,
    kind?: FontResolutionEntry['failures'][number]['kind'],
  ): FontResolutionEntry['failures'][number] {
    const status = (err as { status?: number } | undefined)?.status;
    const message = err instanceof Error ? err.message : String(err);
    return {
      kind: kind ?? classifyFetchFailure(err, status),
      message,
      ...(url !== undefined ? { redactedUrl: redactFontUrl(url) } : {}),
      ...(status !== undefined ? { status } : {}),
    };
  }
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
