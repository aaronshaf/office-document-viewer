/**
 * Reading-order recovery: span-level recursive XY-cut → visual lines.
 *
 * Key property: columns are separated BEFORE spans are welded into lines, so
 * two-column papers whose baselines align across the gutter (IEEE, LaTeX, Word
 * grid) and side-by-side form cells never merge into one interleaved line.
 *
 * Pure functions, zero dependencies. Geometry is top-down page points.
 */

import type { PdfA11yBBox, PdfA11yPageInput, PdfA11ySpanInput } from './types.js';
import {
  detectDirection,
  detectVisualRtlOrder,
  expandFusedRtlDate,
  isCjkChar,
  joinTextSmart,
  normalizeLigatures,
  normalizeRtlSpanForPage,
  restoreEmbeddedLtrRuns,
  sanitizeA11yText,
} from './scripts.js';

export interface VisualLine {
  /** Baseline of the dominant (most characters) span. */
  readonly y: number;
  readonly x0: number;
  readonly x1: number;
  /** Dominant (character-weighted) font size. */
  readonly size: number;
  readonly spans: readonly PdfA11ySpanInput[];
  readonly text: string;
  /** Author-tagged structure role (`H1`, `LI`, `Code`, `Artifact`, …) when known. */
  readonly role?: string;
  readonly dir: 'ltr' | 'rtl';
  readonly rotated: boolean;
  readonly isMono: boolean;
  readonly isArtifact: boolean;
}

export interface OrderedLines {
  readonly lines: readonly VisualLine[];
  readonly multiColumn: boolean;
  /** Span ids in reading order (hidden / excluded / empty spans are omitted). */
  readonly spanOrder: readonly string[];
}

// ---------------------------------------------------------------------------
// Small helpers (exported for sibling modules)
// ---------------------------------------------------------------------------

export function roundSize(size: number): number {
  return Math.round(size * 2) / 2;
}

const BOLD_FONT_RE = /bold|black|heavy|semibold|demi/i;

export function isBoldSpan(span: PdfA11ySpanInput): boolean {
  return span.bold === true || (span.fontFamily !== undefined && BOLD_FONT_RE.test(span.fontFamily));
}

/** True when every non-blank span of the line is bold. */
export function isLineAllBold(line: VisualLine): boolean {
  let any = false;
  for (const s of line.spans) {
    if (s.text.trim() === '' && (s.actualText ?? '').trim() === '') continue;
    any = true;
    if (!isBoldSpan(s)) return false;
  }
  return any;
}

export function lineBBox(line: VisualLine): PdfA11yBBox {
  return { x0: line.x0, y0: line.y - line.size * 0.8, x1: line.x1, y1: line.y + line.size * 0.25 };
}

export function unionBBox(boxes: readonly PdfA11yBBox[]): PdfA11yBBox {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    if (b.x0 < x0) x0 = b.x0;
    if (b.y0 < y0) y0 = b.y0;
    if (b.x1 > x1) x1 = b.x1;
    if (b.y1 > y1) y1 = b.y1;
  }
  if (!Number.isFinite(x0)) return { x0: 0, y0: 0, x1: 0, y1: 0 };
  return { x0, y0, x1, y1 };
}

const KNOWN_TAGS: ReadonlySet<string> = new Set([
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'Title',
  'P',
  'L',
  'LI',
  'Lbl',
  'LBody',
  'Code',
  'Artifact',
  'Caption',
  'Figure',
  'Note',
  'TH',
  'TD',
  'Quote',
]);

function normalizedRotation(deg: number | undefined): number {
  if (deg === undefined || !Number.isFinite(deg)) return 0;
  const r = ((deg % 360) + 360) % 360;
  return r > 180 ? r - 360 : r;
}

function isRotated(deg: number | undefined): boolean {
  return Math.abs(normalizedRotation(deg)) > 5;
}

function estimateWidth(text: string, size: number, trackEm: number): number {
  let w = 0;
  let n = 0;
  for (const ch of text) {
    w += isCjkChar(ch) ? size : size * 0.5;
    n++;
  }
  return w + n * trackEm * size;
}

// ---------------------------------------------------------------------------
// Document body size
// ---------------------------------------------------------------------------

/**
 * Character-weighted median font size across the whole document, ignoring
 * hidden, rotated and author-artifact spans (and monospace spans when any
 * proportional text exists, so code-heavy documents do not skew the body size).
 */
export function computeDocumentBodySize(pages: readonly PdfA11yPageInput[]): number {
  const weights = new Map<number, number>();
  const monoWeights = new Map<number, number>();
  for (const page of pages) {
    for (const s of page.spans) {
      if (s.hidden === true || (s.opacity !== undefined && s.opacity <= 0)) continue;
      if (s.isArtifact === true || s.markedTag === 'Artifact') continue;
      if (isRotated(s.rotationDeg)) continue;
      if (!(s.fontSizePt > 0)) continue;
      const n = sanitizeA11yText(s.actualText ?? s.text).replace(/\s+/g, '').length;
      if (n === 0) continue;
      const bucket = roundSize(s.fontSizePt);
      const target = s.isMono === true ? monoWeights : weights;
      target.set(bucket, (target.get(bucket) ?? 0) + n);
    }
  }
  const use = weights.size > 0 ? weights : monoWeights;
  if (use.size === 0) return 10;
  const entries = [...use.entries()].sort((a, b) => a[0] - b[0]);
  let total = 0;
  for (const [, w] of entries) total += w;
  let acc = 0;
  for (const [size, w] of entries) {
    acc += w;
    if (acc >= total / 2) return size;
  }
  return entries[entries.length - 1]?.[0] ?? 10;
}

// ---------------------------------------------------------------------------
// Items (internal normalised spans)
// ---------------------------------------------------------------------------

interface Item {
  readonly span: PdfA11ySpanInput;
  /** Spans sharing the same /ActualText replacement — carried along, contribute no text. */
  readonly extra: PdfA11ySpanInput[];
  readonly text: string;
  readonly x0: number;
  readonly x1: number;
  readonly y: number;
  readonly size: number;
  readonly mono: boolean;
  readonly artifact: boolean;
  readonly role: string | undefined;
  readonly trackEm: number;
  readonly rotationDeg: number;
}

function resolveRole(page: PdfA11yPageInput, s: PdfA11ySpanInput): string | undefined {
  if (s.mcid !== undefined) {
    const r = page.structRoles?.get(s.mcid);
    if (r !== undefined && r !== '') return r;
  }
  if (s.markedTag !== undefined && KNOWN_TAGS.has(s.markedTag)) return s.markedTag;
  return undefined;
}

/** The text a span contributes: `/ActualText` wins over glyph text; PUA stripped, ligatures expanded. */
export function spanDisplayText(s: PdfA11ySpanInput, pageIsVisualRtl?: boolean): string {
  if (s.actualText !== undefined) {
    return normalizeLigatures(sanitizeA11yText(s.actualText)).replace(/[\r\n\t]+/g, ' ');
  }
  const clean = normalizeLigatures(sanitizeA11yText(s.text)).replace(/[\r\n\t]+/g, ' ');
  // Untagged PDFs paint RTL runs in visual order (ISO 32000-1 §14.8.2.3.2): recover logical order.
  const visual = pageIsVisualRtl ?? visualRtlPageBySpan.get(s) ?? false;
  const logical = normalizeRtlSpanForPage(clean, visual);
  return visual ? expandFusedRtlDate(logical) : logical;
}

/** Page-level visual-RTL verdict per span object, so every caller of `spanDisplayText` agrees with `buildItems`. */
const visualRtlPageBySpan = new WeakMap<PdfA11ySpanInput, boolean>();

function pageIsVisualRtl(page: PdfA11yPageInput): boolean {
  const verdict = detectVisualRtlOrder(
    page.spans.filter((s) => s.actualText === undefined && s.hidden !== true).map((s) => s.text),
  );
  for (const s of page.spans) visualRtlPageBySpan.set(s, verdict);
  return verdict;
}

function spanWidthPt(s: PdfA11ySpanInput): number {
  if (s.widthPt !== undefined && s.widthPt > 0) return s.widthPt;
  const n = Math.max(1, [...s.text].length);
  return Math.max(s.fontSizePt * 0.5, n * s.fontSizePt * 0.5);
}

/**
 * Type3 / color-emoji glyphs are stored twice: the ink is painted as paths or
 * images, and the Unicode text is marked invisible (`Tr` 3, `opacity: 0`) so a
 * renderer does not draw it twice. That text is the only copy of the characters
 * when no visible span covers the same ink. A true duplicate (an invisible
 * text layer sitting on top of visible text) still overlaps and stays dropped.
 */
/**
 * Color-emoji fonts often paint the glyph as an image and store the Unicode
 * digits in an invisible text span (`opacity: 0`). Only those numeric backing
 * spans are recovered; ordinary invisible text (`GHOST`) stays dropped.
 */
function isEmojiDigitBacking(span: PdfA11ySpanInput): boolean {
  if (span.opacity === undefined || span.opacity > 0) return false;
  const family = span.fontFamily ?? '';
  if (!/emoji|symbol|wingding|webding|dingbat/i.test(family)) return false;
  return /^[\d.,:+\-/]+$/.test(span.text.trim());
}

function invisibleTextDuplicatesVisible(span: PdfA11ySpanInput, page: PdfA11yPageInput): boolean {
  const width = spanWidthPt(span);
  const x0 = span.xPt;
  const x1 = span.xPt + width;
  for (const other of page.spans) {
    if (other === span || other.hidden === true) continue;
    if (other.opacity !== undefined && other.opacity <= 0) continue;
    const dy = Math.abs(other.yPt - span.yPt);
    if (dy > Math.max(1.6, 0.4 * Math.max(span.fontSizePt, other.fontSizePt))) continue;
    const ow = spanWidthPt(other);
    const overlap = Math.min(x1, other.xPt + ow) - Math.max(x0, other.xPt);
    if (overlap > 0.5 * width) return true;
  }
  return false;
}

function buildItems(page: PdfA11yPageInput, excluded: ReadonlySet<string> | undefined): Item[] {
  const items: Item[] = [];
  const seenActual = new Map<string, Item>();
  const visualRtl = pageIsVisualRtl(page);
  for (const s of page.spans) {
    if (excluded?.has(s.id)) continue;
    if (s.hidden === true) continue;
    if (s.opacity !== undefined && s.opacity <= 0 && (!isEmojiDigitBacking(s) || invisibleTextDuplicatesVisible(s, page))) continue;
    const hasActual = s.actualText !== undefined;
    const text = spanDisplayText(s, visualRtl);
    const size = s.fontSizePt > 0 ? s.fontSizePt : 10;
    const role = resolveRole(page, s);
    // One /ActualText replaces a whole marked-content sequence: keep it once.
    if (hasActual && s.mcid !== undefined) {
      const key = `${s.mcid}\u0000${s.actualText}`;
      const first = seenActual.get(key);
      if (first !== undefined) {
        first.extra.push(s);
        continue;
      }
      if (text.trim() === '') continue;
      const item = makeItem(s, text, size, role);
      seenActual.set(key, item);
      items.push(item);
      continue;
    }
    if (text.trim() === '') continue;
    items.push(makeItem(s, text, size, role));
  }
  return items;
}

function makeItem(s: PdfA11ySpanInput, text: string, size: number, role: string | undefined): Item {
  const trackEm = s.trackEm ?? 0;
  const width = s.widthPt !== undefined && s.widthPt >= 0 ? s.widthPt : estimateWidth(text, size, trackEm);
  return {
    span: s,
    extra: [],
    text,
    x0: s.xPt,
    x1: s.xPt + width,
    y: s.yPt,
    size,
    mono: s.isMono === true,
    artifact: s.isArtifact === true || s.markedTag === 'Artifact' || role === 'Artifact',
    role,
    trackEm,
    rotationDeg: normalizedRotation(s.rotationDeg),
  };
}

// ---------------------------------------------------------------------------
// Rows (baseline grouping) and segments (gutter-split line candidates)
// ---------------------------------------------------------------------------

interface Row {
  y: number;
  size: number;
  readonly items: Item[];
}

/**
 * A single oversized glyph (a drop cap) must not set the row's vertical band.
 * Its baseline may sit a line or two below the cap's top, and using that font
 * size as `big` pulls later body lines — and the facing column — into one row.
 */
function isDropCapGlyph(it: Item, band: number): boolean {
  return band > 0 && it.text.trim().length <= 2 && it.size >= 2.2 * band;
}

function sameRow(row: Row, it: Item, drop = false): boolean {
  const itSize = drop ? row.size : it.size;
  const big = Math.max(row.size, itSize);
  const small = Math.min(row.size, itSize);
  if (small / big >= 0.85) return Math.abs(it.y - row.y) <= Math.max(1.5, 0.3 * big);
  // Different sizes: allow a raised (superscript) or slightly lowered (subscript) small span.
  const bigY = row.size >= itSize ? row.y : it.y;
  const smallY = row.size >= itSize ? it.y : row.y;
  const d = smallY - bigY;
  return d >= -0.5 * big && d <= 0.3 * big;
}

function groupRows(items: readonly Item[]): Row[] {
  const prose = items.filter((it) => it.text.trim().length > 2);
  const body = median((prose.length > 0 ? prose : items).map((it) => it.size));
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x0 - b.x0);
  const rows: Row[] = [];
  for (const it of sorted) {
    const drop = isDropCapGlyph(it, body);
    const last = rows[rows.length - 1];
    if (last !== undefined && sameRow(last, it, drop)) {
      last.items.push(it);
      if (!drop && it.size > last.size) {
        last.size = it.size;
        last.y = it.y;
      }
    } else {
      rows.push({ y: it.y, size: drop && body > 0 ? body : it.size, items: [it] });
    }
  }
  return rows;
}

const BARE_MARKER_RE = /^(?:[•●▪◦‣–—\-・]|\d{1,3}[.)]|\([a-z0-9]{1,4}\)|[a-z]\)|（[一二三四五六七八九十\d]+）|[①-⑳])$/;
const TRAILING_PAGE_NUM_RE = /^(?:\d{1,4}|[ivxlcdm]{1,6})$/i;
const DOT_LEADER_FRAGMENT_RE = /^\.{2,}\s*\d{0,4}$/;
const DOT_LEADER_TAIL_RE = /(?:\.\s*){3,}\d*\s*$/;
const MARGIN_LINE_NUM_MAX_WIDTH_PT = 32;
const PURE_INTEGER_TOKEN_RE = /^\d+$/;

/** Narrow left-margin integers (code line numbers) are not a text column. */
function isMarginLineNumberItem(it: Item): boolean {
  const t = it.text.trim();
  if (!PURE_INTEGER_TOKEN_RE.test(t)) return false;
  return it.x1 - it.x0 < MARGIN_LINE_NUM_MAX_WIDTH_PT;
}

function gutterThreshold(a: Item, b: Item): number {
  let size = Math.max(a.size, b.size);
  const aDrop = b.size > 0 && a.text.trim().length <= 2 && a.size >= 2.2 * b.size;
  const bDrop = a.size > 0 && b.text.trim().length <= 2 && b.size >= 2.2 * a.size;
  if (aDrop || bDrop) size = Math.min(a.size, b.size);
  return Math.max(14, 1.8 * size);
}

/** Splits one baseline row into segments at wide horizontal gutters (never welds across them). */
function splitRowSegments(row: Row): Item[][] {
  const sorted = [...row.items].sort((a, b) => a.x0 - b.x0);
  const segments: Item[][] = [];
  let current: Item[] = [];
  let curX1 = -Infinity;
  for (const it of sorted) {
    const prev = current[current.length - 1];
    if (prev === undefined) {
      current = [it];
      curX1 = it.x1;
      continue;
    }
    const gap = it.x0 - curX1;
    let split = gap >= gutterThreshold(prev, it);
    if (split && (DOT_LEADER_FRAGMENT_RE.test(it.text.trim()) || DOT_LEADER_TAIL_RE.test(prev.text))) {
      split = false;
    }
    // A page number that ends the row belongs to the TOC entry on its left.
    // A number with more prose after it is the start of another column.
    if (split && TRAILING_PAGE_NUM_RE.test(it.text.trim())) {
      const rest = sorted.slice(sorted.indexOf(it));
      const tailIsPageNumber = rest.every((s) => TRAILING_PAGE_NUM_RE.test(s.text.trim()));
      // A column gutter is a few ems; a TOC page number sits much farther right.
      const wideGap = it.x0 - curX1 >= 48;
      if (tailIsPageNumber && wideGap && /\p{L}/u.test(current.map((i) => i.text).join(''))) split = false;
    }
    if (!split && prev.artifact !== it.artifact && gap > 2) split = true;
    if (split && prev.mono && it.mono) split = false;
    if (split) {
      // A lone bullet / number marker belongs to the text that follows it, even across a hanging indent.
      const segText = current.map((i) => i.text).join('').trim();
      if (BARE_MARKER_RE.test(segText) && gap < Math.min(72, 6 * it.size)) split = false;
    }
    if (split && isMarginLineNumberItem(prev) && gap < Math.min(80, 8 * Math.max(prev.size, it.size))) {
      split = false;
    }
    if (split) {
      segments.push(current);
      current = [it];
      curX1 = it.x1;
    } else {
      current.push(it);
      if (it.x1 > curX1) curX1 = it.x1;
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
}

function monoCharWidth(it: Item): number {
  const n = [...it.text].length;
  const w = it.x1 - it.x0;
  if (n > 0 && w > 0 && it.span.widthPt !== undefined) return w / n;
  return it.size * 0.6;
}

/** Positive gap between two spans, whichever is on the left. */
function horizontalGap(a: Item, b: Item): number {
  if (b.x0 >= a.x1 - 0.5) return b.x0 - a.x1;
  if (a.x0 >= b.x1 - 0.5) return a.x0 - b.x1;
  return 0;
}

function weldItems(sortedAsc: readonly Item[], rtl: boolean): string {
  // RTL lines are stored visually left-to-right. Reverse into reading order, then
  // put embedded numbers and Latin words back into their own left-to-right order.
  const ordered = rtl ? restoreEmbeddedLtrRuns([...sortedAsc].reverse()) : [...sortedAsc];
  const first = ordered[0];
  if (first === undefined) return '';
  // Letter-spaced text drawn one glyph per span: infer the tracking so word gaps still show.
  let inferredTrack = 0;
  if (ordered.length >= 4) {
    const singles = ordered.filter((i) => [...i.text.trim()].length === 1).length;
    // A Latin prose row that merely contains a few one-letter spans (italic math variables "L", "O" between long
    // runs) is not letter-spaced text: inferring a tracking value there swallowed the word gaps around the
    // variables ("that LO must" -> "thatLOmust"). Tracked text is single glyphs end to end, so a long Latin run
    // next to >= 2 single Latin letters rules the inference out. (Punctuation / CJK / RTL singles still infer.)
    const longestLatinRun = ordered.reduce((n, i) => (/\p{Script=Latin}/u.test(i.text) ? Math.max(n, [...i.text.trim()].length) : n), 0);
    const latinSingles = ordered.filter((i) => /^\p{Script=Latin}$/u.test(i.text.trim())).length;
    let singleRun = 0;
    let maxSingleRun = 0;
    for (const i of ordered) {
      singleRun = /^\p{Script=Latin}$/u.test(i.text.trim()) ? singleRun + 1 : 0;
      maxSingleRun = Math.max(maxSingleRun, singleRun);
    }
    // ("F","I","G","U","R","E" is a run of 6 single letters: tracked; "L","O" between long runs is a run of 2.)
    const mathVariableRow = longestLatinRun > 8 && latinSingles >= 2 && maxSingleRun <= 3;
    if (singles >= ordered.length * 0.6 && !mathVariableRow) {
      const gaps: number[] = [];
      for (let i = 1; i < ordered.length; i++) {
        const a = ordered[i - 1] as Item;
        const b = ordered[i] as Item;
        const gap = horizontalGap(a, b);
        if (gap > 0) gaps.push(gap);
      }
      const g = median(gaps);
      if (g > 0.05 * first.size && g < 0.6 * first.size) inferredTrack = g / first.size;
    }
  }
  let out = first.text;
  let prev = first;
  for (let i = 1; i < ordered.length; i++) {
    const it = ordered[i] as Item;
    const gap = horizontalGap(prev, it);
    const subText = it.text.trim();
    const baseText = prev.text.trim();
    const subscript =
      baseText.length === 1 &&
      /\p{L}/u.test(baseText) &&
      prev.size > 0 &&
      it.size <= prev.size * 0.75 &&
      it.y >= prev.y + 0.12 * prev.size &&
      it.y <= prev.y + 0.55 * prev.size &&
      subText.length > 0 &&
      subText.length <= 4 &&
      /\p{L}/u.test(subText) &&
      gap < 0.5 * prev.size;
    if (subscript && !/\s$/.test(out) && !/^\s/.test(it.text)) {
      out += ` ${it.text}`;
      prev = it;
      continue;
    }
    if (prev.mono && it.mono && !/\s$/.test(out) && !/^\s/.test(it.text)) {
      const spaces = Math.max(0, Math.round(gap / monoCharWidth(prev)));
      out += ' '.repeat(spaces) + it.text;
    } else {
      const track = it.trackEm !== 0 ? it.trackEm : prev.trackEm !== 0 ? prev.trackEm : inferredTrack;
      out = joinTextSmart(out, it.text, gap, Math.max(prev.size, it.size), track);
    }
    prev = it;
  }
  return out;
}

function tidyLineText(text: string, mono: boolean): string {
  if (mono) return text.replace(/\s+$/, '');
  return text.replace(/\s+/g, ' ').trim();
}

function dominant<T>(entries: readonly T[], weight: (t: T) => number, key: (t: T) => number): T | undefined {
  let best: T | undefined;
  let bestW = -1;
  for (const e of entries) {
    const w = weight(e);
    if (w > bestW || (w === bestW && best !== undefined && key(e) > key(best))) {
      best = e;
      bestW = w;
    }
  }
  return best;
}

function makeLine(segment: readonly Item[]): VisualLine | undefined {
  const asc = [...segment].sort((a, b) => a.x0 - b.x0);
  const segRtl = detectDirection(asc.map((i) => i.text).join('')) === 'rtl';
  const text = tidyLineText(weldItems(asc, segRtl), asc.every((i) => i.mono));
  if (text === '') return undefined;
  const ordered = segRtl ? [...asc].reverse() : asc;
  const weightOf = (i: Item): number => i.text.replace(/\s+/g, '').length;
  const dom = dominant(asc, weightOf, (i) => i.size) as Item;
  let monoW = 0;
  let totalW = 0;
  let artifactAll = true;
  const roleWeights = new Map<string, number>();
  for (const i of asc) {
    const w = weightOf(i);
    totalW += w;
    if (i.mono) monoW += w;
    if (!i.artifact) artifactAll = false;
    if (i.role !== undefined) roleWeights.set(i.role, (roleWeights.get(i.role) ?? 0) + w);
  }
  let role: string | undefined;
  let roleW = -1;
  for (const [r, w] of roleWeights) {
    if (w > roleW) {
      role = r;
      roleW = w;
    }
  }
  const spans: PdfA11ySpanInput[] = [];
  for (const i of ordered) {
    spans.push(i.span);
    for (const e of i.extra) spans.push(e);
  }
  const base = {
    y: dom.y,
    x0: Math.min(...asc.map((i) => i.x0)),
    x1: Math.max(...asc.map((i) => i.x1)),
    size: dom.size,
    spans,
    text,
    dir: segRtl ? ('rtl' as const) : ('ltr' as const),
    rotated: false,
    isMono: totalW > 0 && monoW * 2 > totalW,
    isArtifact: artifactAll,
  };
  return role !== undefined ? { ...base, role } : base;
}

// ---------------------------------------------------------------------------
// Rotated spans (side stamps, landscape table headers)
// ---------------------------------------------------------------------------

function buildRotatedLines(items: readonly Item[]): VisualLine[] {
  const lines: VisualLine[] = [];
  const buckets = new Map<number, Item[]>();
  for (const it of items) {
    const b = Math.round(it.rotationDeg / 5) * 5;
    const list = buckets.get(b);
    if (list) list.push(it);
    else buckets.set(b, [it]);
  }
  for (const [deg, list] of buckets) {
    const vertical = Math.abs(Math.abs(deg) - 90) <= 45;
    // For vertical text the baseline coordinate that separates lines is x; along-line is y.
    const sorted = [...list].sort((a, b) => (vertical ? a.x0 - b.x0 || a.y - b.y : a.y - b.y || a.x0 - b.x0));
    const groups: Item[][] = [];
    for (const it of sorted) {
      const g = groups[groups.length - 1];
      const ref = g?.[0];
      const sepA = vertical ? it.x0 : it.y;
      const sepB = ref === undefined ? 0 : vertical ? ref.x0 : ref.y;
      if (g !== undefined && Math.abs(sepA - sepB) <= Math.max(2, 0.6 * it.size)) g.push(it);
      else groups.push([it]);
    }
    for (const g of groups) {
      // Reading direction along the line.
      let ordered: Item[];
      if (vertical) ordered = [...g].sort((a, b) => (deg > 0 ? b.y - a.y : a.y - b.y));
      else ordered = [...g].sort((a, b) => b.x0 - a.x0);
      let text = '';
      for (const it of ordered) text = text === '' ? it.text.trim() : joinTextSmart(text, it.text.trim(), it.size * 0.3, it.size);
      text = text.replace(/\s+/g, ' ').trim();
      if (text === '') continue;
      const dom = dominant(g, (i) => i.text.length, (i) => i.size) as Item;
      const spans: PdfA11ySpanInput[] = [];
      for (const it of ordered) {
        spans.push(it.span);
        for (const e of it.extra) spans.push(e);
      }
      lines.push({
        y: Math.min(...g.map((i) => i.y)),
        x0: Math.min(...g.map((i) => i.x0)),
        x1: Math.max(...g.map((i) => i.x1)),
        size: dom.size,
        spans,
        text,
        dir: detectDirection(text),
        rotated: true,
        isMono: false,
        isArtifact: g.every((i) => i.artifact),
      });
    }
  }
  return lines.sort((a, b) => a.y - b.y || a.x0 - b.x0);
}

// ---------------------------------------------------------------------------
// Recursive XY-cut
// ---------------------------------------------------------------------------

const MIN_GUTTER_PT = 10;
const MAX_DEPTH = 6;

function sideIsMarginLineNumberStrip(items: readonly Item[]): boolean {
  if (items.length === 0) return false;
  if (!items.every((it) => PURE_INTEGER_TOKEN_RE.test(it.text.trim()))) return false;
  const x0 = Math.min(...items.map((i) => i.x0));
  const x1 = Math.max(...items.map((i) => i.x1));
  return x1 - x0 < MARGIN_LINE_NUM_MAX_WIDTH_PT;
}

/** Prose-sized span on one side of a gutter (not a line number or lone list marker). */
function itemIsSubstantiveColumnContent(it: Item, bandWidth: number): boolean {
  if (isMarginLineNumberItem(it)) return false;
  const t = it.text.trim();
  if (BARE_MARKER_RE.test(t)) return false;
  const w = it.x1 - it.x0;
  return t.replace(/\s+/g, '').length >= 6 || w >= Math.max(36, 0.12 * bandWidth);
}

/**
 * Rows where both sides of `mid` carry real column body, not margin stubs or
 * empty whitespace beside short left-aligned lines.
 */
function parallelSubstantiveRowCount(rows: readonly Row[], mid: number, bandWidth: number): number {
  let n = 0;
  for (const r of rows) {
    const left = r.items.filter((it) => (it.x0 + it.x1) / 2 < mid);
    const right = r.items.filter((it) => (it.x0 + it.x1) / 2 >= mid);
    if (sideIsMarginLineNumberStrip(left)) continue;
    const leftSub = left.some((it) => itemIsSubstantiveColumnContent(it, bandWidth));
    const rightSub = right.some((it) => itemIsSubstantiveColumnContent(it, bandWidth));
    if (leftSub && rightSub) n++;
  }
  return n;
}

interface Core {
  readonly a: number;
  readonly b: number;
  readonly wall: boolean;
}

interface CutContext {
  readonly vWalls: readonly PdfA11yBBox[];
  readonly hRules: readonly PdfA11yBBox[];
  multi: boolean;
}

function collectWalls(page: PdfA11yPageInput): { vWalls: PdfA11yBBox[]; hRules: PdfA11yBBox[] } {
  const vWalls: PdfA11yBBox[] = [];
  const hRules: PdfA11yBBox[] = [];
  for (const g of page.graphics ?? []) {
    const w = g.bbox.x1 - g.bbox.x0;
    const h = g.bbox.y1 - g.bbox.y0;
    if (g.kind === 'v-line' || (g.kind === 'rect' && w <= 2.5 && h >= 30)) vWalls.push(g.bbox);
    else if (g.kind === 'h-line' || (g.kind === 'rect' && h <= 2.5 && w >= 30)) hRules.push(g.bbox);
  }
  return { vWalls, hRules };
}

function findGutterCores(rows: readonly Row[], items: readonly Item[], ctx: CutContext): Core[] {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const it of items) {
    if (it.x0 < minX) minX = it.x0;
    if (it.x1 > maxX) maxX = it.x1;
    if (it.y < minY) minY = it.y;
    if (it.y > maxY) maxY = it.y;
  }
  const W = maxX - minX;
  if (!(W >= 120)) return [];
  const n = Math.ceil(W) + 1;
  const support = new Int32Array(n);
  for (const row of rows) {
    const ivs = row.items.map((i) => [i.x0 - minX, i.x1 - minX] as const).sort((p, q) => p[0] - q[0]);
    let cursor = 0;
    const mark = (from: number, to: number): void => {
      if (to - from < MIN_GUTTER_PT) return;
      const lo = Math.max(0, Math.ceil(from));
      const hi = Math.min(n - 1, Math.floor(to));
      for (let x = lo; x <= hi; x++) support[x] = (support[x] ?? 0) + 1;
    };
    for (const [s, e] of ivs) {
      mark(cursor, s);
      if (e > cursor) cursor = e;
    }
    mark(cursor, W);
  }
  const lo = Math.floor(0.25 * W);
  const hi = Math.ceil(0.75 * W);
  let peak = 0;
  for (let x = lo; x <= hi && x < n; x++) peak = Math.max(peak, support[x] ?? 0);
  const cores: Core[] = [];
  if (peak >= 3) {
    const thr = Math.max(3, Math.ceil(peak * 0.8));
    let start = -1;
    const runs: Array<{ a: number; b: number; score: number }> = [];
    for (let x = lo; x <= hi + 1; x++) {
      const v = x <= hi && x < n ? (support[x] ?? 0) : 0;
      if (v >= thr) {
        if (start < 0) start = x;
      } else if (start >= 0) {
        const a = start;
        const b = x - 1;
        let s = 0;
        for (let k = a; k <= b; k++) s += support[k] ?? 0;
        if (b - a >= MIN_GUTTER_PT) runs.push({ a: minX + a, b: minX + b, score: s });
        start = -1;
      }
    }
    runs.sort((p, q) => q.score - p.score);
    for (const r of runs.slice(0, 3)) cores.push({ a: r.a, b: r.b, wall: false });
  }
  // Vertical ruling walls make narrower gutters legitimate.
  const bandH = Math.max(1, maxY - minY);
  for (const w of ctx.vWalls) {
    const cx = (w.x0 + w.x1) / 2;
    if (cx < minX + 0.25 * W || cx > minX + 0.75 * W) continue;
    const overlap = Math.min(w.y1, maxY) - Math.max(w.y0, minY);
    if (overlap < 0.5 * bandH) continue;
    if (cores.some((c) => cx >= c.a - 2 && cx <= c.b + 2)) continue;
    cores.push({ a: cx - 1.5, b: cx + 1.5, wall: true });
    if (cores.length >= 5) break;
  }
  return cores;
}

type Band =
  | { readonly kind: 'span'; readonly items: Item[] }
  | { readonly kind: 'cols'; readonly left: Item[]; readonly right: Item[]; readonly rows: Row[] };

/**
 * True when one side of a candidate gutter is the same short label on most
 * rows (a running head or "Figure" stub), not a column of prose.
 */
function sideIsRepeatedMarginLabel(rows: readonly Row[], mid: number, left: boolean): boolean {
  const texts: string[] = [];
  for (const row of rows) {
    const side = row.items.filter((it) => (it.x0 + it.x1) / 2 < mid === left);
    const text = side
      .map((it) => it.text.trim())
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text !== '') texts.push(text);
  }
  if (texts.length < 4) return false;
  const short = texts.filter((t) => t.length <= 42);
  if (short.length / texts.length < 0.7) return false;
  const prefixes = new Map<string, number>();
  for (const t of short) {
    const prefix = t.slice(0, Math.min(10, t.length));
    if (prefix.length < 4) continue;
    prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1);
  }
  let best = 0;
  for (const n of prefixes.values()) best = Math.max(best, n);
  return best >= 3 && best / short.length >= 0.55;
}

function tryCore(rows: readonly Row[], core: Core, ctx: CutContext, W: number): Band[] | undefined {
  const mid = (core.a + core.b) / 2;
  const w = Math.max(core.b - core.a, 3);
  const margin = Math.max(0.25 * w, 1.5);
  const isSpanning = (it: Item): boolean => it.x0 < mid - margin && it.x1 > mid + margin;
  // h-rules straddling the gutter behave like spanning elements (band separators).
  const seps = ctx.hRules
    .filter((r) => r.x0 < mid - margin && r.x1 > mid + margin)
    .map((r) => (r.y0 + r.y1) / 2)
    .sort((a, b) => a - b);
  type Ev = { y: number; row?: Row };
  const events: Ev[] = [...rows.map((row) => ({ y: row.y, row })), ...seps.map((y) => ({ y }))].sort(
    (a, b) => a.y - b.y,
  );
  const bands: Array<{ spanning: boolean; rows: Row[] }> = [];
  let curCols: Row[] = [];
  let curSpan: Row[] = [];
  const flushCols = (): void => {
    if (curCols.length > 0) bands.push({ spanning: false, rows: curCols });
    curCols = [];
  };
  const flushSpan = (): void => {
    if (curSpan.length > 0) bands.push({ spanning: true, rows: curSpan });
    curSpan = [];
  };
  for (const ev of events) {
    if (ev.row === undefined) {
      flushCols();
      flushSpan();
      continue;
    }
    if (ev.row.items.some(isSpanning)) {
      flushCols();
      curSpan.push(ev.row);
    } else {
      flushSpan();
      curCols.push(ev.row);
    }
  }
  flushCols();
  flushSpan();

  const out: Band[] = [];
  let anyCols = false;
  for (const b of bands) {
    const all = b.rows.flatMap((r) => r.items);
    if (b.spanning) {
      out.push({ kind: 'span', items: all });
      continue;
    }
    const left: Item[] = [];
    const right: Item[] = [];
    const leftRows: Row[] = [];
    const rightRows: Row[] = [];
    for (const r of b.rows) {
      let hasL = false;
      let hasR = false;
      for (const it of r.items) {
        if ((it.x0 + it.x1) / 2 < mid) {
          left.push(it);
          hasL = true;
        } else {
          right.push(it);
          hasR = true;
        }
      }
      if (hasL) leftRows.push(r);
      if (hasR) rightRows.push(r);
    }
    if (sideIsMarginLineNumberStrip(left)) {
      out.push({ kind: 'span', items: all });
      continue;
    }
    let ok = parallelSubstantiveRowCount(b.rows, mid, W) >= 3;
    if (ok) {
      const lMin = leftRows[0]?.y ?? 0;
      const lMax = leftRows[leftRows.length - 1]?.y ?? 0;
      const rMin = rightRows[0]?.y ?? 0;
      const rMax = rightRows[rightRows.length - 1]?.y ?? 0;
      const overlap = Math.min(lMax, rMax) - Math.max(lMin, rMin);
      const shorter = Math.min(lMax - lMin, rMax - rMin);
      ok = shorter > 0 && overlap >= 0.5 * shorter;
    }
    if (ok) {
      const leftBody = left.filter((i) => itemIsSubstantiveColumnContent(i, W));
      const rightBody = right.filter((i) => itemIsSubstantiveColumnContent(i, W));
      if (leftBody.length === 0 || rightBody.length === 0) {
        ok = false;
      } else {
        const lw = Math.max(...leftBody.map((i) => i.x1)) - Math.min(...leftBody.map((i) => i.x0));
        const rw = Math.max(...rightBody.map((i) => i.x1)) - Math.min(...rightBody.map((i) => i.x0));
        ok = Math.min(lw, rw) >= 0.15 * W;
      }
    }
    // A repeated short label in the margin (a running head stamped beside every
    // TOC row) is not a text column, even when the gap looks like a gutter.
    if (ok && (sideIsRepeatedMarginLabel(b.rows, mid, true) || sideIsRepeatedMarginLabel(b.rows, mid, false))) {
      ok = false;
    }
    // A real gutter does not slice through a line. If two spans on one baseline
    // nearly touch across the cut, the "columns" are one tracked or centered line.
    if (ok) {
      for (const r of b.rows) {
        const sorted = [...r.items].sort((a, c) => a.x0 - c.x0);
        for (let i = 1; i < sorted.length; i++) {
          const a = sorted[i - 1];
          const c = sorted[i];
          if (a === undefined || c === undefined) continue;
          const aLeft = (a.x0 + a.x1) / 2 < mid;
          const cLeft = (c.x0 + c.x1) / 2 < mid;
          if (aLeft === cLeft) continue;
          // Smaller of the two sizes: an oversized drop cap beside the gutter must not read as touching.
          if (c.x0 - a.x1 < Math.max(6, 0.55 * Math.min(a.size, c.size))) {
            ok = false;
            break;
          }
        }
        if (!ok) break;
      }
    }
    // TOC / dot-leader rows that span the gutter are one logical line, not two columns.
    if (ok) {
      const spanningTitle = b.rows.some((r) =>
        r.items.some((it) => it.x0 < mid - margin && it.x1 > mid + margin && DOT_LEADER_TAIL_RE.test(it.text)),
      );
      if (spanningTitle) ok = false;
    }
    if (ok && core.wall) {
      // Wall-backed gutter: both sides must be clear of the wall.
      ok = left.every((i) => i.x1 <= core.b + 1) && right.every((i) => i.x0 >= core.a - 1);
    }
    if (ok) {
      anyCols = true;
      out.push({ kind: 'cols', left, right, rows: b.rows });
    } else {
      out.push({ kind: 'span', items: all });
    }
  }
  return anyCols ? out : undefined;
}

function blockIsRtl(items: readonly Item[]): boolean {
  return detectDirection(items.map((i) => i.text).join(' ')) === 'rtl';
}

const DROP_CAP_LETTER_RE = /^\p{Lu}$/u;

/** Character-weighted median span size inside one XY-cut column band. */
function computeColBodySize(items: readonly Item[]): number {
  const weights = new Map<number, number>();
  for (const it of items) {
    const bucket = roundSize(it.size);
    const n = it.text.replace(/\s+/g, '').length;
    if (n === 0) continue;
    weights.set(bucket, (weights.get(bucket) ?? 0) + n);
  }
  if (weights.size === 0) return 10;
  const entries = [...weights.entries()].sort((a, b) => a[0] - b[0]);
  let total = 0;
  for (const [, w] of entries) total += w;
  let acc = 0;
  for (const [size, w] of entries) {
    acc += w;
    if (acc >= total / 2) return size;
  }
  return entries[entries.length - 1]?.[0] ?? 10;
}

function wrappedBesideDropCap(dc: Item, block: readonly Item[], colBodySize: number, rtl: boolean): Item[] {
  const out: Item[] = [];
  for (const item of block) {
    if (item === dc) continue;
    if (item.size > dc.size * 0.65) continue;
    const beside = rtl
      ? item.x1 <= dc.x0 + 4 && item.x1 >= dc.x0 - 18
      : item.x0 >= dc.x1 - 4 && item.x0 <= dc.x1 + 18;
    if (!beside) continue;
    if (item.y < dc.y - dc.size * 1.15 || item.y > dc.y + colBodySize * 0.6) continue;
    out.push(item);
  }
  return out;
}

function detectDropCap(block: readonly Item[], colBodySize: number, rtl: boolean): Item | undefined {
  if (block.length < 4) return undefined;
  let colMinX = Infinity;
  let colMaxX = -Infinity;
  for (const it of block) {
    colMinX = Math.min(colMinX, it.x0);
    colMaxX = Math.max(colMaxX, it.x1);
  }
  for (const dc of block) {
    const ch = dc.text.trim();
    if (ch.length !== 1 || !DROP_CAP_LETTER_RE.test(ch)) continue;
    if (dc.size < colBodySize * 1.8) continue;
    if (!rtl && dc.x0 > colMinX + 6) continue;
    if (rtl && dc.x1 < colMaxX - 6) continue;
    const beside = wrappedBesideDropCap(dc, block, colBodySize, rtl);
    if (beside.length >= 2) return dc;
  }
  return undefined;
}

function prependDropCapToLine(line: VisualLine, dc: Item): VisualLine {
  const prefix = dc.text.trim();
  const spans: PdfA11ySpanInput[] = [dc.span, ...dc.extra, ...line.spans];
  return {
    ...line,
    x0: Math.min(line.x0, dc.x0),
    text: prefix + line.text,
    spans,
  };
}

/** LibreOffice TOC rows often wrap leaders + page number onto the next baseline. */
function collapseDotLeaderWraps(lines: readonly VisualLine[]): VisualLine[] {
  if (lines.length < 2) return [...lines];
  const out: VisualLine[] = [];
  for (const line of lines) {
    const prev = out[out.length - 1];
    const t = line.text.trim();
    const stripped = t.replace(/\d{1,4}$/, '').trim();
    const leaderOnly = /\./.test(t) && stripped.replace(/\s+/g, '').replace(/\./g, '').length === 0;
    const gap = prev === undefined ? 0 : line.y - prev.y;
    const close =
      prev !== undefined && gap > 0 && gap <= Math.max(22, 1.9 * Math.max(prev.size, line.size, 10));
    const prevHasLeaders =
      prev !== undefined && (DOT_LEADER_TAIL_RE.test(prev.text) || /\.{3,}/.test(prev.text));
    if (prev !== undefined && close && leaderOnly && prevHasLeaders) {
      out[out.length - 1] = {
        ...prev,
        x0: Math.min(prev.x0, line.x0),
        x1: Math.max(prev.x1, line.x1),
        text: prev.text + t,
        spans: [...prev.spans, ...line.spans],
      };
      continue;
    }
    out.push(line);
  }
  return out;
}

function linesFromBlock(block: readonly Item[], blockRtl: boolean, dropCap?: Item): VisualLine[] {
  const pool = dropCap === undefined ? block : block.filter((i) => i !== dropCap);
  const rows = groupRows(pool);
  const out: VisualLine[] = [];
  for (const row of rows) {
    const segments = splitRowSegments(row);
    if (blockRtl) segments.reverse();
    for (const seg of segments) {
      const line = makeLine(seg);
      if (line !== undefined) out.push(line);
    }
  }
  const merged = collapseDotLeaderWraps(out);
  if (dropCap === undefined) return merged;
  const beside = wrappedBesideDropCap(dropCap, block, computeColBodySize(block), blockRtl);
  let anchor: Item | undefined;
  for (const it of beside) {
    if (anchor === undefined || it.y < anchor.y) anchor = it;
  }
  if (anchor === undefined) return merged;
  for (let i = 0; i < merged.length; i++) {
    const line = merged[i];
    if (line === undefined) continue;
    if (line.spans.some((s) => s.id === anchor.span.id)) {
      merged[i] = prependDropCapToLine(line, dropCap);
      break;
    }
  }
  return merged;
}

function xyCut(items: Item[], ctx: CutContext, depth: number): Item[][] {
  if (items.length < 6 || depth >= MAX_DEPTH) return [items];
  const rows = groupRows(items);
  if (rows.length < 6) return [items];
  const cores = findGutterCores(rows, items, ctx);
  let minX = Infinity;
  let maxX = -Infinity;
  for (const it of items) {
    minX = Math.min(minX, it.x0);
    maxX = Math.max(maxX, it.x1);
  }
  const W = maxX - minX;
  for (const core of cores) {
    const bands = tryCore(rows, core, ctx, W);
    if (bands === undefined) continue;
    ctx.multi = true;
    const out: Item[][] = [];
    for (const band of bands) {
      if (band.kind === 'span') {
        for (const part of xyCut(band.items, ctx, depth + 1)) out.push(part);
        continue;
      }
      const rtl = blockIsRtl([...band.left, ...band.right]);
      const sides = rtl ? [band.right, band.left] : [band.left, band.right];
      for (const side of sides) {
        for (const part of xyCut(side, ctx, depth + 1)) out.push(part);
      }
    }
    return out;
  }
  return [items];
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Orders a page's spans into visual lines in reading order.
 *
 * 1. hidden / zero-opacity / excluded spans are dropped; `/ActualText` replaces
 *    the extracted glyph text (ISO 32000-1 §14.9.4);
 * 2. the page is split top-to-bottom into Y-bands at full-width spanning
 *    elements, and each band into N columns at genuine whitespace gutters
 *    (≥ 10 pt, 25–75 % of band width, ≥ 3 segments each side, vertical rules
 *    honoured), recursively — all BEFORE any line welding;
 * 3. spans are welded into lines inside each column, never across a wide
 *    horizontal gutter (`≥ max(14 pt, 1.8 × size)`);
 * 4. RTL bands read right-to-left.
 */
export function extractOrderedLines(
  page: PdfA11yPageInput,
  excludedSpanIds?: ReadonlySet<string>,
): OrderedLines {
  const all = buildItems(page, excludedSpanIds);
  const upright = all.filter((i) => Math.abs(i.rotationDeg) <= 5);
  const rotated = all.filter((i) => Math.abs(i.rotationDeg) > 5);
  const { vWalls, hRules } = collectWalls(page);
  const ctx: CutContext = { vWalls, hRules, multi: false };

  const blocks = xyCut(upright, ctx, 0);
  const lines: VisualLine[] = [];
  for (const block of blocks) {
    if (block.length === 0) continue;
    const blockRtl = blockIsRtl(block);
    const colBody = computeColBodySize(block);
    const dropCap = detectDropCap(block, colBody, blockRtl);
    for (const line of linesFromBlock(block, blockRtl, dropCap)) lines.push(line);
  }
  for (const line of buildRotatedLines(rotated)) lines.push(line);

  const spanOrder: string[] = [];
  for (const line of lines) for (const s of line.spans) spanOrder.push(s.id);
  return { lines, multiColumn: ctx.multi, spanOrder };
}
