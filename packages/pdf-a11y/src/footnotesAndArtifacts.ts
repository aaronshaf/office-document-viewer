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

import { lineBBox, unionBBox, type VisualLine } from './layout.js';
import { joinWrappedLines } from './scripts.js';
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
const PAGE_NUMBER_RES: readonly RegExp[] = [/^\d{1,4}$/, /^page\s+\d+(?:\s+of\s+\d+)?$/i, /^[ivxlcdm]{1,6}$/i];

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
 * raised by more than 0.14 × body above the line baseline, text `^\d{1,3}$` or `^[†‡§¶*]+$`.
 */
export function findNoteRefCandidates(line: VisualLine, bodySize: number): NoteRefCandidate[] {
  const out: NoteRefCandidate[] = [];
  if (line.rotated) return out;
  for (const s of line.spans) {
    const t = (s.actualText ?? s.text).trim();
    if (t === '' || !MARKER_ONLY_RE.test(t)) continue;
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
}

function parseLeadingMarker(line: VisualLine, bodySize: number): LeadingMarker | undefined {
  const text = line.text;
  const first = line.spans[0];
  if (first !== undefined) {
    const t = (first.actualText ?? first.text).trim();
    const small = first.fontSizePt <= 0.9 * Math.max(line.size, 0.01) || first.fontSizePt <= 0.78 * bodySize;
    if (small && MARKER_ONLY_RE.test(t) && text.startsWith(t) && text.length > t.length) {
      return { marker: t, rest: text.slice(t.length).replace(/^[\s.)\]]+/, '') };
    }
  }
  const footnoteKw = /^(\d{0,3})\s*footnote\s*(\d{1,3})\s*[:.)]?\s*(.*)$/is.exec(text.trim());
  if (footnoteKw?.[2] !== undefined) {
    return { marker: footnoteKw[2], rest: (footnoteKw[3] ?? '').trim() };
  }
  const colonNote = /^(\d{1,3})\s*:\s*(.{8,})/s.exec(text);
  if (colonNote?.[1] !== undefined && colonNote[2] !== undefined) {
    return { marker: colonNote[1], rest: colonNote[2] };
  }
  const m = /^(\d{1,3}|[†‡§¶*]+)(?:[.)\]]?\s+|(?<=[†‡§¶*])(?=\S))(.*)$/s.exec(text);
  if (m && m[1] !== undefined && (m[2] ?? '').length > 0) return { marker: m[1], rest: m[2] ?? '' };
  return undefined;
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

function findRuleZones(page: PdfA11yPageInput, lines: readonly VisualLine[]): RuleZone[] {
  const zones: RuleZone[] = [];
  const H = page.heightPt;
  const body = lines.filter((l) => !l.rotated);
  let contentW = 0;
  if (body.length > 0) {
    contentW = Math.max(...body.map((l) => l.x1)) - Math.min(...body.map((l) => l.x0));
  }
  for (const g of page.graphics ?? []) {
    const w = g.bbox.x1 - g.bbox.x0;
    const h = g.bbox.y1 - g.bbox.y0;
    const isRule = g.kind === 'h-line' || (g.kind === 'rect' && h <= 2.5 && w >= 20);
    if (!isRule) continue;
    const cy = (g.bbox.y0 + g.bbox.y1) / 2;
    if (!(cy > 0.55 * H)) continue;
    if (horizontalRuleIsBoxEdge(page, g.bbox.x0, g.bbox.x1, cy)) continue;
    // Column width: widest line above the rule that starts at the rule's left edge.
    let colW = 0;
    for (const l of body) {
      if (l.y < cy && Math.abs(l.x0 - g.bbox.x0) <= 8) colW = Math.max(colW, l.x1 - l.x0);
    }
    if (colW === 0) colW = contentW;
    if (colW <= 0) continue;
    const ratio = w / colW;
    if (ratio < 0.08 || ratio > 0.55) continue;
    zones.push({ top: g.bbox.y1 - 0.5, x0: g.bbox.x0 - 8, x1: g.bbox.x0 + colW + 12 });
  }
  return zones;
}

interface FootnoteDraft {
  marker: string;
  lines: VisualLine[];
  rest: string;
  rule: string;
  viaRule: boolean;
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
): { drafts: FootnoteDraft[]; zoneLines: Set<VisualLine> } {
  const H = page.heightPt;
  const bandBody = Math.max(bodySize, upperBandBodySize(lines, H, bodySize));
  const zones = findRuleZones(page, lines);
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
  const eligible = (l: VisualLine): boolean =>
    !l.rotated && (inRuleZone(l) || stepDown(l) || footnoteBand(l) || explicitNote(l));

  // In-page reference marks, from body (non-footnote-eligible) lines only.
  const refs = new Map<string, NoteRefCandidate[]>();
  for (const l of lines) {
    if (eligible(l)) continue;
    for (const c of findNoteRefCandidates(l, bandBody)) {
      const list = refs.get(c.marker);
      if (list) list.push(c);
      else refs.set(c.marker, [c]);
    }
  }

  const drafts: FootnoteDraft[] = [];
  const zoneLines = new Set<VisualLine>();
  let current: FootnoteDraft | undefined;
  let prev: VisualLine | undefined;
  for (const l of lines) {
    if (!eligible(l)) {
      current = undefined;
      continue;
    }
    const viaRule = inRuleZone(l);
    const lead = parseLeadingMarker(l, bandBody);
    const refMatch = lead !== undefined && (refs.get(lead.marker)?.length ?? 0) > 0;
    const standalonePageNo = isPageNumberText(l.text) && (l.y <= 0.08 * H || l.y >= 0.92 * H);
    if (standalonePageNo) {
      current = undefined;
      continue;
    }
    const stepDownOk =
      stepDown(l) &&
      refMatch &&
      stepDownFootnoteRestOk(lead?.rest ?? l.text, viaRule, lead?.marker);
    if (lead !== undefined && (viaRule || stepDownOk || explicitNote(l))) {
      current = {
        marker: lead.marker,
        lines: [l],
        rest: lead.rest,
        rule: viaRule
          ? 'footnote-zone:rule'
          : explicitNote(l) && !stepDown(l)
            ? 'footnote-zone:keyword'
            : 'footnote-zone:step-down',
        viaRule,
      };
      drafts.push(current);
      zoneLines.add(l);
    } else if (
      current !== undefined &&
      prev !== undefined &&
      l.y > prev.y &&
      l.y - prev.y <= 1.8 * l.size &&
      Math.abs(l.size - prev.size) <= 0.75
    ) {
      current.lines.push(l);
      zoneLines.add(l);
    } else if (viaRule && l.size <= 0.95 * bandBody) {
      const leadOnly = parseLeadingMarker(l, bandBody);
      const rest = leadOnly?.rest ?? l.text;
      // A line far below the rule with no marker is a footer, not another note.
      const nearRule = zones.some(
        (z) => l.y > z.top && l.y - z.top <= 3.2 * Math.max(l.size, 1) && l.x0 >= z.x0 && l.x1 <= z.x1,
      );
      if ((nearRule || leadOnly !== undefined) && (rest.trim().length >= 10 || leadOnly !== undefined)) {
        current = {
          marker: leadOnly?.marker ?? '',
          lines: [l],
          rest,
          rule: 'footnote-zone:rule',
          viaRule: true,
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
        rule: 'footnote-zone:step-down-keyword',
        viaRule: false,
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
    for (let i = 1; i < d.lines.length; i++) text = joinWrappedLines(text, (d.lines[i] as VisualLine).text);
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

  // Per page working state.
  interface Work {
    remaining: VisualLine[];
    artifactByLine: Map<VisualLine, PdfA11yArtifact>;
    footnotes: FootnoteBlock[];
    noteRefs: Map<string, NoteRefInfo>;
    zoneLines: Set<VisualLine>;
  }
  const work: Work[] = [];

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
    const { drafts, zoneLines } = detectFootnotes(page, afterAuthor, bodySize);
    const { footnotes, noteRefs } = buildFootnotes(page, afterAuthor, drafts, bodySize);
    const remaining = afterAuthor.filter((l) => !zoneLines.has(l));
    work.push({ remaining, artifactByLine, footnotes, noteRefs, zoneLines });
  }

  if (filterRunning) {
    const isTop = (page: PdfA11yPageInput, l: VisualLine): boolean => l.y <= 0.1 * page.heightPt;
    const isBottom = (page: PdfA11yPageInput, l: VisualLine, pageMaxY: number): boolean =>
      l.y >= 0.89 * page.heightPt || (l.y >= 0.85 * page.heightPt && l.y >= pageMaxY - 4);

    // 3. Cross-page repetition.
    if (n >= 3) {
      const candidates: Candidate[] = [];
      for (let p = 0; p < n; p++) {
        const page = pages[p] as PdfA11yPageInput;
        const rem = (work[p] as Work).remaining;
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
            const w = work[c.pageIdx] as Work;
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
      const w = work[p] as Work;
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
      const w = work[lone.pageIdx] as Work;
      w.artifactByLine.set(
        lone.line,
        makeArtifact(lone.line, page.pageNumber, 'page-number', 'inferred', confidence, rule),
      );
    }
  }

  const out: PagePartition[] = [];
  for (let p = 0; p < n; p++) {
    const page = pages[p] as PdfA11yPageInput;
    const w = work[p] as Work;
    const lines = pageLines[p] ?? [];
    const contentLines: VisualLine[] = [];
    const artifacts: PdfA11yArtifact[] = [];
    for (const l of lines) {
      const a = w.artifactByLine.get(l);
      if (a !== undefined) artifacts.push(a);
      else if (!w.zoneLines.has(l)) contentLines.push(l);
    }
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
