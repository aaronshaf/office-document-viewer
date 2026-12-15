/**
 * Reading-order reconstruction: clusters positioned text spans into lines (baseline proximity), lines into paragraphs
 * (vertical gap / style change), and detects headings from `/StructTreeRoot` roles or relative font size and weight.
 * Optional multi-column XY-cut ordering, list/code heuristics, and running header/footer filtering.
 */
import type { BlockNode, InlineNode, ListItemMeta, ParagraphBlock, PdfTextSpan } from '../../ir/types.js';
import type { InternalSpan } from './contentStream.js';

const PAGE_NUM_RE = /^\d{1,4}$/;
const PAGE_OF_RE = /^Page \d+( of \d+)?$/i;

function normalizeArtifactLine(text: string): string {
  return text.trim().replace(/\d+/g, '#').replace(/\s+/g, ' ');
}

function isArtifactLine(line: PageLine, heightPt: number, artifactKeys: ReadonlySet<string>): boolean {
  const raw = line.text.trim();
  if (raw === '') return false;
  const y = line.y;
  const inTop = y <= heightPt * 0.12;
  const inBottom = y >= heightPt * 0.86;
  if (!inTop && !inBottom) return false;
  if (raw.length > 120) return false;
  const norm = normalizeArtifactLine(raw);
  if (artifactKeys.has(norm)) return true;
  const in9Top = y <= heightPt * 0.09;
  const in9Bottom = y >= heightPt * 0.91;
  if ((in9Top || in9Bottom) && (PAGE_NUM_RE.test(raw) || PAGE_OF_RE.test(raw))) return true;
  return false;
}

interface Line {
  y: number;
  size: number;
  readonly spans: InternalSpan[];
  role?: string;
}

export interface PageLine {
  readonly y: number;
  readonly text: string;
}

export interface BuildBlocksOptions {
  readonly pageWidthPt?: number;
  readonly pageHeightPt?: number;
  readonly artifactKeys?: ReadonlySet<string>;
  readonly isMonoFont?: (fontFamily: string | undefined) => boolean;
}

export interface BuildBlocksStats {
  readonly blocks: BlockNode[];
  readonly multiColumn: boolean;
  readonly artifactsFiltered: number;
  readonly listsInferred: number;
  readonly codeBlocksInferred: number;
}

const HEADING_ROLES: Readonly<Record<string, 1 | 2 | 3 | 4 | 5 | 6>> = {
  Title: 1, H: 1, H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6,
};

const BULLET_RE = /^[•●▪◦‣–—-]\s+/u;
const ORDERED_RE = /^(?:\d+[.)]|\([a-z0-9]+\)|[a-z]\))\s+/i;

/** Median font size weighted by character count. */
function bodySize(spans: readonly InternalSpan[]): number {
  const bySize = new Map<number, number>();
  for (const { span } of spans) {
    const k = Math.round(span.fontSizePt * 2) / 2;
    bySize.set(k, (bySize.get(k) ?? 0) + span.text.length);
  }
  let best = 0;
  let bestN = -1;
  for (const [size, n] of bySize) if (n > bestN || (n === bestN && size < best)) { best = size; bestN = n; }
  return best;
}

function toLines(spans: readonly InternalSpan[]): Line[] {
  const sorted = [...spans].sort((a, b) => a.span.yPt - b.span.yPt || a.span.xPt - b.span.xPt);
  const lines: Line[] = [];
  for (const s of sorted) {
    const tol = Math.max(1, s.span.fontSizePt * 0.45);
    let line: Line | undefined;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 4; i -= 1) {
      const l = lines[i] as Line;
      if (Math.abs(l.y - s.span.yPt) <= tol && sameRotation(l.spans[0] as InternalSpan, s)) { line = l; break; }
    }
    if (line === undefined) {
      line = { y: s.span.yPt, size: s.span.fontSizePt, spans: [] };
      lines.push(line);
    }
    line.spans.push(s);
    line.size = Math.max(line.size, s.span.fontSizePt);
  }
  for (const l of lines) l.spans.sort((a, b) => a.span.xPt - b.span.xPt);
  return lines.sort((a, b) => a.y - b.y);
}

export function lineTextAndY(spans: readonly InternalSpan[]): PageLine[] {
  return toLines(spans).map((l) => ({
    y: l.y,
    text: l.spans.map((s) => s.span.text).join(''),
  }));
}

const sameRotation = (a: InternalSpan, b: InternalSpan): boolean => (a.span.rotationDeg ?? 0) === (b.span.rotationDeg ?? 0);

const styleKey = (s: PdfTextSpan): string => `${s.fontFamily ?? ''}|${s.fontSizePt}|${s.bold === true}|${s.italic === true}|${s.color ?? ''}`;

function lineRuns(line: Line): Array<{ span: PdfTextSpan; text: string }> {
  const runs: Array<{ span: PdfTextSpan; text: string }> = [];
  let prevEnd: number | undefined;
  let prevTrack = 0;
  for (const { span, trackEm } of line.spans) {
    let text = span.text;
    const gap = prevEnd === undefined ? 0 : span.xPt - prevEnd;
    const last = runs[runs.length - 1];
    const track = Math.max(prevTrack, trackEm ?? 0);
    const tracked = track > 0 && gap <= span.fontSizePt * track * 1.25;
    prevTrack = trackEm ?? 0;
    if (last !== undefined) {
      const needsSpace = !tracked && gap > span.fontSizePt * 0.15 && !last.text.endsWith(' ') && !text.startsWith(' ');
      if (styleKey(last.span) === styleKey(span)) {
        last.text += (needsSpace ? ' ' : '') + text;
        prevEnd = span.xPt + (span.widthPt ?? 0);
        continue;
      }
      if (needsSpace) text = ` ${text}`;
    }
    runs.push({ span, text });
    prevEnd = span.xPt + (span.widthPt ?? 0);
  }
  return runs;
}

function lineBounds(line: Line): { x0: number; x1: number } {
  let x0 = Infinity;
  let x1 = -Infinity;
  for (const { span } of line.spans) {
    x0 = Math.min(x0, span.xPt);
    const w = span.widthPt ?? span.fontSizePt * Math.max(1, span.text.length) * 0.45;
    x1 = Math.max(x1, span.xPt + w);
  }
  if (!Number.isFinite(x0)) return { x0: 0, x1: 0 };
  return { x0, x1 };
}

function detectColumnGutter(lines: readonly Line[], pageWidth: number, pageHeight: number): { left: number; right: number } | undefined {
  if (lines.length < 8 || pageWidth <= 0 || pageHeight <= 0) return undefined;
  const xMin = pageWidth * 0.32;
  const xMax = pageWidth * 0.68;
  const minBand = pageHeight * 0.25;
  let best: { left: number; right: number; score: number } | undefined;

  for (let gutterCenter = xMin; gutterCenter <= xMax; gutterCenter += 6) {
    const gLeft = gutterCenter - 5;
    const gRight = gutterCenter + 5;
    if (gRight - gLeft < 10) continue;
    const leftYs: number[] = [];
    const rightYs: number[] = [];
    for (const line of lines) {
      const { x0, x1 } = lineBounds(line);
      if (x1 <= gLeft) leftYs.push(line.y);
      else if (x0 >= gRight) rightYs.push(line.y);
    }
    if (leftYs.length < 4 || rightYs.length < 4) continue;
    const yLow = Math.max(Math.min(...leftYs), Math.min(...rightYs));
    const yHigh = Math.min(Math.max(...leftYs), Math.max(...rightYs));
    if (yHigh - yLow < minBand) continue;
    let leftCount = 0;
    let rightCount = 0;
    for (const line of lines) {
      if (line.y < yLow || line.y > yHigh) continue;
      const { x0, x1 } = lineBounds(line);
      if (x1 <= gLeft) leftCount += 1;
      if (x0 >= gRight) rightCount += 1;
    }
    if (leftCount < 4 || rightCount < 4) continue;
    const score = leftCount + rightCount;
    if (best === undefined || score > best.score) best = { left: gLeft, right: gRight, score };
  }
  return best === undefined ? undefined : { left: best.left, right: best.right };
}

function classifyColumnLine(line: Line, gutter: { left: number; right: number }, pageWidth: number): 'left' | 'right' | 'span' {
  const { x0, x1 } = lineBounds(line);
  const width = x1 - x0;
  if (width >= pageWidth * 0.68 || (x0 < gutter.left && x1 > gutter.right)) return 'span';
  if (x1 <= gutter.left + 3) return 'left';
  if (x0 >= gutter.right - 3) return 'right';
  return 'span';
}

function reorderMultiColumn(lines: Line[], pageWidth: number, pageHeight: number): { lines: Line[]; multiColumn: boolean } {
  const gutter = detectColumnGutter(lines, pageWidth, pageHeight);
  if (gutter === undefined) return { lines, multiColumn: false };
  const tagged = lines.map((line) => ({ line, kind: classifyColumnLine(line, gutter, pageWidth) }));
  if (!tagged.some((t) => t.kind === 'left') || !tagged.some((t) => t.kind === 'right')) {
    return { lines, multiColumn: false };
  }
  let topEnd = 0;
  for (let i = 0; i < tagged.length; i += 1) {
    if (tagged[i]?.kind === 'span') topEnd = i + 1;
    else break;
  }
  let bottomStart = tagged.length;
  for (let i = tagged.length - 1; i >= topEnd; i -= 1) {
    if (tagged[i]?.kind === 'span') bottomStart = i;
    else break;
  }
  const top = tagged.slice(0, topEnd).map((t) => t.line);
  const middle = tagged.slice(topEnd, bottomStart);
  const bottom = tagged.slice(bottomStart).map((t) => t.line);
  const left = middle.filter((t) => t.kind === 'left').map((t) => t.line).sort((a, b) => a.y - b.y);
  const right = middle.filter((t) => t.kind === 'right').map((t) => t.line).sort((a, b) => a.y - b.y);
  const middleSpans = middle.filter((t) => t.kind === 'span').map((t) => t.line).sort((a, b) => a.y - b.y);
  return { lines: [...top, ...left, ...right, ...middleSpans, ...bottom], multiColumn: true };
}

const COMPOUND_PREFIXES = /\b(self|non|well|cross|semi|anti|half|ill|all|ex)-$/i;

function dehyphenateLineJoin(prev: string, next: string): string | undefined {
  if (!/[a-z]-$/.test(prev) || !/^[a-z]/.test(next)) return undefined;
  if (COMPOUND_PREFIXES.test(prev)) return undefined;
  return prev.slice(0, -1);
}

function linePlainText(line: Line): string {
  return line.spans.map((s) => s.span.text).join('').trim();
}

function lineIsMono(line: Line, isMonoFont: (f: string | undefined) => boolean): boolean {
  let monoChars = 0;
  let total = 0;
  for (const { span } of line.spans) {
    const n = span.text.length;
    total += n;
    if (isMonoFont(span.fontFamily)) monoChars += n;
  }
  return total > 0 && monoChars >= total * 0.6;
}

interface ListHit {
  readonly ordered: boolean;
  readonly markerText: string;
  readonly level: number;
}

function detectListLine(line: Line, bodyLeft: number): ListHit | undefined {
  const text = linePlainText(line);
  const bullet = text.match(BULLET_RE);
  if (bullet !== null) {
    const indent = lineBounds(line).x0 - bodyLeft;
    const level = Math.max(0, Math.floor(indent / 18));
    return { ordered: false, markerText: bullet[0] ?? '• ', level };
  }
  const ord = text.match(ORDERED_RE);
  if (ord !== null) {
    const indent = lineBounds(line).x0 - bodyLeft;
    const level = Math.max(0, Math.floor(indent / 18));
    return { ordered: true, markerText: ord[0] ?? '', level };
  }
  return undefined;
}

function paragraphFromLines(
  g: Line[],
  headingOf: (l: Line) => 1 | 2 | 3 | 4 | 5 | 6 | undefined,
  listMeta: ListItemMeta | undefined,
  codeBlock: boolean,
): ParagraphBlock {
  const heading = headingOf(g[0] as Line);
  const children: InlineNode[] = [];
  g.forEach((line, idx) => {
    const runs = lineRuns(line);
    if (idx > 0) {
      const tail = children[children.length - 1];
      const firstNext = runs[0]?.text ?? '';
      if (tail !== undefined && tail.kind === 'text') {
        const joined = dehyphenateLineJoin(tail.text, firstNext);
        if (joined !== undefined) {
          children[children.length - 1] = { ...tail, text: joined };
        } else if (!tail.text.endsWith(' ')) {
          children[children.length - 1] = { ...tail, text: `${tail.text} ` };
        }
      }
    }
    for (const run of runs) {
      const s = run.span;
      children.push({
        kind: 'text',
        text: run.text,
        style: {
          ...(s.fontFamily !== undefined ? { fontFamily: s.fontFamily } : {}),
          fontSizePt: s.fontSizePt,
          ...(s.bold === true ? { bold: true } : {}),
          ...(s.italic === true ? { italic: true } : {}),
          ...(s.color !== undefined && s.color !== '#000000' ? { color: s.color } : {}),
        },
      });
    }
  });
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    ...(heading !== undefined ? { headingLevel: heading } : {}),
    ...(listMeta !== undefined ? { list: listMeta } : {}),
    ...(codeBlock ? { styleId: 'Code' } : {}),
    children,
  };
}

/** Builds paragraph blocks (headings flagged via `headingLevel`) in reading order. */
export function buildBlocks(
  all: readonly InternalSpan[],
  roles: ReadonlyMap<number, string> | undefined,
  options?: BuildBlocksOptions,
): BuildBlocksStats {
  const spans = all.filter((s) => !s.hidden && (s.span.opacity ?? 1) > 0 && s.span.text.trim() !== '');
  if (spans.length === 0) {
    return { blocks: [], multiColumn: false, artifactsFiltered: 0, listsInferred: 0, codeBlocksInferred: 0 };
  }
  const body = bodySize(spans);
  let lines = toLines(spans);
  let artifactsFiltered = 0;
  const pageH = options?.pageHeightPt;
  const artifactKeys = options?.artifactKeys;
  if (pageH !== undefined && artifactKeys !== undefined && artifactKeys.size > 0) {
    const kept: Line[] = [];
    for (const l of lines) {
      const pl: PageLine = { y: l.y, text: linePlainText(l) };
      if (isArtifactLine(pl, pageH, artifactKeys)) artifactsFiltered += 1;
      else kept.push(l);
    }
    lines = kept;
  }
  let multiColumn = false;
  const pageW = options?.pageWidthPt;
  if (pageW !== undefined && pageH !== undefined && lines.length >= 8) {
    const reordered = reorderMultiColumn(lines, pageW, pageH);
    lines = reordered.lines;
    multiColumn = reordered.multiColumn;
  }
  for (const l of lines) {
    for (const s of l.spans) {
      const role = (s.mcid !== undefined ? roles?.get(s.mcid) : undefined) ?? s.tag;
      if (role !== undefined && role !== '' && l.role === undefined) l.role = role;
    }
  }

  const isMono = options?.isMonoFont ?? (() => false);
  const bodyLeft = Math.min(...lines.map((l) => lineBounds(l).x0));

  const headingOf = (l: Line): 1 | 2 | 3 | 4 | 5 | 6 | undefined => {
    const byRole = l.role !== undefined ? HEADING_ROLES[l.role] : undefined;
    if (byRole !== undefined) return byRole;
    if (l.role === 'P' || l.role === 'Span' || l.role === 'L' || l.role === 'LI') return undefined;
    const text = l.spans.map((s) => s.span.text).join('').trim();
    if (text.length > 160 || body <= 0) return undefined;
    const ratio = l.size / body;
    const allBold = l.spans.every((s) => s.span.bold === true);
    if (ratio >= 1.9) return 1;
    if (ratio >= 1.5) return 2;
    if (ratio >= 1.25) return 3;
    if (ratio >= 1.08 && allBold) return 4;
    return undefined;
  };

  let listsInferred = 0;
  let codeBlocksInferred = 0;
  const blocks: BlockNode[] = [];

  const groups: Line[][] = [];
  let cur: Line[] = [];
  let gi = 0;
  while (gi < lines.length) {
    if (lineIsMono(lines[gi] as Line, isMono)) {
      let runLen = 1;
      while (gi + runLen < lines.length && lineIsMono(lines[gi + runLen] as Line, isMono)) runLen += 1;
      if (runLen >= 2) {
        if (cur.length > 0) {
          groups.push(cur);
          cur = [];
        }
        groups.push(lines.slice(gi, gi + runLen));
        gi += runLen;
        continue;
      }
    }
    const line = lines[gi] as Line;
    const prev = cur[cur.length - 1];
    if (prev !== undefined) {
      const gap = line.y - prev.y;
      const hp = headingOf(prev);
      const hc = headingOf(line);
      const sizeJump = Math.abs(line.size - prev.size) > Math.max(1, prev.size * 0.2);
      if (gap > Math.max(prev.size, line.size) * 1.65 || hp !== hc || sizeJump || (hc !== undefined && gap > 0.1)) {
        groups.push(cur);
        cur = [];
      }
    }
    cur.push(line);
    gi += 1;
  }
  if (cur.length > 0) groups.push(cur);

  for (const g of groups) {
    const codeBlock = g.length >= 2 && g.every((l) => lineIsMono(l, isMono));
    if (codeBlock) codeBlocksInferred += 1;
    const listHit = codeBlock ? undefined : detectListLine(g[0] as Line, bodyLeft);
    let listMeta: ListItemMeta | undefined;
    if (listHit !== undefined) {
      listsInferred += 1;
      listMeta = {
        listId: `inferred-list-${listsInferred}`,
        level: listHit.level,
        ordered: listHit.ordered,
        markerText: listHit.markerText.trim(),
      };
    }
    blocks.push(paragraphFromLines(g, headingOf, listMeta, codeBlock));
  }

  return { blocks, multiColumn, artifactsFiltered, listsInferred, codeBlocksInferred };
}