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