/**
 * Map visual PDF lines to closed-loop ground-truth line roles (DOCX/ODT IR).
 *
 * Ground-truth blocks are paragraphs, so every visual LINE that belongs to a GT block inherits that
 * block's label. Matching is containment-based (line ⊆ block) on a "compact" text form — NFKC,
 * ligature-expanded, lowercased, every non-letter/digit removed — which makes it immune to line-break
 * hyphenation, soft hyphens, whitespace and punctuation differences. Because blocks come in document
 * order and PDF lines come in reading order, ties between equally good candidates are broken by
 * proximity to a monotone cursor.
 *
 * Artifacts follow the benchmark's own definition (`isTrueArtifact`: standalone page numbers and
 * header/footer templates) restricted to the page margin bands, plus unmatched running text that repeats
 * on several pages.
 */
import { headingLevelToLineRole, type LineRoleLabel } from '../../../../packages/pdf-a11y/src/model/lineRoleLabels.js';
import { normalizeA11yText, stripListMarker, tokenizeA11yText, type A11yGroundTruth } from './extractGroundTruth.js';
import { isStandalonePageNumber, matchesHeaderFooterTemplate, stripSectionNumber } from './metrics.js';

export interface GtLabeledText {
  readonly text: string;
  readonly label: LineRoleLabel;
}

export type LineMatchReason =
  | 'empty'
  | 'toc'
  | 'artifact-template'
  | 'artifact-repeated'
  | 'exact'
  | 'contained'
  | 'tokens'
  /** ML-N audit inferences (external arXiv labeler only): class-generated heading, reference-list entry, bullet glyph. */
  | 'generated-heading'
  | 'bibliography'
  | 'bullet'
  | 'unmatched';

export interface LineLabelResult {
  readonly label: LineRoleLabel;
  /** False only for lines no GT block could be associated with (label is then `other`). */
  readonly matched: boolean;
  readonly reason: LineMatchReason;
}

export interface LineLabelContext {
  /** 0-based page index within the document (for page-margin / repetition checks). */
  readonly pageIndex?: number;
  /** Line bbox in page coordinates (any y direction) and page height, for the margin-band artifact test. */
  readonly y0?: number;
  readonly y1?: number;
  readonly pageHeightPt?: number;
  /** Number of distinct pages the line's digit-stripped text occurs on (for running headers/footers). */
  readonly repeatedOnPages?: number;
}

/** Dot-leader / ellipsis runs that end a TOC entry (optionally followed by a page number). */
export const TOC_LEADER_RE = /(?:\.\s*){4,}\s*[\divxlcdm]*\s*$|[\u2026\u22EF\u00B7]{3,}\s*[\divxlcdm]*\s*$/i;
const CAPTION_RE = /^(?:figure|fig\.?|table|chart|diagram|scheme|plate|listing|図|表|圖)\s*[\dIVXivx]+/i;
const CAPTION_MAX_COMPACT = 160;
/** Lines whose compact text is at least this long are matched by plain containment anywhere. */
const LONG_LINE = 20;
/** Short non-exact lines must sit within this many blocks of the cursor. */
const WINDOW_BEHIND = 3;
const WINDOW_AHEAD = 10;
const TOKEN_COVERAGE = 0.75;
const MARGIN_BAND = 0.12;
const MAX_OCCURRENCES = 400;

export type TitleMode = 'body' | 'promote';

function defaultTitleMode(): TitleMode {
  return process.env.ODV_ML_TITLE_MODE === 'body' ? 'body' : 'promote';
}

export function compactText(text: string): string {
  return normalizeA11yText(text).replace(/[^\p{L}\p{N}]+/gu, '');
}

export function expandGroundTruthLabeledTexts(gt: A11yGroundTruth): readonly GtLabeledText[] {
  return buildGtBlocks(gt).map((b) => ({ text: b.text, label: b.label }));
}

interface GtBlock {
  readonly idx: number;
  readonly text: string;
  readonly compact: string;
  readonly label: LineRoleLabel;
  readonly note: boolean;
}

function paragraphLabel(compact: string, text: string): LineRoleLabel {
  return compact.length <= CAPTION_MAX_COMPACT && CAPTION_RE.test(text.trim()) ? 'caption' : 'body';
}

/** GT blocks in document order: body stream (paragraphs, headings, list items, table rows/cells, code), then footnotes. */
function buildGtBlocks(gt: A11yGroundTruth, titleMode: TitleMode = defaultTitleMode()): GtBlock[] {
  const hasTitle = gt.bodyBlocks.some((b) => b.isTitle === true);
  const headingShift = titleMode === 'promote' && hasTitle ? 1 : 0;
  const blocks: GtBlock[] = [];
  const push = (text: string, label: LineRoleLabel, note = false): void => {
    const compact = compactText(text);
    if (compact === '') return;
    blocks.push({ idx: blocks.length, text, compact, label, note });
  };

  let nextTable = 0;
  let hi = 0;

  const pushTable = (): void => {
    const table = gt.tables[nextTable++];
    if (table === undefined) return;
    const rows = new Map<number, string[]>();
    for (const cell of table.cells) {
      if (cell.text === '') continue;
      const row = rows.get(cell.row) ?? [];
      row.push(cell.text);
      rows.set(cell.row, row);
    }
    for (const row of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
      for (const cellText of row[1]) push(cellText, 'table_cell');
      // A PDF line often spans a whole table row: also offer the concatenated row.
      if (row[1].length > 1) push(row[1].join(' '), 'table_cell');
    }
  };

  for (const block of gt.bodyBlocks) {
    switch (block.kind) {
      case 'heading': {
        const h = gt.headings[hi++];
        push(block.text, headingLevelToLineRole((h?.level ?? 1) + headingShift));
        break;
      }
      case 'list':
        push(block.text, 'list_item');
        break;
      case 'table':
        // Nested tables follow their parent in `gt.tables`; they are appended after the body stream.
        pushTable();
        break;
      case 'code':
        push(block.text, 'code');
        break;
      case 'paragraph': {
        const compact = compactText(block.text);
        if (block.isTitle === true && titleMode !== 'body') push(block.text, 'h1');
        else push(block.text, paragraphLabel(compact, block.text));
        break;
      }
      default:
        break;
    }
  }
  while (nextTable < gt.tables.length) pushTable();
  for (const fn of gt.footnotes) push(fn, 'footnote', true);
  return blocks;
}

function lineVariants(lineText: string): string[] {
  const norm = normalizeA11yText(lineText);
  const out: string[] = [];
  const add = (s: string): void => {
    const c = compactText(s);
    if (c !== '' && !out.includes(c)) out.push(c);
  };
  add(norm);
  add(stripListMarker(lineText));
  add(stripSectionNumber(norm));
  add(stripListMarker(stripSectionNumber(norm)));
  const base = out[0] ?? '';
  // TOC / index lines end in a page number the GT paragraph does not carry.
  const noTrailing = base.replace(/\d{1,4}$/, '');
  if (noTrailing !== base && noTrailing.length >= 8 && !out.includes(noTrailing)) out.push(noTrailing);
  return out;
}

function inMarginBand(ctx: LineLabelContext): boolean {
  const { y0, y1, pageHeightPt: h } = ctx;
  if (y0 === undefined || y1 === undefined || h === undefined || !(h > 0)) return false;
  const lo = Math.min(y0, y1);
  const hi = Math.max(y0, y1);
  return lo < MARGIN_BAND * h || h - hi < MARGIN_BAND * h;
}

/** Stateful per-document labeler. Feed lines in document reading order. */
export class DocLineLabeler {
  private readonly blocks: GtBlock[];
  private readonly haystack: string;
  private readonly starts: number[];
  private readonly byCompact = new Map<string, GtBlock[]>();
  private readonly tokenIndex = new Map<string, number[]>();
  private readonly blockTokens: Set<string>[];
  private readonly templates: readonly RegExp[];
  private cursor = 0;
  /** Compact-text offset up to which each block has been consumed by already-labeled lines. */
  private readonly consumed = new Map<number, number>();
  private readonly bodyCount: number;

  constructor(private readonly gt: A11yGroundTruth) {
    this.blocks = buildGtBlocks(gt);
    // The benchmark's template regexes are unanchored (a page-number template matches any text containing a
    // digit or roman letter), so labeling requires the template to cover the whole line.
    this.templates = gt.headerFooterTemplates.map((re) => new RegExp(`^(?:${re.source})$`, re.flags));
    this.bodyCount = this.blocks.filter((b) => !b.note).length;
    const parts: string[] = [];
    this.starts = [];
    let offset = 0;
    for (const b of this.blocks) {
      this.starts.push(offset);
      parts.push(b.compact);
      offset += b.compact.length + 1;
      const list = this.byCompact.get(b.compact) ?? [];
      list.push(b);
      this.byCompact.set(b.compact, list);
    }
    this.haystack = parts.join('|');
    this.blockTokens = this.blocks.map((b) => new Set(tokenizeA11yText(b.text)));
    this.blockTokens.forEach((toks, idx) => {
      for (const t of toks) {
        const list = this.tokenIndex.get(t) ?? [];
        list.push(idx);
        this.tokenIndex.set(t, list);
      }
    });
  }

  private blockAtOffset(offset: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  private occurrences(needle: string): number[] {
    const found = new Set<number>();
    let from = 0;
    let n = 0;
    while (n < MAX_OCCURRENCES) {
      const at = this.haystack.indexOf(needle, from);
      if (at < 0) break;
      found.add(this.blockAtOffset(at));
      from = at + 1;
      n += 1;
    }
    return [...found];
  }

  private distance(idx: number): number {
    const d = idx - this.cursor;
    return d >= 0 ? d : -d * 2 + 1;
  }

  /** True while labeling a TOC entry: heading blocks are not candidates (the entry is a body paragraph). */
  private excludeHeadings = false;

  private nearest(idxs: readonly number[]): GtBlock | undefined {
    let best: GtBlock | undefined;
    let bestD = Infinity;
    for (const idx of idxs) {
      const b = this.blocks[idx]!;
      if (this.excludeHeadings && /^h[1-6]$/.test(b.label)) continue;
      const d = b.note ? 1_000_000 + idx : this.distance(idx);
      if (d < bestD) {
        bestD = d;
        best = b;
      }
    }
    return best;
  }

  private hit(block: GtBlock, reason: 'exact' | 'contained' | 'tokens', variant?: string): LineLabelResult {
    if (!block.note) this.cursor = block.idx;
    if (reason === 'exact') this.consumed.set(block.idx, block.compact.length);
    else if (variant !== undefined) {
      const at = block.compact.indexOf(variant, this.consumed.get(block.idx) ?? 0);
      const from = at >= 0 ? at : block.compact.indexOf(variant);
      if (from >= 0) this.consumed.set(block.idx, from + variant.length);
    }
    return { label: block.label, matched: true, reason };
  }

  /**
   * A short line that continues the paragraph just labeled (it starts where the previous line stopped) belongs to
   * that paragraph even if its text also equals some other block, e.g. a one-word last line `Results.` vs the
   * heading `Results`.
   */
  private matchContinuation(v: string): LineLabelResult | undefined {
    if (v.length >= LONG_LINE || v.length < 2) return undefined;
    const cur = this.blocks[this.cursor];
    if (cur === undefined || cur.note) return undefined;
    const c = this.consumed.get(cur.idx) ?? 0;
    if (c <= 0 || c >= cur.compact.length) return undefined;
    const at = cur.compact.indexOf(v, c);
    if (at < 0 || at > c + 6) return undefined;
    return this.hit(cur, 'contained', v);
  }

  private matchExact(v: string): LineLabelResult | undefined {
    const exact = this.byCompact.get(v);
    if (exact !== undefined && exact.length > 0) {
      const b = this.nearest(exact.map((x) => x.idx));
      if (b !== undefined) return this.hit(b, 'exact');
    }
    return undefined;
  }

  private matchContained(v: string): LineLabelResult | undefined {
    if (v.length < 3) return undefined;
    const occ = this.occurrences(v);
    if (occ.length === 0) return undefined;
    if (v.length >= LONG_LINE) {
      const b = this.nearest(occ);
      return b !== undefined ? this.hit(b, 'contained', v) : undefined;
    }
    // Short line: stay near the cursor, or accept a (near-)unique occurrence.
    const near = occ.filter((idx) => {
      const b = this.blocks[idx]!;
      return !b.note && idx >= this.cursor - WINDOW_BEHIND && idx <= this.cursor + WINDOW_AHEAD;
    });
    if (near.length > 0) {
      const b = this.nearest(near);
      return b !== undefined ? this.hit(b, 'contained', v) : undefined;
    }
    if (v.length >= 8 && occ.length <= 2) {
      const b = this.nearest(occ);
      return b !== undefined ? this.hit(b, 'contained', v) : undefined;
    }
    return undefined;
  }

  private matchTokens(lineText: string): LineLabelResult | undefined {
    const toks = [...new Set(tokenizeA11yText(stripListMarker(lineText)))];
    if (toks.length < 2) return undefined;
    const hits = new Map<number, number>();
    for (const t of toks) {
      const list = this.tokenIndex.get(t);
      if (list === undefined || list.length > 600) continue;
      for (const idx of list) hits.set(idx, (hits.get(idx) ?? 0) + 1);
    }
    let bestCount = 0;
    for (const c of hits.values()) if (c > bestCount) bestCount = c;
    if (bestCount < 2 || bestCount / toks.length < TOKEN_COVERAGE) return undefined;
    const top = [...hits.entries()].filter(([, c]) => c === bestCount).map(([idx]) => idx);
    const b = this.nearest(top);
    return b !== undefined ? this.hit(b, 'tokens') : undefined;
  }

  label(lineText: string, ctx: LineLabelContext = {}): LineLabelResult {
    const n = normalizeA11yText(lineText);
    if (n === '' || compactText(n) === '') return { label: 'artifact', matched: true, reason: 'empty' };

    // Template regexes are unanchored and header text often equals a chapter title, so a template hit only
    // counts for lines in the margin bands that either are bare page numbers or recur on several pages.
    if (
      inMarginBand(ctx) &&
      (isStandalonePageNumber(lineText) ||
        (matchesHeaderFooterTemplate(lineText, this.templates) && (ctx.repeatedOnPages ?? 0) >= 2))
    ) {
      return { label: 'artifact', matched: true, reason: 'artifact-template' };
    }

    // Exact block equality on any variant beats containment on the first variant: a heading line
    // `1 Introduction` is contained in the TOC entry `1 Introduction 1` but equals the heading itself.
    const toc = TOC_LEADER_RE.test(lineText.trim());
    this.excludeHeadings = toc;
    try {
      const variants = lineVariants(lineText);
      for (const v of variants) {
        const r = this.matchContinuation(v);
        if (r !== undefined) return r;
      }
      for (const v of variants) {
        const r = this.matchExact(v);
        if (r !== undefined) return r;
      }
      for (const v of variants) {
        const r = this.matchContained(v);
        if (r !== undefined) return r;
      }
      const t = this.matchTokens(lineText);
      if (t !== undefined) return t;
    } finally {
      this.excludeHeadings = false;
    }
    if (toc) return { label: 'body', matched: true, reason: 'toc' };

    // Nothing in the GT contains this line. Short text that recurs on several pages (running header/footer
    // fields such as `- 3/46 -`) or a bare number (line-number gutter, page numbers outside the margin
    // bands) is page furniture, not content.
    const compact = compactText(n);
    if (compact.length < 60 && (ctx.repeatedOnPages ?? 0) >= 3) {
      return { label: 'artifact', matched: true, reason: 'artifact-repeated' };
    }
    if (/^\d{1,4}$/.test(compact)) return { label: 'artifact', matched: true, reason: 'artifact-repeated' };
    return { label: 'other', matched: false, reason: 'unmatched' };
  }

  get blockCount(): number {
    return this.bodyCount;
  }
}

/** Best-effort one-off label for a single line (stateless convenience wrapper; keeps no cursor between calls). */
export function labelLineFromGroundTruth(lineText: string, gt: A11yGroundTruth, ctx: LineLabelContext = {}): LineRoleLabel {
  return new DocLineLabeler(gt).label(lineText, ctx).label;
}
