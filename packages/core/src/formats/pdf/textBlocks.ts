/**
 * Reading-order reconstruction: clusters positioned text spans into lines (baseline proximity), lines into paragraphs
 * (vertical gap / style change), and detects headings from `/StructTreeRoot` roles or relative font size and weight.
 */
import type { BlockNode, InlineNode, ParagraphBlock, PdfTextSpan } from '../../ir/types.js';
import type { InternalSpan } from './contentStream.js';

interface Line {
  y: number;
  size: number;
  readonly spans: InternalSpan[];
  role?: string;
}

const HEADING_ROLES: Readonly<Record<string, 1 | 2 | 3 | 4 | 5 | 6>> = {
  Title: 1, H: 1, H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6,
};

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
    // Fragments of a letter-spaced heading are separated by about one tracking step, which is not a word space.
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

const COMPOUND_PREFIXES = /\b(self|non|well|cross|semi|anti|half|ill|all|ex)-$/i;

function dehyphenateLineJoin(prev: string, next: string): string | undefined {
  if (!/[a-z]-$/.test(prev) || !/^[a-z]/.test(next)) return undefined;
  if (COMPOUND_PREFIXES.test(prev)) return undefined;
  return prev.slice(0, -1);
}

/** Builds paragraph blocks (headings flagged via `headingLevel`) in reading order. */
export function buildBlocks(all: readonly InternalSpan[], roles: ReadonlyMap<number, string> | undefined): BlockNode[] {
  const spans = all.filter((s) => !s.hidden && (s.span.opacity ?? 1) > 0 && s.span.text.trim() !== '');
  if (spans.length === 0) return [];
  const body = bodySize(spans);
  const lines = toLines(spans);
  for (const l of lines) {
    for (const s of l.spans) {
      const role = (s.mcid !== undefined ? roles?.get(s.mcid) : undefined) ?? s.tag;
      if (role !== undefined && role !== '' && l.role === undefined) l.role = role;
    }
  }

  const groups: Line[][] = [];
  let cur: Line[] = [];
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
  for (const line of lines) {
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
  }
  if (cur.length > 0) groups.push(cur);

  const blocks: BlockNode[] = [];
  for (const g of groups) {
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
    const para: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      ...(heading !== undefined ? { headingLevel: heading } : {}),
      children,
    };
    blocks.push(para);
  }
  return blocks;
}
