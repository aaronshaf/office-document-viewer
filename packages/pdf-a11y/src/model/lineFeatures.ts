/**
 * Per-line numeric features for the LightGBM line-role classifier.
 * Used at training dump time and at GBDT inference — keep in sync with the ML trainer.
 */
import { headingNumberDepth, isPageNumberText } from '../headingsAndLists.js';
import { isLineAllBold, roundSize, type VisualLine } from '../layout.js';
import { sanitizeA11yText } from '../scripts.js';
import type { PdfA11yPageInput } from '../types.js';
import { LINE_ROLE_LABELS, type LineRoleLabel } from './lineRoleLabels.js';
import type { DocumentLineRoleAnalysis, LineRoleAssignment } from './lineRoleInference.js';

export type LineFeatureVector = Record<string, number | null>;

const SECTION_START_RE =
  /^(?:chapter|section|part|appendix|abstract|introduction|conclusion|references|bibliography|acknowledgements|acknowledgments)\b/i;

const BULLET_START_RE = /^(?:[•●▪◦‣▸►○■□–—\-*+]\s+|[・①-⑳]\s*)/;
const ORDERED_START_RE =
  /^(?:(?:\d{1,3}[.)]|\([a-z0-9]{1,4}\)|[a-z][.)]|[ivxlcdm]{2,}[.)]|[ivxlcdm][.)]\s+|\([ivxlcdm]{1,6}\))\s+|（[一二三四五六七八九十\d]+）\s*)/;

/**
 * Document-level / tier-relative features (iteration 2). Computed once per document by
 * {@link computeDocLineStats}; the same code runs at dump time and at inference.
 *
 * `outline_*` come from the PDF's own bookmarks. The benchmark strips them from round-trip PDFs (LibreOffice
 * generates bookmarks from the very heading styles the ground truth is built from), so they are constant in
 * training data and the trainer excludes them (`--exclude-features`, default `^outline_`).
 */
export const DOC_FEATURE_NAMES: readonly string[] = [
  'doc_bodySizePt',
  'doc_pageCount',
  'doc_minSizeRatio',
  'doc_secondSizeRatio',
  'doc_sizeTierCount',
  'doc_headingTierCount',
  'doc_columnCount',
  'doc_numberedShare',
  'doc_page1AboveBodyFrac',
  'doc_isFirstPage',
  'sizeTierRank',
  'sizeTierRankFromBottom',
  'headingTierRank',
  'headingTierRankFromBottom',
  'headingTierRankFrac',
  'sizeRatioToLargestHeadingTier',
  'outline_docHasOutline',
  'outline_matchesEntry',
  'outline_entryLevel',
];

export function staticLineFeatureNames(): readonly string[] {
  const base = [
    'fontSizeRatioToBody',
    'fontSizePt',
    'fontTierRank',
    'isBold',
    'isItalic',
    'isAllCaps',
    'capitalizedRatio',
    'wordCount',
    'charCount',
    'endsWithPunct',
    'endsWithColon',
    'startsWithNumbering',
    'numberingDepth',
    'startsWithBullet',
    'startsWithChapterKeyword',
    'isSectionKeyword',
    'indentRatio',
    'widthRatioToColumn',
    'spaceAboveRatio',
    'spaceBelowRatio',
    'centered',
    'yRatio',
    'repeatedAcrossPagesCount',
    'sameTextOnOtherPages',
    'isSuperscriptStart',
    'inTableRegion',
    'heuristicConfidence',
    'prev_fontSizeRatioToBody',
    'prev_isBold',
    'prev_spaceAboveRatio',
    'next_fontSizeRatioToBody',
    'next_isBold',
    'next_spaceAboveRatio',
    // label-set v2: monospace cues (code class)
    'monoFraction',
    'isMonoLine',
    'prev_isMono',
    'next_isMono',
    ...DOC_FEATURE_NAMES,
  ];
  const heur = LINE_ROLE_LABELS.map((l) => `heur_${l}`);
  return [...base, ...heur];
}

function wordCount(text: string): number {
  const parts = sanitizeA11yText(text).split(/\s+/).filter((p) => p.length > 0);
  return parts.length;
}

function capitalizedRatio(text: string): number {
  const letters = [...text].filter((c) => /\p{L}/u.test(c));
  if (letters.length === 0) return 0;
  let upper = 0;
  for (const c of letters) if (c === c.toUpperCase() && c !== c.toLowerCase()) upper += 1;
  return upper / letters.length;
}

function isAllCapsLine(text: string): boolean {
  const letters = [...text].filter((c) => /\p{L}/u.test(c));
  if (letters.length < 3) return false;
  return letters.every((c) => c === c.toUpperCase() && c !== c.toLowerCase());
}

function lineIsItalic(line: VisualLine): boolean {
  let chars = 0;
  let italic = 0;
  for (const s of line.spans) {
    const n = s.text.replace(/\s+/g, '').length;
    chars += n;
    if (s.italic === true) italic += n;
  }
  return chars > 0 && italic / chars >= 0.5;
}

function tierRank(size: number, bold: boolean, tiers: DocumentLineRoleAnalysis['headingTiers']): number {
  const key = `${roundSize(size)}|${bold ? 1 : 0}`;
  const idx = tiers.findIndex((t) => `${roundSize(t.size)}|${t.bold ? 1 : 0}` === key);
  if (idx >= 0) return idx + 1;
  return tiers.length + 1;
}

function spaceAbove(line: VisualLine, prev: VisualLine | undefined): number | null {
  if (prev === undefined) return null;
  const dy = line.y - prev.y;
  if (!(dy > 0)) return null;
  return dy;
}

function spaceBelow(line: VisualLine, next: VisualLine | undefined): number | null {
  if (next === undefined) return null;
  const dy = next.y - line.y;
  if (!(dy > 0)) return null;
  return dy;
}

function isSuperscriptStart(line: VisualLine): boolean {
  const first = line.spans[0];
  if (first === undefined) return false;
  const rest = line.spans.slice(1);
  if (rest.length === 0) return false;
  const baseSize = line.size;
  return first.fontSizePt < baseSize * 0.82 && rest.some((s) => s.fontSizePt >= baseSize * 0.9);
}


const HEADING_CANDIDATE_MAX_WORDS = 16;
const SIZE_TIER_MIN_CHAR_SHARE = 0.01;

interface HeadingTierKey {
  readonly size: number;
  readonly bold: boolean;
}

export interface DocLineStats {
  /** Ascending distinct rounded font sizes carrying >= 1% of the document's characters. */
  readonly sizeTiers: readonly number[];
  /** Heading-candidate tiers (short, non-sentence lines that are larger than body or all-bold), largest first. */
  readonly headingTiers: readonly HeadingTierKey[];
  readonly pageCount: number;
  readonly columnCount: number;
  readonly numberedShare: number;
  readonly page1AboveBodyFrac: number | null;
  readonly bodySize: number;
  readonly outlineByKey: ReadonlyMap<string, { readonly level: number; readonly pageNumber?: number }>;
  readonly hasOutline: boolean;
}

const docStatsCache = new WeakMap<DocumentLineRoleAnalysis, DocLineStats>();

function compactKey(text: string): string {
  return sanitizeA11yText(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function nearestTierIndex(tiers: readonly number[], size: number): number {
  let best = -1;
  let bestD = Infinity;
  tiers.forEach((t, i) => {
    const d = Math.abs(t - size);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

function headingKey(size: number, bold: boolean): string {
  return `${roundSize(size)}|${bold ? 1 : 0}`;
}

function isHeadingCandidateLine(line: VisualLine, body: number, inTable: boolean): boolean {
  if (inTable || line.isMono || line.rotated) return false;
  const text = line.text.trim();
  if (text.length < 2) return false;
  if (wordCount(text) > HEADING_CANDIDATE_MAX_WORDS) return false;
  if (/[.!?。,;]$/.test(text)) return false;
  const bold = isLineAllBold(line);
  return line.size >= body * 1.08 || bold;
}

export function computeDocLineStats(analysis: DocumentLineRoleAnalysis): DocLineStats {
  const cached = docStatsCache.get(analysis);
  if (cached !== undefined) return cached;
  const body = analysis.bodySizePt > 0 ? analysis.bodySizePt : 11;

  const charsBySize = new Map<number, number>();
  let totalChars = 0;
  let lineTotal = 0;
  let numbered = 0;
  const headingSet = new Map<string, HeadingTierKey>();
  let twoColPages = 0;
  let pagesWithText = 0;

  analysis.pageLines.forEach((lines, p) => {
    const page = analysis.pages[p];
    const pageW = page !== undefined && page.widthPt > 0 ? page.widthPt : 612;
    let left = 0;
    let right = 0;
    for (const line of lines) {
      const trimmed = line.text.trim();
      if (trimmed === '') continue;
      const n = trimmed.length;
      const rs = roundSize(line.size);
      charsBySize.set(rs, (charsBySize.get(rs) ?? 0) + n);
      totalChars += n;
      lineTotal += 1;
      if (ORDERED_START_RE.test(trimmed) || headingNumberDepth(trimmed) !== undefined) numbered += 1;
      const inTable = line.spans.some((s) => analysis.tableSpanIds.has(s.id));
      if (isHeadingCandidateLine(line, body, inTable)) {
        const bold = isLineAllBold(line);
        headingSet.set(headingKey(line.size, bold), { size: roundSize(line.size), bold });
      }
      const w = line.x1 - line.x0;
      if (wordCount(trimmed) >= 4 && w < pageW * 0.55) {
        if (line.x0 < pageW * 0.4) left += 1;
        else if (line.x0 >= pageW * 0.45) right += 1;
      }
    }
    if (left + right >= 6) {
      pagesWithText += 1;
      if (Math.min(left, right) / (left + right) >= 0.25) twoColPages += 1;
    }
  });

  const sizeTiers = [...charsBySize.entries()]
    .filter(([, c]) => totalChars > 0 && c / totalChars >= SIZE_TIER_MIN_CHAR_SHARE)
    .map(([s]) => s)
    .sort((a, b) => a - b);

  const headingTiers = [...headingSet.values()].sort((a, b) => b.size - a.size || Number(b.bold) - Number(a.bold));

  const first = analysis.pageLines[0] ?? [];
  let firstAbove = 0;
  let firstCount = 0;
  for (const l of first) {
    if (l.text.trim() === '') continue;
    firstCount += 1;
    if (l.size > body * 1.15) firstAbove += 1;
  }

  const outlineByKey = new Map<string, { level: number; pageNumber?: number }>();
  for (const e of analysis.outline ?? []) {
    const k = compactKey(e.title);
    if (k === '' || outlineByKey.has(k)) continue;
    outlineByKey.set(k, { level: e.level, ...(e.pageNumber !== undefined ? { pageNumber: e.pageNumber } : {}) });
  }

  const stats: DocLineStats = {
    sizeTiers,
    headingTiers,
    pageCount: analysis.pageLines.length,
    columnCount: pagesWithText > 0 && twoColPages / pagesWithText >= 0.4 ? 2 : 1,
    numberedShare: lineTotal > 0 ? numbered / lineTotal : 0,
    page1AboveBodyFrac: firstCount > 0 ? firstAbove / firstCount : null,
    bodySize: body,
    outlineByKey,
    hasOutline: outlineByKey.size > 0,
  };
  docStatsCache.set(analysis, stats);
  return stats;
}

function monoShare(line: VisualLine): number {
  let chars = 0;
  let mono = 0;
  for (const s of line.spans) {
    const n = s.text.replace(/\s+/g, '').length;
    chars += n;
    if (s.isMono === true) mono += n;
  }
  return chars > 0 ? mono / chars : 0;
}

export interface ComputeLineFeaturesInput {
  readonly analysis: DocumentLineRoleAnalysis;
  readonly pageIndex: number;
  readonly lineIndex: number;
  readonly role: LineRoleAssignment;
  readonly textKeyCounts: ReadonlyMap<string, number>;
}

export function computeLineFeatures(input: ComputeLineFeaturesInput): LineFeatureVector {
  const { analysis, pageIndex, lineIndex, role, textKeyCounts } = input;
  const lines = analysis.pageLines[pageIndex] ?? [];
  const line = lines[lineIndex] as VisualLine | undefined;
  const page = analysis.pages[pageIndex] as PdfA11yPageInput | undefined;
  if (line === undefined || page === undefined) {
    return Object.fromEntries(staticLineFeatureNames().map((n) => [n, null]));
  }

  const prev = lineIndex > 0 ? lines[lineIndex - 1] : undefined;
  const next = lineIndex + 1 < lines.length ? lines[lineIndex + 1] : undefined;
  const body = analysis.bodySizePt > 0 ? analysis.bodySizePt : 11;
  const trimmed = line.text.trim();
  const textKey = sanitizeA11yText(trimmed);

  const fontSizePt = line.size;
  const fontSizeRatioToBody = fontSizePt / body;
  const bold = isLineAllBold(line) ? 1 : 0;
  const pageW = page.widthPt > 0 ? page.widthPt : Math.max(1, line.x1 - line.x0);
  const lineW = Math.max(0.1, line.x1 - line.x0);
  const indentRatio = line.x0 / pageW;
  const widthRatioToColumn = lineW / pageW;
  const pageH = page.heightPt > 0 ? page.heightPt : 792;
  const yRatio = line.y / pageH;

  const spaceAbovePx = spaceAbove(line, prev);
  const spaceBelowPx = spaceBelow(line, next);
  const spaceAboveRatio = spaceAbovePx === null ? null : spaceAbovePx / body;
  const spaceBelowRatio = spaceBelowPx === null ? null : spaceBelowPx / body;

  const centerX = (line.x0 + line.x1) * 0.5;
  const centered = Math.abs(centerX - pageW * 0.5) <= pageW * 0.08 ? 1 : 0;

  const numberingDepth = headingNumberDepth(trimmed) ?? null;
  const startsWithNumbering = ORDERED_START_RE.test(trimmed) || numberingDepth !== null ? 1 : 0;
  const startsWithBullet = BULLET_START_RE.test(trimmed) ? 1 : 0;
  const startsWithChapterKeyword = /^(?:chapter|section|part)\s+/i.test(trimmed) ? 1 : 0;
  const isSectionKeyword = SECTION_START_RE.test(trimmed) ? 1 : 0;

  const inTable = line.spans.some((s) => analysis.tableSpanIds.has(s.id)) ? 1 : 0;

  const repeatCount = textKeyCounts.get(textKey) ?? 1;
  const sameTextOnOtherPages = repeatCount > 1 ? 1 : 0;

  const stats = computeDocLineStats(analysis);
  const sizeIdx = nearestTierIndex(stats.sizeTiers, roundSize(line.size));
  const hKey = headingKey(line.size, bold === 1);
  const hIdx = stats.headingTiers.findIndex((t) => headingKey(t.size, t.bold) === hKey);
  const largestHeading = stats.headingTiers[0];
  const outlineHit = stats.outlineByKey.get(compactKey(trimmed));

  const feats: LineFeatureVector = {
    fontSizeRatioToBody,
    fontSizePt,
    fontTierRank: tierRank(line.size, bold === 1, analysis.headingTiers),
    isBold: bold,
    isItalic: lineIsItalic(line) ? 1 : 0,
    isAllCaps: isAllCapsLine(trimmed) ? 1 : 0,
    capitalizedRatio: capitalizedRatio(trimmed),
    wordCount: wordCount(trimmed),
    charCount: trimmed.length,
    endsWithPunct: /[.!?。]$/.test(trimmed) ? 1 : 0,
    endsWithColon: /:$/.test(trimmed) ? 1 : 0,
    startsWithNumbering,
    numberingDepth,
    startsWithBullet,
    startsWithChapterKeyword,
    isSectionKeyword,
    indentRatio,
    widthRatioToColumn,
    spaceAboveRatio,
    spaceBelowRatio,
    centered,
    yRatio,
    repeatedAcrossPagesCount: repeatCount,
    sameTextOnOtherPages,
    isSuperscriptStart: isSuperscriptStart(line) ? 1 : 0,
    inTableRegion: inTable,
    heuristicConfidence: role.confidence,
    prev_fontSizeRatioToBody: prev === undefined ? null : prev.size / body,
    prev_isBold: prev === undefined ? null : isLineAllBold(prev) ? 1 : 0,
    prev_spaceAboveRatio:
      prev === undefined || spaceAbovePx === null ? null : spaceAbovePx / body,
    next_fontSizeRatioToBody: next === undefined ? null : next.size / body,
    next_isBold: next === undefined ? null : isLineAllBold(next) ? 1 : 0,
    next_spaceAboveRatio:
      next === undefined ? null : spaceBelowPx === null ? null : spaceBelowPx / body,
    monoFraction: monoShare(line),
    isMonoLine: line.isMono ? 1 : 0,
    prev_isMono: prev === undefined ? null : prev.isMono ? 1 : 0,
    next_isMono: next === undefined ? null : next.isMono ? 1 : 0,
    doc_bodySizePt: body,
    doc_pageCount: stats.pageCount,
    doc_minSizeRatio: stats.sizeTiers.length > 0 ? stats.sizeTiers[0]! / body : null,
    doc_secondSizeRatio: stats.sizeTiers.length > 1 ? stats.sizeTiers[1]! / body : null,
    doc_sizeTierCount: stats.sizeTiers.length,
    doc_headingTierCount: stats.headingTiers.length,
    doc_columnCount: stats.columnCount,
    doc_numberedShare: stats.numberedShare,
    doc_page1AboveBodyFrac: stats.page1AboveBodyFrac,
    doc_isFirstPage: pageIndex === 0 ? 1 : 0,
    sizeTierRank: sizeIdx < 0 ? null : stats.sizeTiers.length - sizeIdx,
    sizeTierRankFromBottom: sizeIdx < 0 ? null : sizeIdx + 1,
    headingTierRank: hIdx < 0 ? null : hIdx + 1,
    headingTierRankFromBottom: hIdx < 0 ? null : stats.headingTiers.length - hIdx,
    headingTierRankFrac: hIdx < 0 ? null : (hIdx + 1) / stats.headingTiers.length,
    sizeRatioToLargestHeadingTier: largestHeading === undefined ? null : line.size / largestHeading.size,
    outline_docHasOutline: stats.hasOutline ? 1 : 0,
    outline_matchesEntry: outlineHit !== undefined ? 1 : 0,
    outline_entryLevel: outlineHit?.level ?? null,
  };

  for (const label of LINE_ROLE_LABELS) {
    feats[`heur_${label}`] = role.label === label ? 1 : 0;
  }

  // Page numbers often mis-tagged; expose as a weak artifact cue.
  if (isPageNumberText(trimmed, yRatio < 0.12 || yRatio > 0.88)) {
    feats.isSectionKeyword = 0;
  }

  return feats;
}

export function buildTextKeyPageCounts(
  analysis: DocumentLineRoleAnalysis,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (let p = 0; p < analysis.pageLines.length; p++) {
  const lines = analysis.pageLines[p] ?? [];
  const seenOnPage = new Set<string>();
  for (const line of lines) {
      const key = sanitizeA11yText(line.text.trim());
      if (key === '') continue;
      if (seenOnPage.has(key)) continue;
      seenOnPage.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

export function oneHotHeuristicFeatures(role: LineRoleLabel): Record<string, number> {
  const out: Record<string, number> = {};
  for (const label of LINE_ROLE_LABELS) {
    out[`heur_${label}`] = role === label ? 1 : 0;
  }
  return out;
}