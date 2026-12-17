/**
 * Conservative artifact / footnote partitioning.
 *
 * Hard rule: NEVER delete body lines or footnotes. Every line leaves this module
 * either as a content line, a structured footnote, or an artifact that keeps its
 * full provenance. Order of precedence:
 *
 *   1. author `/Artifact` (ISO 32000-1 §14.8.2.2)           → `author-artifact`
 *   2. footnote zones (rule or font step-down + note-ref)   → `footnote` blocks, VETO artifact filtering
 *   3. cross-page repeating text in the outer 10 % / 11 %   → running header / footer / page number
 *   4. lone page numbers in the outer 8 % margin            → `page-number` (only with strong evidence)
 */

import { isLineAllBold, lineBBox, unionBBox, type VisualLine } from './layout.js';
import { isCjkChar, joinWrappedLines } from './scripts.js';
import type {
  PdfA11yArtifact,
  PdfA11yBBox,
  PdfA11yBlockNode,
  PdfA11yPageInput,
  PdfA11yProvenance,
  PdfA11ySpanInput,
} from './types.js';

export type FootnoteBlock = Extract<PdfA11yBlockNode, { readonly kind: 'footnote' }>;

export interface NoteRefInfo {
  readonly marker: string;
  readonly targetFootnoteId: string;
}

export interface PagePartition {
  readonly pageNumber: number;
  /** Remaining lines, original reading order preserved. */
  readonly contentLines: readonly VisualLine[];
  /** Everything filtered out, with provenance. Nothing is silently dropped. */
  readonly artifacts: readonly PdfA11yArtifact[];
  readonly footnotes: readonly FootnoteBlock[];
  /** `span.id` → footnote link, for spans that are in-text footnote reference marks. */
  readonly noteRefs: ReadonlyMap<string, NoteRefInfo>;
}

export interface PartitionOptions {
  /** Cross-page running header/footer + page-number detection (default `true`). Author artifacts are always honoured. */
  readonly filterRunningArtifacts?: boolean;
}

const MARKER_ONLY_RE = /^(?:\d{1,3}|[†‡§¶*]+)$/;
const ROMAN_MARKER_RE = /^(?:i{1,3}|iv|vi{0,3}|ix|x{1,2}(?:i{1,3}|iv|vi{0,3}|ix)?)$/;
const PAGE_NUMBER_RES: readonly RegExp[] = [/^\d{1,4}$/, /^page\s+\d+(?:\s+of\s+\d+)?$/i, /^[ivxlcdm]{1,6}$/i];

function isMarkerText(text: string, allowLowerRoman: boolean): boolean {
  if (MARKER_ONLY_RE.test(text)) return true;
  return allowLowerRoman && ROMAN_MARKER_RE.test(text);
}

function markerSequenceValue(marker: string): number | undefined {
  if (/^\d{1,3}$/.test(marker)) return Number(marker);
  if (ROMAN_MARKER_RE.test(marker)) {
    const map: Record<string, number> = { i: 1, v: 5, x: 10 };
    let total = 0;
    for (let i = 0; i < marker.length; i++) {
      const curr = map[marker[i] as string] ?? 0;
      const next = map[marker[i + 1] as string] ?? 0;
      total += curr < next ? -curr : curr;
    }
    return total > 0 ? total : undefined;
  }
  return undefined;
}

function isNextMarker(prevMarker: string | undefined, nextMarker: string): boolean {
  if (prevMarker === undefined || prevMarker === '') return false;
  const p = markerSequenceValue(prevMarker);
  const n = markerSequenceValue(nextMarker);
  return p !== undefined && n !== undefined && n === p + 1;
}

function isPageNumberText(text: string): boolean {
  const t = text.trim();
  return PAGE_NUMBER_RES.some((re) => re.test(t));
}

function spanIdsOf(lines: readonly VisualLine[]): string[] {
  return lines.flatMap((l) => l.spans.map((s) => s.id));
}

function provenanceFor(
  lines: readonly VisualLine[],
  pageNumber: number,
  source: PdfA11yProvenance['source'],
  confidence: number,
  rule: string,
): PdfA11yProvenance {
  return {
    source,
    confidence,
    rule,
    pageNumber,
    bbox: unionBBox(lines.map(lineBBox)),
    spanIds: spanIdsOf(lines),
  };
}

function lineCenterX(l: VisualLine): number {
  return (l.x0 + l.x1) / 2;
}

function encodeMarker(marker: string): string {
  let out = '';
  for (const ch of marker) {
    out += /[A-Za-z0-9]/.test(ch) ? ch : `u${(ch.codePointAt(0) ?? 0).toString(16)}`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// In-text note references (superscripts)
// ---------------------------------------------------------------------------

export interface NoteRefCandidate {
  readonly span: PdfA11ySpanInput;
  readonly marker: string;
}

/**
 * Superscript footnote reference marks on a line: font ≤ 0.78 × body, baseline
 * raised by more than 0.14 × body above the line baseline, text `^\d{1,3}$`,
 * `^[†‡§¶*]+$`, or lowercase Roman numeral `i..xxix`.
 */
export function findNoteRefCandidates(line: VisualLine, bodySize: number): NoteRefCandidate[] {
  const out: NoteRefCandidate[] = [];
  if (line.rotated) return out;
  for (const s of line.spans) {
    const t = (s.actualText ?? s.text).trim();
    if (t === '' || !isMarkerText(t, true)) continue;
    if (s.fontSizePt > 0.78 * bodySize) continue;
    if (!(s.yPt < line.y - 0.14 * bodySize)) continue;
    // A line made only of the mark is not a reference inside text.
    if (line.text.trim() === t) continue;
    out.push({ span: s, marker: t });
  }
  return out;
}

interface LeadingMarker {
  readonly marker: string;
  readonly rest: string;
  /** True for superscript/small, symbol, keyword, or CJK-prefixed markers; false for plain baseline numbers. */
  readonly strong: boolean;
  /** True when the leading span is a genuinely raised smaller superscript. */
  readonly raisedSuper: boolean;
}

function spanIsRaisedSuperscript(first: PdfA11ySpanInput, line: VisualLine, bodySize: number): boolean {
  const refSize = Math.max(line.size, bodySize * 0.85, 0.01);
  return first.fontSizePt <= 0.78 * refSize && first.yPt < line.y - 0.14 * refSize;
}

function parseLeadingMarker(line: VisualLine, bodySize: number): LeadingMarker | undefined {
  const text = line.text;
  const first = line.spans[0];
  if (first !== undefined) {
    const t = (first.actualText ?? first.text).trim();
    const raised = spanIsRaisedSuperscript(first, line, bodySize);
    const small = first.fontSizePt <= 0.9 * Math.max(line.size, 0.01) || first.fontSizePt <= 0.78 * bodySize;
    if (small && isMarkerText(t, raised) && text.startsWith(t) && text.length > t.length) {
      return {
        marker: t,
        rest: text.slice(t.length).replace(/^[\s.)\]]+/, ''),
        strong: true,
        raisedSuper: raised,
      };
    }
  }
  const footnoteKw = /^(\d{0,3})\s*footnote\s*(\d{1,3})\s*[:.)]?\s*(.*)$/is.exec(text.trim());
  if (footnoteKw?.[2] !== undefined) {
    return { marker: footnoteKw[2], rest: (footnoteKw[3] ?? '').trim(), strong: true, raisedSuper: false };
  }
  const cjkNoteKw = /^注\s*(\d{1,3})[:.)\s]*(.+)$/s.exec(text.trim());
  if (cjkNoteKw?.[1] !== undefined && cjkNoteKw[2] !== undefined) {
    return { marker: cjkNoteKw[1], rest: cjkNoteKw[2].trim(), strong: true, raisedSuper: false };
  }
  const starDigit = /^\*(\d{1,3})(?:\s+|(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]))(.+)$/us.exec(text);
  if (starDigit?.[1] !== undefined && starDigit[2] !== undefined) {
    return { marker: starDigit[1], rest: starDigit[2], strong: true, raisedSuper: false };
  }
  const cjkParenDigit = /^(\d{1,3})[.)\]]\s*(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])(.+)$/us.exec(
    text,
  );
  if (cjkParenDigit?.[1] !== undefined && cjkParenDigit[2] !== undefined) {
    return { marker: cjkParenDigit[1], rest: cjkParenDigit[2], strong: true, raisedSuper: false };
  }
  const colonNote = /^(\d{1,3})\s*:\s*(.{8,})/s.exec(text);
  if (colonNote?.[1] !== undefined && colonNote[2] !== undefined) {
    return { marker: colonNote[1], rest: colonNote[2], strong: true, raisedSuper: false };
  }
  const sym = /^([†‡§¶*]+)(?:\s+|(?=\S))(.*)$/s.exec(text);
  if (sym && sym[1] !== undefined && (sym[2] ?? '').length > 0) {
    return { marker: sym[1], rest: sym[2] ?? '', strong: true, raisedSuper: false };
  }
  const m = /^(\d{1,3})(?:[.)\]]?\s+)(.*)$/s.exec(text);
  if (m && m[1] !== undefined && (m[2] ?? '').length > 0) {
    return { marker: m[1], rest: m[2] ?? '', strong: false, raisedSuper: false };
  }
  // "1(Goldberg 2009, 2)": a bare-number span butted against note text set in a
  // smaller face, so no whitespace separates marker and text. The face change
  // between the first two spans is the evidence; plain "34cm" runs share a face.
  const second = line.spans[1];
  if (first !== undefined && second !== undefined) {
    const t = (first.actualText ?? first.text).trim();
    const secondText = (second.actualText ?? second.text).trim();
    if (
      /^\d{1,3}$/.test(t) &&
      text.startsWith(t) &&
      secondText.length >= 6 &&
      !/^[\d.,]/.test(secondText) &&
      second.fontSizePt < first.fontSizePt - 0.4 &&
      second.fontSizePt <= 0.95 * bodySize
    ) {
      return { marker: t, rest: text.slice(t.length).trim(), strong: false, raisedSuper: false };
    }
  }
  return undefined;
}

function isAllCapsHeadingLine(line: VisualLine): boolean {
  const t = line.text.trim();
  const upper = (t.match(/\p{Lu}/gu) ?? []).length;
  const lower = (t.match(/\p{Ll}/gu) ?? []).length;
  return upper >= 4 && lower === 0;
}

function looksLikeSectionHeading(line: VisualLine, bodySize: number, hasRaisedSuper: boolean): boolean {
  if (isAuthorHeading(line)) return true;
  if (hasRaisedSuper) return false;
  const t = line.text.trim();
  if (/^(?:\d{0,3}\s*)?footnote\b/i.test(t)) return false;
  if (isAllCapsHeadingLine(line)) return true;
  if (/^[IVXLCDM]+\.\s+\S/.test(t)) return true;
  if (line.size >= bodySize * 1.08) return true;
  if (isLineAllBold(line) && t.length <= 80 && !/^\d{1,3}[.)\]]?\s/.test(t)) return true;
  return false;
}

function isProseLikeRest(rest: string): boolean {
  const t = rest.trim();
  if (t.length < 10) return false;
  if (/^[=+\-×÷<>≤≥]/.test(t)) return false;
  if (/\S+\s+\S+/.test(t)) return true;
  // CJK prose has no ASCII spaces; count CJK characters.
  let cjk = 0;
  for (const ch of t) if (isCjkChar(ch)) cjk += 1;
  return cjk >= 6;
}

/** Step-down footnote candidates must read like notes, not short list labels or body fragments. */
function stepDownFootnoteRestOk(rest: string, viaRule: boolean, marker?: string): boolean {
  const t = rest.trim();
  if (/^footnote\b/i.test(t) || /^note\b/i.test(t)) return true;
  if (viaRule) return t.length >= 12;
  if (marker !== undefined && marker !== '' && t.length >= 12) return true;
  return t.length >= 28;
}

// ---------------------------------------------------------------------------
// Footnote zones
// ---------------------------------------------------------------------------

interface RuleZone {
  readonly top: number;
  readonly x0: number;
  readonly x1: number;
}

/** True when both ends of a horizontal rule meet a vertical stroke — a box edge, not a footnote rule. */
function horizontalRuleIsBoxEdge(page: PdfA11yPageInput, x0: number, x1: number, y: number): boolean {
  const meets = (x: number): boolean => {
    for (const g of page.graphics ?? []) {
      const w = g.bbox.x1 - g.bbox.x0;
      const h = g.bbox.y1 - g.bbox.y0;
      const vertical = g.kind === 'v-line' || (g.kind === 'rect' && w <= 2.5 && h >= 8);
      if (!vertical) continue;
      const vx = (g.bbox.x0 + g.bbox.x1) / 2;
      if (Math.abs(vx - x) > 3.5) continue;
      if (y >= g.bbox.y0 - 2.5 && y <= g.bbox.y1 + 2.5) return true;
    }
    return false;
  };
  return meets(x0) && meets(x1);
}

/** True when a horizontal rule is an underline directly beneath a text line. */
function horizontalRuleIsTextUnderline(lines: readonly VisualLine[], g: NonNullable<PdfA11yPageInput['graphics']>[number]): boolean {
  const cy = (g.bbox.y0 + g.bbox.y1) / 2;
  for (const l of lines) {
    if (l.rotated) continue;
    if (cy >= l.y - 1 && cy <= l.y + Math.max(3.5, 0.35 * l.size) && g.bbox.x0 >= l.x0 - 4 && g.bbox.x1 <= l.x1 + 4) {
      return true;
    }
  }
  return false;
}

function robustColumnWidth(widths: number[]): number {
  if (widths.length === 0) return 0;
  if (widths.length < 4) return Math.max(...widths);
  const sorted = [...widths].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)] as number;
  if (med <= 60) return Math.max(...sorted);
  const filtered = sorted.filter((w) => w <= med * 1.6);
  return filtered.length >= 2 ? Math.max(...filtered) : Math.max(...sorted);
}

function findRuleZones(page: PdfA11yPageInput, lines: readonly VisualLine[], bandBody: number): RuleZone[] {
  const zones: RuleZone[] = [];
  const H = page.heightPt;
  const body = lines.filter((l) => !l.rotated);
  let contentW = 0;
  if (body.length > 0) {
    contentW = Math.max(...body.map((l) => l.x1)) - Math.min(...body.map((l) => l.x0));
  }
  const graphics = page.graphics ?? [];
  const hRules = graphics.filter((g) => {
    const w = g.bbox.x1 - g.bbox.x0;
    const h = g.bbox.y1 - g.bbox.y0;
    return g.kind === 'h-line' || (g.kind === 'rect' && h <= 2.5 && w >= 20);
  });

  for (const g of hRules) {
    const w = g.bbox.x1 - g.bbox.x0;
    const cy = (g.bbox.y0 + g.bbox.y1) / 2;
    if (!(cy > 0.4 * H)) continue;
    if (horizontalRuleIsBoxEdge(page, g.bbox.x0, g.bbox.x1, cy)) continue;
    if (horizontalRuleIsTextUnderline(body, g)) continue;
    // Column width: lines above the rule (excluding top/bottom margin headers/footers) starting at the rule's left edge.
    const aboveNonMargin: number[] = [];
    const aboveAny: number[] = [];
    for (const l of body) {
      if (l.y < cy && Math.abs(l.x0 - g.bbox.x0) <= 8) {
        const lw = l.x1 - l.x0;
        aboveAny.push(lw);
        if (l.y > 0.1 * H) aboveNonMargin.push(lw);
      }
    }
    let colW = robustColumnWidth(aboveNonMargin.length > 0 ? aboveNonMargin : aboveAny);
    if (colW === 0) colW = contentW;
    if (colW <= 0) continue;
    const ratio = w / colW;
    if (ratio < 0.08 || ratio > 0.55) continue;
    const zx0 = g.bbox.x0 - 8;
    const zx1 = g.bbox.x0 + colW + 12;
    // A rule above a wide horizontal rule (table border) or section heading in the same column is not a footnote rule.
    const hasWiderRuleBelow = hRules.some((other) => {
      if (other === g) return false;
      const ocy = (other.bbox.y0 + other.bbox.y1) / 2;
      const ow = other.bbox.x1 - other.bbox.x0;
      return (
        ocy > cy + 4 &&
        ow > 0.65 * colW &&
        other.bbox.x0 <= zx1 &&
        other.bbox.x1 >= zx0 &&
        !horizontalRuleIsTextUnderline(body, other)
      );
    });
    if (hasWiderRuleBelow) continue;
    const hasHeadingBelow = body.some(
      (l) =>
        l.y > cy &&
        l.y < 0.92 * H &&
        l.x0 >= zx0 &&
        l.x1 <= zx1 &&
        (isAllCapsHeadingLine(l) || (isLineAllBold(l) && l.size >= 0.95 * bandBody && l.text.trim().length <= 60)),
    );
    if (hasHeadingBelow) continue;
    zones.push({ top: g.bbox.y1 - 0.5, x0: zx0, x1: zx1 });
  }
  return zones;
}

interface FootnoteDraft {
  marker: string;
  lines: VisualLine[];
  rest: string;
  /** Index in `lines` where wrapped continuation lines start (`1` normally, `>= 2` when separate marker lines precede the text). */
  contStartIdx: number;
  rule: string;
  viaRule: boolean;
  strongMarker: boolean;
  startX0: number;
  minX0: number;
  maxX1: number;
  bodySizeSample: number;
}

interface LineUnit {
  /** Marker line(s) paired before `bodyLine`, if any. */
  readonly markerLines: readonly VisualLine[];
  readonly bodyLine: VisualLine;
  readonly pairedLead?: LeadingMarker;
}

function isStandaloneMarkerLine(m: VisualLine, next: VisualLine, bodySize: number): boolean {
  if (m.rotated || next.rotated) return false;
  const t = m.text.trim();
  if (t === '') return false;
  const allowRoman = m.size <= 0.85 * Math.max(next.size, bodySize);
  if (!isMarkerText(t, allowRoman)) return false;
  if (next.size > Math.max(13, bodySize * 1.15)) return false;
  if (m.y > next.y || next.y - m.y > Math.max(next.size, m.size) * 1.15) return false;
  if (m.x1 > next.x0 + 6) return false;
  return (
    next.y - m.y >= 0.14 * next.size ||
    m.size <= 0.85 * next.size ||
    next.x0 - m.x1 >= 8
  );
}

function pairStandaloneMarkerLines(lines: readonly VisualLine[], bodySize: number): LineUnit[] {
  const units: LineUnit[] = [];
  let i = 0;
  while (i < lines.length) {
    const curr = lines[i] as VisualLine;
    const t = curr.text.trim();
    if (!curr.rotated && isMarkerText(t, curr.size <= 0.85 * bodySize)) {
      let j = i + 1;
      // Absorb accidental duplicate identical marker lines (e.g. stacked superscripts).
      while (j < lines.length && (lines[j] as VisualLine).text.trim() === t && (lines[j] as VisualLine).y - curr.y <= 6) {
        j += 1;
      }
      const next = lines[j];
      if (
        next !== undefined &&
        !isMarkerText(next.text.trim(), true) &&
        isStandaloneMarkerLine(curr, next, bodySize)
      ) {
        const markerLines = lines.slice(i, j);
        const raised = markerLines.some((m) => next.y - m.y >= 0.14 * next.size || m.size <= 0.85 * next.size);
        units.push({
          markerLines,
          bodyLine: next,
          pairedLead: { marker: t, rest: next.text, strong: true, raisedSuper: raised },
        });
        i = j + 1;
        continue;
      }
    }
    units.push({ markerLines: [], bodyLine: curr });
    i += 1;
  }
  return units;
}

/** Upper-band dominant size — footnote bands must not shrink the body reference used for step-down tests. */
function upperBandBodySize(lines: readonly VisualLine[], H: number, fallback: number): number {
  const weights = new Map<number, number>();
  for (const l of lines) {
    if (l.rotated || l.y > 0.65 * H) continue;
    const n = l.text.replace(/\s+/g, '').length;
    if (n === 0) continue;
    const bucket = Math.round(l.size * 2) / 2;
    weights.set(bucket, (weights.get(bucket) ?? 0) + n);
  }
  if (weights.size === 0) return fallback;
  const entries = [...weights.entries()].sort((a, b) => a[0] - b[0]);
  let total = 0;
  for (const [, w] of entries) total += w;
  let acc = 0;
  for (const [size, w] of entries) {
    acc += w;
    if (acc >= total / 2) return size;
  }
  return entries[entries.length - 1]?.[0] ?? fallback;
}

function detectFootnotes(
  page: PdfA11yPageInput,
  lines: readonly VisualLine[],
  bodySize: number,
  prevPageLastMarker?: string,
): { drafts: FootnoteDraft[]; zoneLines: Set<VisualLine> } {
  const H = page.heightPt;
  const bandBody = Math.max(bodySize, upperBandBodySize(lines, H, bodySize));
  const zones = findRuleZones(page, lines, bandBody);
  const units = pairStandaloneMarkerLines(lines, bandBody);
  const inRuleZone = (l: VisualLine): boolean =>
    zones.some((z) => l.y > z.top && l.x0 >= z.x0 && l.x1 <= z.x1);
  const stepDown = (l: VisualLine): boolean => !l.rotated && l.y > 0.72 * H && l.size <= 0.92 * bandBody;
  const footnoteBand = (l: VisualLine): boolean =>
    !l.rotated &&
    l.y > 0.62 * H &&
    l.size <= 0.92 * bandBody &&
    /^(?:\d{0,3}\s*)?footnote\s*\d/i.test(l.text.trim());
  // Same-size notes ("3Footnote 3: …") sit on the body face; the keyword is the evidence.
  const explicitNote = (l: VisualLine): boolean =>
    !l.rotated && l.y > 0.68 * H && /^\d{0,3}\s*footnote\b/i.test(l.text.trim());
  const superBottom = (u: LineUnit): boolean =>
    !u.bodyLine.rotated &&
    u.bodyLine.y >= 0.72 * H &&
    u.bodyLine.size <= Math.max(12, bandBody * 1.4) &&
    (u.pairedLead?.raisedSuper === true ||
      (u.bodyLine.spans[0] !== undefined &&
        spanIsRaisedSuperscript(u.bodyLine.spans[0], u.bodyLine, bandBody)));
  const eligibleUnit = (u: LineUnit): boolean => {
    const l = u.bodyLine;
    return !l.rotated && (inRuleZone(l) || stepDown(l) || footnoteBand(l) || explicitNote(l) || superBottom(u));
  };

  // In-page reference marks, from body (non-footnote-eligible) lines only.
  const refs = new Map<string, NoteRefCandidate[]>();
  for (const u of units) {
    if (eligibleUnit(u)) continue;
    for (const c of findNoteRefCandidates(u.bodyLine, bandBody)) {
      const list = refs.get(c.marker);
      if (list) list.push(c);
      else refs.set(c.marker, [c]);
    }
  }

  const drafts: FootnoteDraft[] = [];
  const zoneLines = new Set<VisualLine>();
  const usedMarkersOnPage = new Set<string>();
  let lastMarker = prevPageLastMarker;
  let current: FootnoteDraft | undefined;
  let prev: VisualLine | undefined;

  for (const u of units) {
    const l = u.bodyLine;
    if (!eligibleUnit(u)) {
      current = undefined;
      prev = l;
      continue;
    }
    const viaRule = inRuleZone(l);
    const lead = u.pairedLead ?? parseLeadingMarker(l, bandBody);
    const standalonePageNo =
      u.markerLines.length === 0 && isPageNumberText(l.text) && (l.y <= 0.08 * H || l.y >= 0.92 * H);
    if (standalonePageNo) {
      current = undefined;
      prev = l;
      continue;
    }
    if (looksLikeSectionHeading(l, bandBody, lead?.raisedSuper === true)) {
      current = undefined;
      prev = l;
      continue;
    }

    const refMatch = lead !== undefined && (refs.get(lead.marker)?.length ?? 0) > 0;
    const sequential = lead !== undefined && isNextMarker(lastMarker, lead.marker);
    const stepDownOk =
      stepDown(l) &&
      refMatch &&
      stepDownFootnoteRestOk(lead?.rest ?? l.text, viaRule, lead?.marker);
    const superBottomOk =
      lead !== undefined &&
      lead.raisedSuper &&
      l.y >= 0.72 * H &&
      l.size <= Math.max(12, bandBody * 1.4) &&
      isProseLikeRest(lead.rest) &&
      (refMatch || sequential || l.y >= 0.78 * H);

    // Avoid splitting a wrapped continuation line that merely starts with a plain number (e.g. "34 с." or "8. An expression").
    const weakContinuationSplit =
      lead !== undefined &&
      !lead.strong &&
      current !== undefined &&
      (lead.rest.trim().length < 8 ||
        usedMarkersOnPage.has(lead.marker) ||
        (!refMatch && !sequential && (current.strongMarker || l.x0 > current.startX0 + 6)));

    // A symbol-led line ("*Corresponding author…") right under a numbered note, with no
    // matching mark in the body text, is an author remark inside that note, not a new note.
    const symbolContinuation =
      lead !== undefined &&
      !refMatch &&
      /^[†‡§¶*]+$/.test(lead.marker) &&
      current !== undefined &&
      /^\d{1,3}$/.test(current.marker) &&
      u.markerLines.length === 0;

    const startsNewWithLead =
      lead !== undefined &&
      !weakContinuationSplit &&
      !symbolContinuation &&
      (viaRule || stepDownOk || explicitNote(l) || superBottomOk);

    if (startsNewWithLead) {
      const allUnitLines = [...u.markerLines, l];
      const startX0 = u.markerLines[0]?.x0 ?? l.x0;
      current = {
        marker: lead.marker,
        lines: allUnitLines,
        rest: lead.rest,
        contStartIdx: allUnitLines.length,
        rule: viaRule
          ? 'footnote-zone:rule'
          : explicitNote(l) && !stepDown(l)
            ? 'footnote-zone:keyword'
            : superBottomOk && !stepDownOk
              ? 'footnote-zone:superscript'
              : 'footnote-zone:step-down',
        viaRule,
        strongMarker: lead.strong,
        startX0,
        minX0: Math.min(...allUnitLines.map((x) => x.x0)),
        maxX1: Math.max(...allUnitLines.map((x) => x.x1)),
        bodySizeSample: l.size,
      };
      drafts.push(current);
      for (const ul of allUnitLines) zoneLines.add(ul);
      if (lead.marker !== '') {
        usedMarkersOnPage.add(lead.marker);
        lastMarker = lead.marker;
      }
    } else if (
      current !== undefined &&
      prev !== undefined &&
      u.markerLines.length === 0 &&
      l.y > prev.y &&
      l.y - prev.y <= 1.8 * l.size &&
      (symbolContinuation || Math.abs(l.size - current.bodySizeSample) <= 0.75) &&
      Math.min(l.x1, current.maxX1) - Math.max(l.x0, current.minX0) > -8 &&
      (!current.viaRule || inRuleZone(l))
    ) {
      current.lines.push(l);
      current.minX0 = Math.min(current.minX0, l.x0);
      current.maxX1 = Math.max(current.maxX1, l.x1);
      current.bodySizeSample = l.size;
      zoneLines.add(l);
    } else if (viaRule && l.size <= 0.95 * bandBody && u.markerLines.length === 0) {
      const rest = lead?.rest ?? l.text;
      // A line far below the rule with no marker is a footer, not another note.
      const nearRule = zones.some(
        (z) => l.y > z.top && l.y - z.top <= 3.2 * Math.max(l.size, 1) && l.x0 >= z.x0 && l.x1 <= z.x1,
      );
      if ((nearRule || (lead !== undefined && !weakContinuationSplit)) && (rest.trim().length >= 10 || lead !== undefined)) {
        current = {
          marker: lead?.marker ?? '',
          lines: [l],
          rest,
          contStartIdx: 1,
          rule: 'footnote-zone:rule',
          viaRule: true,
          strongMarker: lead?.strong ?? false,
          startX0: l.x0,
          minX0: l.x0,
          maxX1: l.x1,
          bodySizeSample: l.size,
        };
        drafts.push(current);
        zoneLines.add(l);
      } else {
        current = undefined;
      }
    } else if (
      stepDown(l) &&
      l.size <= 0.88 * bandBody &&
      /^footnote\s*\d/i.test(l.text.trim())
    ) {
      const kw = /^footnote\s*(\d{1,3})\s*[:.)]?\s*(.*)$/is.exec(l.text.trim());
      current = {
        marker: kw?.[1] ?? '',
        lines: [l],
        rest: (kw?.[2] ?? l.text).trim(),
        contStartIdx: 1,
        rule: 'footnote-zone:step-down-keyword',
        viaRule: false,
        strongMarker: true,
        startX0: l.x0,
        minX0: l.x0,
        maxX1: l.x1,
        bodySizeSample: l.size,
      };
      drafts.push(current);
      zoneLines.add(l);
    } else {
      current = undefined;
    }
    prev = l;
  }
  return { drafts, zoneLines };
}

function buildFootnotes(
  page: PdfA11yPageInput,
  lines: readonly VisualLine[],
  drafts: readonly FootnoteDraft[],
  bodySize: number,
): { footnotes: FootnoteBlock[]; noteRefs: Map<string, NoteRefInfo> } {
  const refs = new Map<string, NoteRefCandidate[]>();
  const footLines = new Set<VisualLine>(drafts.flatMap((d) => d.lines));
  for (const l of lines) {
    if (footLines.has(l)) continue;
    for (const c of findNoteRefCandidates(l, bodySize)) {
      const list = refs.get(c.marker);
      if (list) list.push(c);
      else refs.set(c.marker, [c]);
    }
  }
  const footnotes: FootnoteBlock[] = [];
  const noteRefs = new Map<string, NoteRefInfo>();
  const usedIds = new Set<string>();
  let unmarked = 0;
  for (const d of drafts) {
    let id: string;
    if (d.marker === '') {
      unmarked += 1;
      id = `fn-p${page.pageNumber}-u${unmarked}`;
    } else {
      id = `fn-p${page.pageNumber}-${encodeMarker(d.marker)}`;
      let k = 2;
      const base = id;
      while (usedIds.has(id)) id = `${base}-${k++}`;
    }
    usedIds.add(id);
    let text = d.rest;
    for (let i = d.contStartIdx; i < d.lines.length; i++) {
      text = joinWrappedLines(text, (d.lines[i] as VisualLine).text);
    }
    text = text.replace(/\s+/g, ' ').trim();
    const ref = d.marker !== '' ? refs.get(d.marker)?.shift() : undefined;
    if (ref !== undefined) noteRefs.set(ref.span.id, { marker: d.marker, targetFootnoteId: id });
    const confidence = d.viaRule ? (ref !== undefined ? 0.95 : 0.85) : 0.8;
    footnotes.push({
      kind: 'footnote',
      id,
      marker: d.marker,
      text,
      inlines: [{ kind: 'text', text }],
      provenance: provenanceFor(d.lines, page.pageNumber, 'inferred', confidence, d.rule),
    });
  }
  return { footnotes, noteRefs };
}

// ---------------------------------------------------------------------------
// Running headers / footers / page numbers
// ---------------------------------------------------------------------------

function normalizeKey(text: string): string {
  return text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
}

function pageNumberToken(text: string): string {
  const t = text.trim();
  const m = /^page\s+(\d+)(?:\s+of\s+\d+)?$/i.exec(t);
  return (m?.[1] ?? t).toLowerCase();
}

interface Candidate {
  readonly pageIdx: number;
  readonly line: VisualLine;
  readonly band: 'top' | 'bottom';
  readonly key: string;
}

function isAuthorHeading(l: VisualLine): boolean {
  return l.role !== undefined && /^(?:H[1-6]|Title)$/.test(l.role);
}

function makeArtifact(
  line: VisualLine,
  pageNumber: number,
  kind: PdfA11yArtifact['kind'],
  source: PdfA11yProvenance['source'],
  confidence: number,
  rule: string,
): PdfA11yArtifact {
  return {
    text: line.text,
    kind,
    provenance: provenanceFor([line], pageNumber, source, confidence, rule),
  };
}

interface WorkState {
  remaining: VisualLine[];
  artifactByLine: Map<VisualLine, PdfA11yArtifact>;
  footnotes: FootnoteBlock[];
  noteRefs: Map<string, NoteRefInfo>;
  zoneLines: Set<VisualLine>;
}

function stitchCrossPageFootnoteOverflows(work: WorkState[]): void {
  for (let p = 1; p < work.length; p++) {
    const prev = work[p - 1] as WorkState;
    const curr = work[p] as WorkState;
    if (prev.footnotes.length === 0 || curr.footnotes.length === 0) continue;
    const prevLast = prev.footnotes[prev.footnotes.length - 1] as FootnoteBlock;
    const currFirst = curr.footnotes[0] as FootnoteBlock;
    if (currFirst.marker !== '') continue;
    const prevEnd = prevLast.text.trim();
    const currStart = currFirst.text.trim();
    const endsMidSentence = prevEnd !== '' && !/[.!?…"”’)\]]$/.test(prevEnd);
    const startsLower = /^[a-z\u00e0-\u00ff]/.test(currStart);
    if (!endsMidSentence && !startsLower) continue;
    const mergedText = joinWrappedLines(prevLast.text, currFirst.text).replace(/\s+/g, ' ').trim();
    prev.footnotes[prev.footnotes.length - 1] = {
      ...prevLast,
      text: mergedText,
      inlines: [{ kind: 'text', text: mergedText }],
    };
    curr.footnotes.shift();
  }
}

/**
 * Plain (same-size, non-superscript) leading note number such as "12 Ibid." or
 * "5Al-Qur'an 5:1" (no trailing "." or ")"). Only trusted inside a sequential chain whose numbers also
 * appear as earlier superscript references (see `detectEndnotes`).
 */
function parsePlainEndnoteLead(line: VisualLine): LeadingMarker | undefined {
  // "1." / "1)" is the numbered-list / bibliography shape; endnote numbers are bare ("12 Ibid.", "5Al-Qur'an").
  const m = /^(\d{1,3})(?![\d.)\]])\s*(\S.*)$/s.exec(line.text.trim());
  if (m?.[1] === undefined || m[2] === undefined) return undefined;
  const rest = m[2].trim();
  if (line.isMono || rest.length < 3 || !/^[\p{L}"“‘'(\[]/u.test(rest)) return undefined;
  return { marker: m[1], rest, strong: false, raisedSuper: false };
}

/** Code listings with line numbers ("1 while (i < n) {") look like numbered notes; statement punctuation gives them away. */
function chainLooksLikeCode(rests: readonly string[]): boolean {
  const codey = rests.filter((r) => /[{};=<>]/.test(r)).length;
  return codey * 2 >= rests.length;
}

const REFERENCE_HEADING_RE =
  /^(?:\d{0,2}[.)]?\s*)?(?:the\s+)?(?:list\s+of\s+)?(?:(?:used|cited|selected|recommended)\s+)?(?:references?|bibliography|literature|works\s+cited|sources|citations?|further\s+reading)(?:\s+(?:cited|used|list))?\s*[:.]?$/i;
const NOTES_HEADING_RE = /^(?:\d{0,2}[.)]?\s*)?(?:end\s*notes?|notes?|footnotes?)\s*[:.]?$/i;

/** Lines that sit under a "References"/"Bibliography" heading (until a "Notes" heading): numbered entries there are bibliography, not notes. */
function linesUnderReferenceHeading(work: readonly WorkState[]): Set<VisualLine> {
  const out = new Set<VisualLine>();
  let inRefs = false;
  for (const w of work) {
    for (const l of w.remaining) {
      const t = l.text.trim();
      if (t.length <= 40 && !l.rotated) {
        if (REFERENCE_HEADING_RE.test(t)) {
          inRefs = true;
          continue;
        }
        if (NOTES_HEADING_RE.test(t)) {
          inRefs = false;
          continue;
        }
      }
      if (inRefs) out.add(l);
    }
  }
  return out;
}

function detectEndnotes(
  pages: readonly PdfA11yPageInput[],
  work: WorkState[],
  bodySize: number,
): void {
  const n = pages.length;
  if (n < 2) return;

  // Step 1: find candidate endnote-start lines across pages p > 0 BEFORE scanning all spans.
  const underReferences = linesUnderReferenceHeading(work);
  const pageUnits: LineUnit[][] = [];
  const candidateStartsPerPage: Array<Map<LineUnit, LeadingMarker>> = [];
  const plainStartsPerPage: Array<Map<LineUnit, LeadingMarker>> = [];
  const neededMarkers = new Set<string>();

  for (let p = 0; p < n; p++) {
    if (p === 0) {
      pageUnits.push([]);
      candidateStartsPerPage.push(new Map());
      plainStartsPerPage.push(new Map());
      continue;
    }
    const page = pages[p] as PdfA11yPageInput;
    const H = page.heightPt;
    const w = work[p] as WorkState;
    const units = pairStandaloneMarkerLines(w.remaining, bodySize);
    const starts = new Map<LineUnit, LeadingMarker>();
    const plainStarts = new Map<LineUnit, LeadingMarker>();
    for (const u of units) {
      const l = u.bodyLine;
      if (l.rotated || l.size > Math.max(12, bodySize * 1.05)) continue;
      if (u.markerLines.length === 0 && isPageNumberText(l.text) && (l.y <= 0.08 * H || l.y >= 0.92 * H)) continue;
      const lead = u.pairedLead ?? parseLeadingMarker(l, bodySize);
      if (lead === undefined || !lead.raisedSuper) {
        if (u.markerLines.length === 0 && !underReferences.has(l) && !looksLikeSectionHeading(l, bodySize, false)) {
          const plain = parsePlainEndnoteLead(l);
          if (plain !== undefined) {
            plainStarts.set(u, plain);
            neededMarkers.add(plain.marker);
          }
        }
        continue;
      }
      if (looksLikeSectionHeading(l, bodySize, true)) continue;
      if (!isProseLikeRest(lead.rest)) continue;
      starts.set(u, lead);
      neededMarkers.add(lead.marker);
    }
    pageUnits.push(units);
    candidateStartsPerPage.push(starts);
    plainStartsPerPage.push(plainStarts);
  }

  if (neededMarkers.size === 0) return;

  // Step 2: collect unmatched superscript note references only for `neededMarkers`.
  interface RefHit {
    readonly pageIdx: number;
    readonly span: PdfA11ySpanInput;
    readonly marker: string;
  }
  const refsByMarker = new Map<string, RefHit[]>();
  const seenRefSpanIds = new Set<string>();
  const addRef = (pageIdx: number, span: PdfA11ySpanInput, marker: string): void => {
    if (seenRefSpanIds.has(span.id)) return;
    seenRefSpanIds.add(span.id);
    const list = refsByMarker.get(marker);
    if (list) list.push({ pageIdx, span, marker });
    else refsByMarker.set(marker, [{ pageIdx, span, marker }]);
  };
  for (let p = 0; p < n; p++) {
    const w = work[p] as WorkState;
    for (const l of w.remaining) {
      for (const c of findNoteRefCandidates(l, bodySize)) {
        if (!neededMarkers.has(c.marker) || w.noteRefs.has(c.span.id)) continue;
        addRef(p, c.span, c.marker);
      }
    }
    const page = pages[p] as PdfA11yPageInput;
    for (let si = 0; si < page.spans.length; si++) {
      const s = page.spans[si] as PdfA11ySpanInput;
      if (s.hidden === true || s.isArtifact === true || s.markedTag === 'Artifact') continue;
      if (w.noteRefs.has(s.id) || seenRefSpanIds.has(s.id)) continue;
      const t = (s.actualText ?? s.text).trim();
      if (t === '' || !neededMarkers.has(t)) continue;
      if (s.fontSizePt > 0.78 * bodySize) continue;
      // Check neighboring spans (nearby in array or page) for a host baseline.
      let hasHost = false;
      for (let hi = 0; hi < page.spans.length; hi++) {
        if (hi === si) continue;
        const host = page.spans[hi] as PdfA11ySpanInput;
        if (host.hidden === true || host.isArtifact === true) continue;
        if (host.fontSizePt <= s.fontSizePt * 1.1) continue;
        const dy = host.yPt - s.yPt;
        if (!(dy >= 0.14 * host.fontSizePt && dy <= host.fontSizePt * 1.1)) continue;
        const hostEnd = host.xPt + (host.widthPt ?? host.fontSizePt * 0.5 * [...host.text].length);
        if (s.xPt >= host.xPt - 2 && s.xPt <= hostEnd + host.fontSizePt * 3) {
          hasHost = true;
          break;
        }
      }
      if (hasHost) addRef(p, s, t);
    }
  }

  const hasEarlierRef = (marker: string, pageIdx: number): RefHit | undefined => {
    const list = refsByMarker.get(marker);
    if (!list) return undefined;
    return list.find((r) => r.pageIdx < pageIdx && !(work[r.pageIdx] as WorkState).noteRefs.has(r.span.id));
  };

  let prevEndnoteMarker: string | undefined;
  for (let p = 1; p < n; p++) {
    const page = pages[p] as PdfA11yPageInput;
    const H = page.heightPt;
    const w = work[p] as WorkState;
    const units = pageUnits[p] as LineUnit[];
    const candidates = candidateStartsPerPage[p] as Map<LineUnit, LeadingMarker>;
    const plainCandidates = plainStartsPerPage[p] as Map<LineUnit, LeadingMarker>;
    if (candidates.size === 0 && plainCandidates.size === 0) continue;

    const matchedStarts = new Map<LineUnit, LeadingMarker>();
    for (const [u, lead] of candidates) {
      if (hasEarlierRef(lead.marker, p) !== undefined) {
        matchedStarts.set(u, lead);
      }
    }
    // Plain numbered notes ("12 Ibid.") are accepted only as a sequential chain
    // (..., n, n+1, n+2) in which every number has an earlier superscript reference.
    if (plainCandidates.size > 0) {
      const ordered: Array<{ u: LineUnit; lead: LeadingMarker; plain: boolean }> = [];
      for (const u of units) {
        const raised = matchedStarts.get(u);
        const plain = plainCandidates.get(u);
        if (raised !== undefined) ordered.push({ u, lead: raised, plain: false });
        else if (plain !== undefined && hasEarlierRef(plain.marker, p) !== undefined) {
          ordered.push({ u, lead: plain, plain: true });
        }
      }
      let runStart = 0;
      for (let i = 1; i <= ordered.length; i++) {
        const cur = ordered[i];
        const prevEntry = ordered[i - 1] as (typeof ordered)[number];
        if (cur !== undefined && isNextMarker(prevEntry.lead.marker, cur.lead.marker)) continue;
        const run = ordered.slice(runStart, i);
        const first = run[0];
        const startsSeq =
          first !== undefined &&
          (first.lead.marker === '1' ||
            (prevEndnoteMarker !== undefined && isNextMarker(prevEndnoteMarker, first.lead.marker)));
        if ((run.length >= 3 || (run.length >= 2 && startsSeq)) && !chainLooksLikeCode(run.map((e) => e.lead.rest))) {
          for (const e of run) if (e.plain) matchedStarts.set(e.u, e.lead);
        }
        runStart = i;
      }
    }
    if (matchedStarts.size === 0) continue;

    // Require either >= 2 matched endnotes on the page, or a sequence start ("1"/"i"), or continuation from prev page.
    const matchedLeads = [...matchedStarts.values()];
    const hasSeqStart = matchedLeads.some((m) => m.marker === '1' || m.marker === 'i');
    const continuesPrev =
      prevEndnoteMarker !== undefined && matchedLeads.some((m) => isNextMarker(prevEndnoteMarker, m.marker));
    if (matchedStarts.size < 2 && !hasSeqStart && !continuesPrev) continue;

    const drafts: FootnoteDraft[] = [];
    let current: FootnoteDraft | undefined;
    let prevLine: VisualLine | undefined;
    for (const u of units) {
      const l = u.bodyLine;
      const matched = matchedStarts.get(u);
      if (matched !== undefined) {
        const allUnitLines = [...u.markerLines, l];
        current = {
          marker: matched.marker,
          lines: allUnitLines,
          rest: matched.rest,
          contStartIdx: allUnitLines.length,
          rule: 'footnote-zone:endnote',
          viaRule: false,
          strongMarker: true,
          startX0: u.markerLines[0]?.x0 ?? l.x0,
          minX0: Math.min(...allUnitLines.map((x) => x.x0)),
          maxX1: Math.max(...allUnitLines.map((x) => x.x1)),
          bodySizeSample: l.size,
        };
        drafts.push(current);
        for (const ul of allUnitLines) w.zoneLines.add(ul);
        prevEndnoteMarker = matched.marker;
      } else if (
        current !== undefined &&
        prevLine !== undefined &&
        u.markerLines.length === 0 &&
        !l.rotated &&
        !(isPageNumberText(l.text) && (l.y <= 0.08 * H || l.y >= 0.92 * H)) &&
        !looksLikeSectionHeading(l, bodySize, false) &&
        l.y > prevLine.y &&
        l.y - prevLine.y <= 1.8 * l.size &&
        Math.abs(l.size - current.bodySizeSample) <= 0.75 &&
        Math.min(l.x1, current.maxX1) - Math.max(l.x0, current.minX0) > -8
      ) {
        current.lines.push(l);
        current.minX0 = Math.min(current.minX0, l.x0);
        current.maxX1 = Math.max(current.maxX1, l.x1);
        current.bodySizeSample = l.size;
        w.zoneLines.add(l);
      } else {
        current = undefined;
      }
      prevLine = l;
    }

    if (drafts.length === 0) continue;
    const usedIds = new Set(w.footnotes.map((f) => f.id));
    for (const d of drafts) {
      let id = `fn-p${page.pageNumber}-${encodeMarker(d.marker)}`;
      let k = 2;
      const base = id;
      while (usedIds.has(id)) id = `${base}-${k++}`;
      usedIds.add(id);
      let text = d.rest;
      for (let i = d.contStartIdx; i < d.lines.length; i++) {
        text = joinWrappedLines(text, (d.lines[i] as VisualLine).text);
      }
      text = text.replace(/\s+/g, ' ').trim();
      const hit = hasEarlierRef(d.marker, p);
      if (hit !== undefined) {
        (work[hit.pageIdx] as WorkState).noteRefs.set(hit.span.id, {
          marker: d.marker,
          targetFootnoteId: id,
        });
      }
      w.footnotes.push({
        kind: 'footnote',
        id,
        marker: d.marker,
        text,
        inlines: [{ kind: 'text', text }],
        provenance: provenanceFor(d.lines, page.pageNumber, 'inferred', hit !== undefined ? 0.9 : 0.8, d.rule),
      });
    }
    w.remaining = w.remaining.filter((l) => !w.zoneLines.has(l));
  }
}

function coalesceRunningArtifacts(
  lines: readonly VisualLine[],
  artifactByLine: ReadonlyMap<VisualLine, PdfA11yArtifact>,
  pageNumber: number,
): { contentLines: VisualLine[]; artifacts: PdfA11yArtifact[] } {
  const contentLines: VisualLine[] = [];
  const artifacts: PdfA11yArtifact[] = [];
  let pending: { lines: VisualLine[]; kind: 'running-header' | 'running-footer'; minConf: number } | undefined;

  const flushPending = (): void => {
    if (pending === undefined) return;
    let text = (pending.lines[0] as VisualLine).text;
    for (let i = 1; i < pending.lines.length; i++) {
      text = joinWrappedLines(text, (pending.lines[i] as VisualLine).text);
    }
    artifacts.push({
      text: text.replace(/\s+/g, ' ').trim(),
      kind: pending.kind,
      provenance: provenanceFor(pending.lines, pageNumber, 'inferred', pending.minConf, 'running-artifact:cross-page'),
    });
    pending = undefined;
  };

  for (const l of lines) {
    const a = artifactByLine.get(l);
    if (a === undefined) {
      flushPending();
      contentLines.push(l);
      continue;
    }
    const isRunningText =
      (a.kind === 'running-header' || a.kind === 'running-footer') &&
      a.provenance.source === 'inferred';
    if (!isRunningText) {
      flushPending();
      artifacts.push(a);
      continue;
    }
    const prevLine = pending?.lines[pending.lines.length - 1];
    if (
      pending !== undefined &&
      prevLine !== undefined &&
      pending.kind === a.kind &&
      l.y > prevLine.y &&
      l.y - prevLine.y <= 1.8 * Math.max(prevLine.size, l.size)
    ) {
      pending.lines.push(l);
      pending.minConf = Math.min(pending.minConf, a.provenance.confidence);
    } else {
      flushPending();
      pending = { lines: [l], kind: a.kind as 'running-header' | 'running-footer', minConf: a.provenance.confidence };
    }
  }
  flushPending();
  return { contentLines, artifacts };
}

/**
 * Partitions every page's lines into content, artifacts and footnotes.
 *
 * `pageLines[i]` are the reading-order lines of `pages[i]` (from `extractOrderedLines`).
 */
export function partitionArtifactsAndFootnotes(
  pages: readonly PdfA11yPageInput[],
  pageLines: readonly (readonly VisualLine[])[],
  bodySize: number,
  options: PartitionOptions = {},
): readonly PagePartition[] {
  const filterRunning = options.filterRunningArtifacts !== false;
  const n = pages.length;

  const work: WorkState[] = [];
  let prevPageLastMarker: string | undefined;

  for (let p = 0; p < n; p++) {
    const page = pages[p] as PdfA11yPageInput;
    const lines = pageLines[p] ?? [];
    const artifactByLine = new Map<VisualLine, PdfA11yArtifact>();

    // 1. Author /Artifact always wins.
    const afterAuthor: VisualLine[] = [];
    for (const l of lines) {
      if (l.isArtifact || l.role === 'Artifact') {
        artifactByLine.set(l, makeArtifact(l, page.pageNumber, 'author-artifact', 'author', 1, 'author-artifact'));
      } else {
        afterAuthor.push(l);
      }
    }

    // 2. Footnote zones veto artifact filtering.
    const { drafts, zoneLines } = detectFootnotes(page, afterAuthor, bodySize, prevPageLastMarker);
    const { footnotes, noteRefs } = buildFootnotes(page, afterAuthor, drafts, bodySize);
    for (let i = drafts.length - 1; i >= 0; i--) {
      const m = drafts[i]?.marker;
      if (m !== undefined && m !== '') {
        prevPageLastMarker = m;
        break;
      }
    }
    const remaining = afterAuthor.filter((l) => !zoneLines.has(l));
    work.push({ remaining, artifactByLine, footnotes, noteRefs, zoneLines });
  }

  // 2b. Stitch cross-page overflow continuations and detect document-level endnotes.
  stitchCrossPageFootnoteOverflows(work);
  detectEndnotes(pages, work, bodySize);

  if (filterRunning) {
    const isTop = (page: PdfA11yPageInput, l: VisualLine): boolean => l.y <= 0.1 * page.heightPt;
    const isBottom = (page: PdfA11yPageInput, l: VisualLine, pageMaxY: number): boolean =>
      l.y >= 0.89 * page.heightPt || (l.y >= 0.85 * page.heightPt && l.y >= pageMaxY - 4);

    // 3. Cross-page repetition.
    if (n >= 3) {
      const candidates: Candidate[] = [];
      for (let p = 0; p < n; p++) {
        const page = pages[p] as PdfA11yPageInput;
        const rem = (work[p] as WorkState).remaining;
        let pageMaxY = 0;
        for (const l of rem) if (!l.rotated && l.y > pageMaxY) pageMaxY = l.y;
        for (const l of rem) {
          if (l.rotated || isAuthorHeading(l)) continue;
          const band = isTop(page, l) ? 'top' : isBottom(page, l, pageMaxY) ? 'bottom' : undefined;
          if (band === undefined) continue;
          const key = normalizeKey(l.text);
          if (key === '') continue;
          candidates.push({ pageIdx: p, line: l, band, key });
        }
      }
      const minPages = Math.max(3, Math.ceil(n * 0.45));
      const groups = new Map<string, Candidate[]>();
      for (const c of candidates) {
        const k = `${c.band}|${c.key}`;
        const list = groups.get(k);
        if (list) list.push(c);
        else groups.set(k, [c]);
      }
      for (const group of groups.values()) {
        if (new Set(group.map((c) => c.pageIdx)).size < minPages) continue;
        const shortKey = (group[0] as Candidate).key.length <= 8;
        const sorted = [...group].sort((a, b) => a.line.y - b.line.y);
        const clusters: Candidate[][] = [];
        for (const c of sorted) {
          const home = clusters.find((cl) => {
            const seed = cl[0] as Candidate;
            if (Math.abs(seed.line.y - c.line.y) > 6) return false;
            return !shortKey || Math.abs(lineCenterX(seed.line) - lineCenterX(c.line)) <= 14;
          });
          if (home) home.push(c);
          else clusters.push([c]);
        }
        for (const cl of clusters) {
          const pagesHit = new Set(cl.map((c) => c.pageIdx));
          if (pagesHit.size < minPages) continue;
          const rawTexts = new Set(cl.map((c) => c.line.text.trim()));
          const numericOnly = /^[#\s]+$/.test((cl[0] as Candidate).key);
          const constantNumber = numericOnly && rawTexts.size === 1;
          const counterLike = cl.some((c) => isPageNumberText(c.line.text)) && !constantNumber;
          const confidence = Math.min(0.97, 0.7 + 0.3 * (pagesHit.size / n));
          for (const c of cl) {
            const page = pages[c.pageIdx] as PdfA11yPageInput;
            const w = work[c.pageIdx] as WorkState;
            if (w.artifactByLine.has(c.line)) continue;
            const kind: PdfA11yArtifact['kind'] = counterLike
              ? 'page-number'
              : c.band === 'top'
                ? 'running-header'
                : 'running-footer';
            w.artifactByLine.set(
              c.line,
              makeArtifact(c.line, page.pageNumber, kind, 'inferred', confidence, 'running-artifact:cross-page'),
            );
          }
        }
      }
    }

    // 4. Lone page numbers in the outer 8 % margin (needs strong evidence).
    const inMargin = (page: PdfA11yPageInput, l: VisualLine): 'top' | 'bottom' | undefined =>
      l.y <= 0.08 * page.heightPt ? 'top' : l.y >= 0.92 * page.heightPt ? 'bottom' : undefined;
    interface Lone {
      readonly pageIdx: number;
      readonly line: VisualLine;
      readonly band: 'top' | 'bottom';
    }
    const lones: Lone[] = [];
    for (let p = 0; p < n; p++) {
      const page = pages[p] as PdfA11yPageInput;
      const w = work[p] as WorkState;
      const alive = w.remaining.filter((l) => !w.artifactByLine.has(l));
      for (const l of alive) {
        if (l.rotated || !isPageNumberText(l.text)) continue;
        const band = inMargin(page, l);
        if (band === undefined) continue;
        const othersInBand = alive.filter((o) => o !== l && inMargin(page, o) === band);
        if (othersInBand.length > 0) continue;
        lones.push({ pageIdx: p, line: l, band });
      }
    }
    for (const lone of lones) {
      const page = pages[lone.pageIdx] as PdfA11yPageInput;
      const token = pageNumberToken(lone.line.text);
      const matchesLabel =
        token === String(page.pageNumber) ||
        (page.pageLabel !== undefined && token === page.pageLabel.trim().toLowerCase());
      let rule: string | undefined;
      let confidence = 0;
      if (matchesLabel) {
        rule = 'page-number:label';
        confidence = 0.95;
      } else {
        const others = lones.filter(
          (o) =>
            o.pageIdx !== lone.pageIdx &&
            o.band === lone.band &&
            Math.abs(o.line.y - lone.line.y) <= 6 &&
            Math.abs(lineCenterX(o.line) - lineCenterX(lone.line)) <= 14,
        );
        if (others.length >= 1) {
          rule = 'page-number:consistent-position';
          confidence = 0.8;
        }
      }
      if (rule === undefined) continue;
      const w = work[lone.pageIdx] as WorkState;
      w.artifactByLine.set(
        lone.line,
        makeArtifact(lone.line, page.pageNumber, 'page-number', 'inferred', confidence, rule),
      );
    }
  }

  const out: PagePartition[] = [];
  for (let p = 0; p < n; p++) {
    const page = pages[p] as PdfA11yPageInput;
    const w = work[p] as WorkState;
    const lines = pageLines[p] ?? [];
    const nonZoneLines = lines.filter((l) => !w.zoneLines.has(l));
    const { contentLines, artifacts } = coalesceRunningArtifacts(nonZoneLines, w.artifactByLine, page.pageNumber);
    // Footnote reference marks that live in artifact lines are not links.
    out.push({
      pageNumber: page.pageNumber,
      contentLines,
      artifacts,
      footnotes: w.footnotes,
      noteRefs: w.noteRefs,
    });
  }
  return out;
}

/** Convenience: bbox of a partition's footnote zone (used by renderers / debugging). */
export function footnoteZoneBBox(partition: PagePartition): PdfA11yBBox | undefined {
  if (partition.footnotes.length === 0) return undefined;
  return unionBBox(partition.footnotes.map((f) => f.provenance.bbox));
}
