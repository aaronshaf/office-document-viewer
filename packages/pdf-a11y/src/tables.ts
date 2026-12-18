import type {
  PdfA11yBBox,
  PdfA11yBlockNode,
  PdfA11yInlineNode,
  PdfA11yPageInput,
  PdfA11yRuleOrRect,
  PdfA11ySpanInput,
  PdfA11yTableCell,
  PdfA11yTableRow,
} from './types.js';
import { detectVisualRtlOrder, normalizeRtlSpanForPage, restoreEmbeddedLtrRuns } from './scripts.js';

type TableBlockNode = Extract<PdfA11yBlockNode, { readonly kind: 'table' }>;

export interface DetectTablesResult {
  readonly tables: readonly TableBlockNode[];
  readonly consumedSpanIds: ReadonlySet<string>;
}

interface HSegment {
  readonly id: number;
  x0: number;
  x1: number;
  y: number;
  thickness: number;
  doubleRule?: boolean;
}

interface VSegment {
  readonly id: number;
  x: number;
  y0: number;
  y1: number;
  thickness: number;
}

interface ShadedRect {
  readonly bbox: PdfA11yBBox;
}

interface SpanMetrics {
  readonly span: PdfA11ySpanInput;
  readonly text: string;
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly cx: number;
  readonly cy: number;
}

interface VisualLine {
  readonly yPt: number;
  readonly fontSizePt: number;
  readonly bbox: PdfA11yBBox;
  readonly spans: readonly SpanMetrics[];
  readonly text: string;
}

const PUA_RE = /[\uE000-\uF8FF\uFFF0-\uFFFF]|[\u{F0000}-\u{10FFFF}]/gu;
const RTL_CHAR_RE = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LTR_CHAR_RE = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g;
const CJK_CHAR_RE = /[\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g;
const TABLE_CAPTION_RE = /^(?:Table\s*\d+(?:\.\d+)*|表\s*\d+(?:\.\d+)*)(?:[.:：\s]|$)/i;
const TOC_DOT_LEADER_RE = /(?:\.\s*){4,}\d*$/;

function stripPua(text: string): string {
  return text.replace(PUA_RE, '');
}

function getSpanRawText(span: PdfA11ySpanInput, pageIsVisualRtl = false): string {
  if (span.actualText !== undefined && span.actualText.length > 0) return stripPua(span.actualText);
  // No /ActualText: RTL glyphs are in visual order (ISO 32000-1 §14.8.2.3.2) → recover logical order.
  return normalizeRtlSpanForPage(stripPua(span.text), pageIsVisualRtl);
}

function estimateSpanWidth(span: PdfA11ySpanInput, text: string): number {
  if (span.widthPt !== undefined && span.widthPt > 0) {
    return span.widthPt;
  }
  return Math.max(text.length * span.fontSizePt * 0.52, span.fontSizePt * 0.5);
}

function isUsableSpan(span: PdfA11ySpanInput): boolean {
  if (span.hidden === true || span.opacity === 0 || span.isArtifact === true) {
    return false;
  }
  return getSpanRawText(span).trim().length > 0;
}

function toSpanMetrics(span: PdfA11ySpanInput, pageIsVisualRtl = false): SpanMetrics {
  const text = getSpanRawText(span, pageIsVisualRtl);
  const width = estimateSpanWidth(span, text);
  const x0 = span.xPt;
  const x1 = span.xPt + width;
  const y0 = span.yPt - span.fontSizePt * 0.85;
  const y1 = span.yPt + span.fontSizePt * 0.2;
  return {
    span,
    text,
    x0,
    x1,
    y0,
    y1,
    cx: (x0 + x1) * 0.5,
    cy: span.yPt - span.fontSizePt * 0.3,
  };
}

function unionBBox(boxes: readonly PdfA11yBBox[]): PdfA11yBBox {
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
  return { x0, y0, x1, y1 };
}

function isPredominantlyRtl(text: string): boolean {
  const rtlMatches = text.match(RTL_CHAR_RE);
  const ltrMatches = text.match(LTR_CHAR_RE);
  const rtlCount = rtlMatches?.length ?? 0;
  const ltrCount = ltrMatches?.length ?? 0;
  return rtlCount > 0 && rtlCount > ltrCount;
}

function cjkCharRatio(text: string): number {
  const cjk = text.match(CJK_CHAR_RE)?.length ?? 0;
  const letters = text.replace(/\s+/g, '').length;
  if (letters === 0) return 0;
  return cjk / letters;
}

function buildInlineNodes(orderedSpans: readonly SpanMetrics[]): readonly PdfA11yInlineNode[] {
  const nodes: PdfA11yInlineNode[] = [];
  for (let i = 0; i < orderedSpans.length; i++) {
    const item = orderedSpans[i];
    if (!item) continue;
    const raw = item.text.trim();
    if (raw.length === 0) continue;

    let text = raw;
    if (nodes.length > 0 && i > 0) {
      const prev = orderedSpans[i - 1];
      if (prev) {
        const sameBaseline =
          Math.abs(item.span.yPt - prev.span.yPt) <=
          Math.max(1.5, 0.45 * Math.max(item.span.fontSizePt, prev.span.fontSizePt));
        const gap = sameBaseline ? item.x0 - prev.x1 : 999;
        if (!sameBaseline || gap > Math.max(1.0, 0.14 * item.span.fontSizePt)) {
          text = ` ${raw}`;
        }
      }
    }

    const prevNode = nodes[nodes.length - 1];
    if (
      prevNode &&
      prevNode.kind === 'text' &&
      prevNode.bold === item.span.bold &&
      prevNode.italic === item.span.italic &&
      prevNode.mono === item.span.isMono &&
      prevNode.fontSizePt === item.span.fontSizePt &&
      prevNode.fontFamily === item.span.fontFamily &&
      prevNode.color === item.span.color
    ) {
      nodes[nodes.length - 1] = {
        ...prevNode,
        text: prevNode.text + text,
      };
    } else {
      nodes.push({
        kind: 'text',
        text,
        ...(item.span.bold !== undefined ? { bold: item.span.bold } : {}),
        ...(item.span.italic !== undefined ? { italic: item.span.italic } : {}),
        ...(item.span.isMono !== undefined ? { mono: item.span.isMono } : {}),
        fontSizePt: item.span.fontSizePt,
        ...(item.span.fontFamily !== undefined ? { fontFamily: item.span.fontFamily } : {}),
        ...(item.span.color !== undefined ? { color: item.span.color } : {}),
      });
    }
  }
  return nodes;
}

function groupSpansIntoLines(spans: readonly SpanMetrics[], pageRtl = false): VisualLine[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a.span.yPt - b.span.yPt || (pageRtl ? b.x0 - a.x0 : a.x0 - b.x0));
  const groups: SpanMetrics[][] = [];
  for (const s of sorted) {
    const lastGroup = groups[groups.length - 1];
    if (!lastGroup) {
      groups.push([s]);
      continue;
    }
    const anchor = lastGroup[0];
    if (!anchor) {
      groups.push([s]);
      continue;
    }
    const maxFs = Math.max(anchor.span.fontSizePt, s.span.fontSizePt);
    if (Math.abs(s.span.yPt - anchor.span.yPt) <= Math.max(1.5, 0.45 * maxFs)) {
      lastGroup.push(s);
    } else {
      groups.push([s]);
    }
  }

  return groups.map((group) => {
    const ordered = [...group].sort((a, b) => (pageRtl ? b.x0 - a.x0 : a.x0 - b.x0));
    const yPt = ordered.reduce((acc, item) => acc + item.span.yPt, 0) / ordered.length;
    const fontSizePt = ordered.reduce((acc, item) => Math.max(acc, item.span.fontSizePt), 0);
    const bbox = unionBBox(ordered.map((m) => ({ x0: m.x0, y0: m.y0, x1: m.x1, y1: m.y1 })));
    const text = joinLineSpansText(ordered);
    return { yPt, fontSizePt, bbox, spans: ordered, text };
  });
}

function joinLineSpansText(ordered: readonly SpanMetrics[]): string {
  let out = '';
  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i];
    if (!item) continue;
    const raw = item.text.replace(/\s+/g, ' ');
    const chunk = raw.trim();
    if (chunk.length === 0) continue;
    if (out.length === 0) {
      out = chunk;
    } else {
      const prev = ordered[i - 1];
      const prevRaw = prev?.text.replace(/\s+/g, ' ') ?? '';
      const gap = prev === undefined ? 999 : prev.x1 <= item.x0 + 0.5 ? item.x0 - prev.x1 : prev.x0 - item.x1;
      // A space stored on the span is a word break even when a superscript makes the glyphs touch.
      const explicitSpace = raw.startsWith(' ') || prevRaw.endsWith(' ');
      if (explicitSpace || gap > Math.max(1.0, 0.14 * item.span.fontSizePt)) {
        out += ` ${chunk}`;
      } else {
        out += chunk;
      }
    }
  }
  return out;
}

function rawSpanText(span: PdfA11ySpanInput): string {
  if (span.actualText !== undefined && span.actualText.length > 0) return stripPua(span.actualText);
  return stripPua(span.text);
}

/**
 * Rebuild one RTL line from the painted (visual) glyph string, then recover
 * logical order once.
 *
 * Per-span reversal drops spaces that live inside a span and sorts a comma by
 * the host span's left edge, so the comma lands before the line instead of
 * inside it. Overlapping marks are spliced back at their x offset first.
 */
function composeVisualRtlLine(spans: readonly SpanMetrics[]): string {
  interface Raw {
    x0: number;
    x1: number;
    raw: string;
    size: number;
  }
  const items: Raw[] = [];
  for (const s of spans) {
    const raw = rawSpanText(s.span);
    if (raw.trim().length === 0 && raw.length === 0) continue;
    items.push({ x0: s.x0, x1: s.x1, raw, size: s.span.fontSizePt });
  }
  if (items.length === 0) return '';
  const sorted = [...items].sort((a, b) => a.x0 - b.x0 || a.x1 - b.x1);
  const hostOf = new Array<number>(sorted.length).fill(-1);
  for (let i = 0; i < sorted.length; i++) {
    const child = sorted[i];
    if (child === undefined) continue;
    const cx = (child.x0 + child.x1) / 2;
    const childW = child.x1 - child.x0;
    let best = -1;
    let bestW = Infinity;
    for (let h = 0; h < sorted.length; h++) {
      if (h === i) continue;
      const host = sorted[h];
      if (host === undefined) continue;
      const hostW = host.x1 - host.x0;
      if (hostW <= childW + 0.8) continue;
      if (cx <= host.x0 + 0.4 || cx >= host.x1 - 0.4) continue;
      if (hostW < bestW) {
        best = h;
        bestW = hostW;
      }
    }
    hostOf[i] = best;
  }

  const hosts: Raw[] = [];
  for (let h = 0; h < sorted.length; h++) {
    if (hostOf[h] !== -1) continue;
    const host = sorted[h];
    if (host === undefined) continue;
    const children: { idx: number; raw: string }[] = [];
    const chars = Array.from(host.raw);
    const width = Math.max(0.1, host.x1 - host.x0);
    for (let i = 0; i < sorted.length; i++) {
      if (hostOf[i] !== h) continue;
      const child = sorted[i];
      if (child === undefined) continue;
      const markX = (child.x0 + child.x1) / 2;
      // Floor: a mark's center usually sits just inside the following glyph's box.
      let idx = Math.floor(((markX - host.x0) / width) * chars.length);
      if (idx < 0) idx = 0;
      if (idx > chars.length) idx = chars.length;
      // A comma painted in the gap after a word shares that word's advance.
      // Landing on the space itself inserts the mark before it and swaps `, `.
      const mark = child.raw.trim();
      if (mark.length > 0 && mark.length <= 2 && /^[\p{P}\p{S}]+$/u.test(mark)) {
        // The mark belongs in the gap after the visual word, not inside its last letter.
        if (chars[idx] === ' ') idx += 1;
        else if (chars[idx + 1] === ' ') idx += 2;
      }
      children.push({ idx, raw: child.raw });
    }
    children.sort((a, b) => b.idx - a.idx);
    const arr = [...chars];
    for (const child of children) arr.splice(child.idx, 0, ...Array.from(child.raw));
    hosts.push({ x0: host.x0, x1: host.x1, raw: arr.join(''), size: host.size });
  }
  hosts.sort((a, b) => a.x0 - b.x0);

  let visual = '';
  let prev: Raw | undefined;
  for (const host of hosts) {
    if (prev === undefined) {
      visual = host.raw;
    } else {
      const gap = host.x0 - prev.x1;
      const needsSpace = gap > Math.max(1.0, 0.14 * host.size);
      if (needsSpace && !/\s$/.test(visual) && !/^\s/.test(host.raw)) visual += ' ';
      visual += host.raw;
    }
    prev = host;
  }
  return normalizeRtlSpanForPage(visual, true);
}

function composedInline(text: string, spans: readonly SpanMetrics[]): readonly PdfA11yInlineNode[] {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (trimmed.length === 0) return [];
  const first = spans[0]?.span;
  const bold = spans.length > 0 && spans.every((s) => s.span.bold === true);
  const italic = spans.length > 0 && spans.every((s) => s.span.italic === true);
  const mono = spans.length > 0 && spans.every((s) => s.span.isMono === true);
  return [
    {
      kind: 'text',
      text: trimmed,
      ...(bold ? { bold: true } : {}),
      ...(italic ? { italic: true } : {}),
      ...(mono ? { mono: true } : {}),
      ...(first !== undefined ? { fontSizePt: first.fontSizePt } : {}),
      ...(first?.fontFamily !== undefined ? { fontFamily: first.fontFamily } : {}),
      ...(first?.color !== undefined ? { color: first.color } : {}),
    },
  ];
}

function formatCellSpans(
  spans: readonly SpanMetrics[],
  rtl: boolean,
  pageIsVisual = false,
  cellBBox?: PdfA11yBBox,
): { text: string; inlines: readonly PdfA11yInlineNode[] } {
  if (spans.length === 0) {
    return { text: '', inlines: [] };
  }
  const lines = groupSpansIntoLines(spans);
  const visualRtl =
    rtl &&
    pageIsVisual &&
    spans.every((s) => s.span.actualText === undefined || s.span.actualText.length === 0);
  if (visualRtl) {
    const lineTexts: string[] = [];
    for (const line of lines) {
      const lineText = composeVisualRtlLine(line.spans).replace(/\s+/g, ' ').trim();
      if (lineText.length > 0) lineTexts.push(lineText);
    }
    const text = lineTexts.join(' ').replace(/\s+/g, ' ').trim();
    return { text, inlines: composedInline(text, spans) };
  }
  const orderedAll: SpanMetrics[] = [];
  const lineTexts: { text: string; x0: number; x1: number }[] = [];

  for (const line of lines) {
    const lineSpans = rtl
      ? restoreEmbeddedLtrRuns([...line.spans].sort((a, b) => b.x0 - a.x0))
      : line.spans;
    for (const sp of lineSpans) {
      orderedAll.push(sp);
    }
    const lineText = joinLineSpansText(lineSpans);
    if (lineText.length > 0) {
      lineTexts.push({ text: lineText, x0: line.bbox.x0, x1: line.bbox.x1 });
    }
  }

  const edgeX = cellBBox !== undefined ? Math.max(cellBBox.x1, ...lineTexts.map((line) => line.x1)) : undefined;
  return {
    text: joinWrappedLineTexts(lineTexts, edgeX),
    inlines: buildInlineNodes(orderedAll),
  };
}

/**
 * A centered lowercase fragment under a much wider line is a word broken
 * across baselines ("Multilin" / "gual"), not a new word. Similar-width
 * dictionary words keep a space ("winter" / "resistant", "STEM" / "Math").
 * A left-aligned fragment that runs into the cell edge is the same token
 * cut by the column ("Bact" / "erivo", "Y" / "e" / "a" / "r", a DNA line).
 */
function continuesWrappedWord(
  prev: { readonly text: string; readonly x0: number; readonly x1: number },
  next: { readonly text: string; readonly x0: number; readonly x1: number },
  edgeX?: number,
): boolean {
  const prevText = prev.text.trim();
  const nextText = next.text.trim();
  if (prevText.length === 0 || nextText.length === 0) return false;
  if (/[-\u00AD]$/.test(prevText)) return true;
  // A long numeral broken onto the next baseline ("0.000002" / "57") is one token.
  if (/^[\d.,]+$/u.test(prevText) && /^[\d.,]+$/u.test(nextText) && prevText.replace(/[^\d]/g, '').length >= 5) {
    return true;
  }
  // "IQ" / "R" in a column too narrow for the abbreviation.
  if (/^\p{Lu}{1,3}$/u.test(prevText) && /^\p{Lu}$/u.test(nextText) && Math.abs(next.x0 - prev.x0) <= 3.5) {
    return true;
  }
  if (/^\p{Ll}+$/u.test(nextText) && /\p{L}$/u.test(prevText)) {
    const prevW = prev.x1 - prev.x0;
    const nextW = next.x1 - next.x0;
    const prevCx = (prev.x0 + prev.x1) / 2;
    const nextCx = (next.x0 + next.x1) / 2;
    if (prevW > 0 && nextW <= prevW - 8 && Math.abs(prevCx - nextCx) <= 3 && Math.abs(next.x0 - prev.x0) > 2.5) {
      return true;
    }
  }
  if (edgeX === undefined) return false;
  if (/\s/u.test(prevText) || /\s/u.test(nextText)) return false;
  if (!/[\p{L}\p{N}]$/u.test(prevText)) return false;
  const nextIsToken = /^[\p{Ll}\p{N}.,]/u.test(nextText) || /^[\p{Lu}\p{N}]{2,}$/u.test(nextText);
  if (!nextIsToken) return false;
  // "Point" under "Time" is the next word. "UUCA" under "AUGG" is one token.
  if (/^\p{Lu}\p{Ll}/u.test(nextText)) return false;
  const charW = Math.max(2.5, (prev.x1 - prev.x0) / Math.max(1, Array.from(prevText).length));
  const room = edgeX - prev.x1;
  if (!(room <= Math.max(8, charW * 2.15))) return false;
  if (Math.abs(next.x0 - prev.x0) > Math.max(3.5, charW * 0.85)) return false;
  const longToken =
    prevText.length >= 16 &&
    nextText.length >= 16 &&
    /^[\p{L}\p{N}]+$/u.test(prevText) &&
    /^[\p{L}\p{N}]+$/u.test(nextText);
  if (longToken) return true;
  // Two ordinary words of similar length keep the space even in a narrow cell.
  if (prevText.length >= 5 && nextText.length >= 5 && /^\p{Ll}/u.test(nextText)) return false;
  return true;
}

function joinWrappedLineTexts(
  parts: readonly { readonly text: string; readonly x0: number; readonly x1: number }[],
  edgeX?: number,
): string {
  let out = '';
  let prev: { text: string; x0: number; x1: number } | undefined;
  const contentRight = parts.reduce((max, part) => Math.max(max, part.x1), -Infinity);
  const edge = edgeX !== undefined && Number.isFinite(edgeX) ? Math.max(edgeX, contentRight) : contentRight;
  for (const part of parts) {
    const chunk = part.text.trim();
    if (chunk.length === 0) continue;
    if (prev === undefined) {
      out = chunk;
      prev = { text: chunk, x0: part.x0, x1: part.x1 };
      continue;
    }
    if (continuesWrappedWord(prev, { text: chunk, x0: part.x0, x1: part.x1 }, Number.isFinite(edge) ? edge : undefined)) {
      out = out.replace(/[-\u00AD]\s*$/, '') + chunk;
    } else {
      out += ` ${chunk}`;
    }
    prev = { text: chunk, x0: part.x0, x1: part.x1 };
  }
  return out.replace(/\s+/g, ' ').trim();
}

function normalizeGraphics(
  graphics: readonly PdfA11yRuleOrRect[],
  page: PdfA11yPageInput,
): { hSegments: HSegment[]; vSegments: VSegment[]; shadedRects: ShadedRect[] } {
  const hSegments: HSegment[] = [];
  const vSegments: VSegment[] = [];
  const shadedRects: ShadedRect[] = [];
  let nextId = 1;

  for (const g of graphics) {
    const x0 = Math.min(g.bbox.x0, g.bbox.x1);
    const x1 = Math.max(g.bbox.x0, g.bbox.x1);
    const y0 = Math.min(g.bbox.y0, g.bbox.y1);
    const y1 = Math.max(g.bbox.y0, g.bbox.y1);
    const w = x1 - x0;
    const h = y1 - y0;

    if (g.kind === 'h-line') {
      if (w >= 6) {
        hSegments.push({
          id: nextId++,
          x0,
          x1,
          y: (y0 + y1) * 0.5,
          thickness: Math.max(h, g.strokeWidthPt ?? 1),
        });
      }
    } else if (g.kind === 'v-line') {
      if (h >= 6) {
        vSegments.push({
          id: nextId++,
          x: (x0 + x1) * 0.5,
          y0,
          y1,
          thickness: Math.max(w, g.strokeWidthPt ?? 1),
        });
      }
    } else if (g.kind === 'rect') {
      if (h <= 3 && w >= 18) {
        hSegments.push({
          id: nextId++,
          x0,
          x1,
          y: (y0 + y1) * 0.5,
          thickness: Math.max(h, g.strokeWidthPt ?? 1),
        });
      } else if (w <= 3 && h >= 10) {
        vSegments.push({
          id: nextId++,
          x: (x0 + x1) * 0.5,
          y0,
          y1,
          thickness: Math.max(w, g.strokeWidthPt ?? 1),
        });
      } else if (g.shaded || g.filled) {
        shadedRects.push({ bbox: { x0, y0, x1, y1 } });
      } else if ((g.strokeWidthPt ?? 0) > 0 && w > 3 && h > 3 && !(w > page.widthPt * 0.92 && h > page.heightPt * 0.92)) {
        const sw = g.strokeWidthPt ?? 1;
        hSegments.push({ id: nextId++, x0, x1, y: y0, thickness: sw });
        hSegments.push({ id: nextId++, x0, x1, y: y1, thickness: sw });
        vSegments.push({ id: nextId++, x: x0, y0, y1, thickness: sw });
        vSegments.push({ id: nextId++, x: x1, y0, y1, thickness: sw });
      }
    }
  }

  return { hSegments, vSegments, shadedRects };
}

function snapAndMergeHSegments(segments: HSegment[]): HSegment[] {
  if (segments.length === 0) return [];
  const sorted = [...segments].sort((a, b) => a.y - b.y || a.x0 - b.x0);
  const clusters: HSegment[][] = [];
  for (const seg of sorted) {
    const last = clusters[clusters.length - 1];
    if (!last) {
      clusters.push([seg]);
      continue;
    }
    const meanY = last.reduce((sum, s) => sum + s.y, 0) / last.length;
    if (Math.abs(seg.y - meanY) <= 1.5) {
      last.push(seg);
    } else {
      clusters.push([seg]);
    }
  }

  const merged: HSegment[] = [];
  let id = 1;
  for (const cluster of clusters) {
    const snappedY = cluster.reduce((sum, s) => sum + s.y, 0) / cluster.length;
    const byX = [...cluster].sort((a, b) => a.x0 - b.x0);
    let curr: HSegment | null = null;
    for (const s of byX) {
      if (!curr) {
        curr = { id: id++, x0: s.x0, x1: s.x1, y: snappedY, thickness: s.thickness };
      } else if (s.x0 <= curr.x1 + 2.5) {
        curr.x1 = Math.max(curr.x1, s.x1);
        curr.thickness = Math.max(curr.thickness, s.thickness);
      } else {
        merged.push(curr);
        curr = { id: id++, x0: s.x0, x1: s.x1, y: snappedY, thickness: s.thickness };
      }
    }
    if (curr) merged.push(curr);
  }
  return merged;
}

function snapAndMergeVSegments(segments: VSegment[]): VSegment[] {
  if (segments.length === 0) return [];
  const sorted = [...segments].sort((a, b) => a.x - b.x || a.y0 - b.y0);
  const clusters: VSegment[][] = [];
  for (const seg of sorted) {
    const last = clusters[clusters.length - 1];
    if (!last) {
      clusters.push([seg]);
      continue;
    }
    const meanX = last.reduce((sum, s) => sum + s.x, 0) / last.length;
    if (Math.abs(seg.x - meanX) <= 1.5) {
      last.push(seg);
    } else {
      clusters.push([seg]);
    }
  }

  const merged: VSegment[] = [];
  let id = 1;
  for (const cluster of clusters) {
    const snappedX = cluster.reduce((sum, s) => sum + s.x, 0) / cluster.length;
    const byY = [...cluster].sort((a, b) => a.y0 - b.y0);
    let curr: VSegment | null = null;
    for (const s of byY) {
      if (!curr) {
        curr = { id: id++, x: snappedX, y0: s.y0, y1: s.y1, thickness: s.thickness };
      } else if (s.y0 <= curr.y1 + 2.5) {
        curr.y1 = Math.max(curr.y1, s.y1);
        curr.thickness = Math.max(curr.thickness, s.thickness);
      } else {
        merged.push(curr);
        curr = { id: id++, x: snappedX, y0: s.y0, y1: s.y1, thickness: s.thickness };
      }
    }
    if (curr) merged.push(curr);
  }
  return merged;
}

function segmentsIntersect(h: HSegment, v: VSegment, tol = 2): boolean {
  return v.x >= h.x0 - tol && v.x <= h.x1 + tol && h.y >= v.y0 - tol && h.y <= v.y1 + tol;
}

function clusterAxisCoords(values: readonly number[], tolerance = 1.5): number[] {
  if (values.length === 0) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const groups: number[][] = [];
  for (const v of sorted) {
    const last = groups[groups.length - 1];
    if (!last) {
      groups.push([v]);
      continue;
    }
    const mean = last.reduce((a, b) => a + b, 0) / last.length;
    if (Math.abs(v - mean) <= tolerance) {
      last.push(v);
    } else {
      groups.push([v]);
    }
  }
  return groups.map((g) => g.reduce((a, b) => a + b, 0) / g.length);
}

function collapseDoubleBoundaries(
  coords: readonly number[],
  spans: readonly SpanMetrics[],
  axis: 'y' | 'x',
): { coords: number[]; doubleBoundaryIndices: Set<number> } {
  if (coords.length <= 2) {
    return { coords: [...coords], doubleBoundaryIndices: new Set() };
  }
  const result: number[] = [];
  const doubleBoundaryIndices = new Set<number>();

  let i = 0;
  while (i < coords.length) {
    const c0 = coords[i];
    if (c0 === undefined) break;
    if (i + 1 < coords.length) {
      const c1 = coords[i + 1];
      if (c1 !== undefined && c1 - c0 <= 5.5) {
        const hasSpanBetween = spans.some((s) =>
          axis === 'y' ? s.cy > c0 + 0.5 && s.cy < c1 - 0.5 : s.cx > c0 + 0.5 && s.cx < c1 - 0.5,
        );
        if (!hasSpanBetween) {
          doubleBoundaryIndices.add(result.length);
          result.push((c0 + c1) * 0.5);
          i += 2;
          continue;
        }
      }
    }
    result.push(c0);
    i += 1;
  }

  return { coords: result, doubleBoundaryIndices };
}

function overlapLength(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

function shadedRowWidth(rowBBox: PdfA11yBBox, shadedRects: readonly ShadedRect[]): number {
  const rowH = Math.max(1, rowBBox.y1 - rowBBox.y0);
  const intervals: { x0: number; x1: number }[] = [];
  for (const rect of shadedRects) {
    const oy = overlapLength(rowBBox.y0, rowBBox.y1, rect.bbox.y0, rect.bbox.y1);
    if (oy < rowH * 0.5) continue;
    const x0 = Math.max(rowBBox.x0, rect.bbox.x0);
    const x1 = Math.min(rowBBox.x1, rect.bbox.x1);
    if (x1 > x0) intervals.push({ x0, x1 });
  }
  intervals.sort((a, b) => a.x0 - b.x0);
  let covered = 0;
  let start = -Infinity;
  let end = -Infinity;
  for (const span of intervals) {
    if (span.x0 > end) {
      if (end > start) covered += end - start;
      start = span.x0;
      end = span.x1;
    } else if (span.x1 > end) {
      end = span.x1;
    }
  }
  if (end > start) covered += end - start;
  return covered;
}

function isRowShaded(
  rowBBox: PdfA11yBBox,
  nextRowBBox: PdfA11yBBox | undefined,
  shadedRects: readonly ShadedRect[],
): boolean {
  const rowW = Math.max(1, rowBBox.x1 - rowBBox.x0);
  if (shadedRowWidth(rowBBox, shadedRects) < rowW * 0.45) return false;
  // A fill on every row is a cell background, not a header band.
  if (nextRowBBox !== undefined) {
    const nextW = Math.max(1, nextRowBBox.x1 - nextRowBBox.x0);
    if (shadedRowWidth(nextRowBBox, shadedRects) >= nextW * 0.45) return false;
  }
  return true;
}

function pairTableCaption(
  tableBBox: PdfA11yBBox,
  allLines: readonly VisualLine[],
  consumedSpanIds: Set<string>,
): { caption?: string; captionSpanIds: readonly string[] } {
  let bestAbove: VisualLine | undefined;
  let bestAboveDist = Infinity;
  let bestBelow: VisualLine | undefined;
  let bestBelowDist = Infinity;

  for (const line of allLines) {
    if (line.spans.some((s) => consumedSpanIds.has(s.span.id))) continue;
    const text = line.text.trim();
    if (!TABLE_CAPTION_RE.test(text)) continue;

    const hOverlap = overlapLength(tableBBox.x0 - 40, tableBBox.x1 + 40, line.bbox.x0, line.bbox.x1);
    if (hOverlap <= 0) continue;

    if (line.bbox.y1 <= tableBBox.y0 + 3) {
      const dist = Math.max(0, tableBBox.y0 - line.bbox.y1);
      if (dist <= 36 && dist < bestAboveDist) {
        const hasBlocker = allLines.some(
          (other) =>
            other !== line &&
            !other.spans.some((s) => consumedSpanIds.has(s.span.id)) &&
            other.bbox.y0 >= line.bbox.y1 - 1 &&
            other.bbox.y1 <= tableBBox.y0 + 1 &&
            overlapLength(tableBBox.x0, tableBBox.x1, other.bbox.x0, other.bbox.x1) > 0,
        );
        if (!hasBlocker) {
          bestAbove = line;
          bestAboveDist = dist;
        }
      }
    } else if (line.bbox.y0 >= tableBBox.y1 - 3) {
      const dist = Math.max(0, line.bbox.y0 - tableBBox.y1);
      if (dist <= 36 && dist < bestBelowDist) {
        const hasBlocker = allLines.some(
          (other) =>
            other !== line &&
            !other.spans.some((s) => consumedSpanIds.has(s.span.id)) &&
            other.bbox.y0 >= tableBBox.y1 - 1 &&
            other.bbox.y1 <= line.bbox.y0 + 1 &&
            overlapLength(tableBBox.x0, tableBBox.x1, other.bbox.x0, other.bbox.x1) > 0,
        );
        if (!hasBlocker) {
          bestBelow = line;
          bestBelowDist = dist;
        }
      }
    }
  }

  const chosen = bestAbove ?? bestBelow;
  if (!chosen) return { captionSpanIds: [] };
  return {
    caption: chosen.text.trim(),
    captionSpanIds: chosen.spans.map((s) => s.span.id),
  };
}

function finalizeRowsWithHeaderAndRtl(
  rawRows: { cells: { spans: SpanMetrics[]; bbox: PdfA11yBBox; colSpan?: number; rowSpan?: number }[] }[],
  rtl: boolean,
  row0IsHeader: boolean,
  pageIsVisual = false,
): PdfA11yTableRow[] {
  return rawRows.map((rawRow, rowIdx) => {
    const isHeaderRow = rowIdx === 0 && row0IsHeader;
    const formattedCells: PdfA11yTableCell[] = rawRow.cells.map((rawCell) => {
      const { text, inlines } = formatCellSpans(rawCell.spans, rtl, pageIsVisual, rawCell.bbox);
      return {
        text,
        inlines,
        isHeader: isHeaderRow,
        ...(isHeaderRow ? { scope: 'col' as const } : {}),
        ...(rawCell.colSpan !== undefined && rawCell.colSpan > 1 ? { colSpan: rawCell.colSpan } : {}),
        ...(rawCell.rowSpan !== undefined && rawCell.rowSpan > 1 ? { rowSpan: rawCell.rowSpan } : {}),
        bbox: rawCell.bbox,
      };
    });
    if (rtl) {
      formattedCells.reverse();
    }
    return {
      cells: formattedCells,
      isHeaderRow,
    };
  });
}

/**
 * A bold or shaded first row is a column header only when its labels are not
 * repeated verbatim down the column. A repeated stub (`שלום רב,` on every
 * row) is body text, and marking it a header flips every adjacency flag.
 */
function firstRowRepeatsDown(
  rawRows: readonly { cells: readonly { spans: readonly SpanMetrics[] }[] }[],
): boolean {
  const row0 = rawRows[0];
  if (row0 === undefined || rawRows.length < 2) return false;
  let nonEmpty = 0;
  let repeated = 0;
  for (let c = 0; c < row0.cells.length; c++) {
    const text = row0.cells[c]?.spans.map((s) => s.text.trim()).join(' ').replace(/\s+/g, ' ').trim() ?? '';
    if (text === '') continue;
    nonEmpty++;
    for (let r = 1; r < rawRows.length; r++) {
      const below = rawRows[r]?.cells[c]?.spans.map((s) => s.text.trim()).join(' ').replace(/\s+/g, ' ').trim() ?? '';
      if (below === text) {
        repeated++;
        break;
      }
    }
  }
  return nonEmpty > 0 && repeated / nonEmpty >= 0.5;
}

function rowAllNonEmptyCellsBold(cells: readonly { spans: readonly SpanMetrics[] }[]): boolean {
  let nonEmpty = 0;
  for (const cell of cells) {
    if (cell.spans.length === 0) continue;
    nonEmpty++;
    if (!cell.spans.every((s) => s.span.bold === true)) {
      return false;
    }
  }
  return nonEmpty > 0;
}

/**
 * Bold down the first column is a row-stub style (a label like "FIELD"), not
 * evidence that the top row is a column header.
 */
function firstColumnBodyIsBoldStub(
  rawRows: readonly { cells: readonly { spans: readonly SpanMetrics[] }[] }[],
): boolean {
  let body = 0;
  let bold = 0;
  for (let r = 1; r < rawRows.length; r++) {
    const cell = rawRows[r]?.cells[0];
    if (cell === undefined || cell.spans.length === 0) continue;
    body++;
    if (cell.spans.every((s) => s.span.bold === true)) bold++;
  }
  return body >= 1 && bold / body >= 0.75;
}

function gridIsProseFrame(
  rows: readonly { cells: readonly { spans: readonly { text: string }[] }[] }[],
): boolean {
  const texts: string[] = [];
  for (const row of rows) {
    for (const cell of row.cells) {
      const text = cell.spans
        .map((s) => s.text.trim())
        .filter((part) => part.length > 0)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text.length > 0) texts.push(text);
    }
  }
  if (texts.length < 3) return false;
  const prose = texts.filter((text) => {
    const words = text.split(' ').filter((word) => word.length > 0);
    if (words.length >= 6) return true;
    if (words.length >= 4 && text.length >= 40) return true;
    const letters = text.replace(/\s+/g, '');
    return letters.length >= 20 && cjkCharRatio(text) >= 0.45;
  }).length;
  return prose / texts.length >= 0.5;
}

/** Fraction of columns whose first-span x0 stays within 5pt across ≥3 populated rows. */
function columnStartStability(run: readonly VisualLine[], colBounds: readonly number[]): number {
  const numCols = colBounds.length - 1;
  if (numCols < 2 || run.length < 3) return 0;
  let stable = 0;
  let checks = 0;
  for (let c = 0; c < numCols; c++) {
    const cx0 = colBounds[c] ?? 0;
    const cx1 = colBounds[c + 1] ?? cx0;
    const xs: number[] = [];
    for (const line of run) {
      const cellSpans = line.spans.filter((s) => s.cx >= cx0 && s.cx < cx1);
      if (cellSpans.length === 0) continue;
      xs.push(Math.min(...cellSpans.map((s) => s.x0)));
    }
    if (xs.length < 3) continue;
    checks++;
    const mean = xs.reduce((acc, x) => acc + x, 0) / xs.length;
    const dev = Math.sqrt(xs.reduce((acc, x) => acc + (x - mean) ** 2, 0) / xs.length);
    if (dev <= 5) stable++;
  }
  return checks > 0 ? stable / checks : 0;
}

/**
 * Two full-height prose columns: each side has long, sentence-shaped lines
 * for most of the page — not a grid of short cells.
 */
function looksLikeFullHeightTwoColumnProse(
  run: readonly VisualLine[],
  page: PdfA11yPageInput,
  colBounds: readonly number[],
): boolean {
  if (colBounds.length !== 3 || run.length < 4 || !(page.heightPt > 0)) return false;
  const y0 = Math.min(...run.map((line) => line.bbox.y0));
  const y1 = Math.max(...run.map((line) => line.bbox.y1));
  if (y1 - y0 < 0.42 * page.heightPt) return false;

  let filled = 0;
  let sentenceLike = 0;
  for (const line of run) {
    for (let c = 0; c < 2; c++) {
      const cx0 = colBounds[c] ?? 0;
      const cx1 = colBounds[c + 1] ?? cx0;
      const text = line.spans
        .filter((s) => s.cx >= cx0 && s.cx < cx1)
        .map((s) => s.text.trim())
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text.length === 0) continue;
      filled++;
      const words = text.split(/\s+/).filter((w) => w.length > 0);
      if (words.length >= 7 || /[.!?][)"']?\s*$/.test(text) || (words.length >= 5 && text.includes(', '))) {
        sentenceLike++;
      }
    }
  }
  return filled >= 6 && sentenceLike / filled >= 0.55;
}

type RawGridRow = {
  cells: { spans: SpanMetrics[]; bbox: PdfA11yBBox; colSpan?: number; rowSpan?: number }[];
};

/** Collapse consecutive empty buckets absorbed by a wide cell (borderless colspan). */
function applyColSpansToRawRows(rawRows: readonly RawGridRow[]): void {
  for (const row of rawRows) {
    const collapsed: RawGridRow['cells'] = [];
    let c = 0;
    while (c < row.cells.length) {
      const cell = row.cells[c]!;
      if (cell.spans.length === 0) {
        c++;
        continue;
      }
      let colSpan = 1;
      while (c + colSpan < row.cells.length) {
        const slot = row.cells[c + colSpan]!;
        if (slot.spans.length > 0) break;
        if (cell.bbox.x1 < slot.bbox.x1 - 8) break;
        colSpan++;
      }
      if (colSpan > 1) cell.colSpan = colSpan;
      collapsed.push(cell);
      c += colSpan;
    }
    row.cells.length = 0;
    row.cells.push(...collapsed);
  }
  for (const row of rawRows) {
    const nonEmpty = row.cells.filter((cell) => cell.spans.length > 0);
    if (nonEmpty.length !== 1 || nonEmpty[0]!.colSpan !== undefined) continue;
    const only = nonEmpty[0]!;
    const start = row.cells.indexOf(only);
    let colSpan = 1;
    for (let c = start + 1; c < row.cells.length; c++) {
      if (row.cells[c]!.spans.length > 0) break;
      colSpan++;
    }
    if (colSpan > 1) {
      only.colSpan = colSpan;
      const kept: RawGridRow['cells'] = [];
      let skip = 0;
      for (const cell of row.cells) {
        if (skip > 0) {
          skip--;
          continue;
        }
        if (cell === only && colSpan > 1) skip = colSpan - 1;
        kept.push(cell);
      }
      row.cells.length = 0;
      row.cells.push(...kept);
    }
  }
}

function tableLogicalColumnCount(table: TableBlockNode): number {
  let max = 0;
  for (const row of table.rows) {
    let cols = 0;
    for (const cell of row.cells) cols += Math.max(1, cell.colSpan ?? 1);
    max = Math.max(max, cols);
  }
  return max;
}

function normalizeTableRowTexts(row: PdfA11yTableRow): string[] {
  return row.cells
    .map((cell) => cell.text.replace(/\s+/g, ' ').trim().toLowerCase())
    .filter((text) => text.length > 0);
}

function repeatedHeaderRow(a: PdfA11yTableRow, b: PdfA11yTableRow): boolean {
  const ta = normalizeTableRowTexts(a);
  const tb = normalizeTableRowTexts(b);
  if (ta.length < 2 || ta.length !== tb.length) return false;
  let hits = 0;
  for (let i = 0; i < ta.length; i++) {
    if (ta[i] === tb[i]) hits++;
  }
  return hits / ta.length >= 0.85;
}

function tableXAlignmentSimilar(a: PdfA11yBBox, b: PdfA11yBBox, tolerancePt = 16): boolean {
  return Math.abs(a.x0 - b.x0) <= tolerancePt && Math.abs(a.x1 - b.x1) <= tolerancePt;
}

/**
 * Join tables split across a page break when column geometry matches and the
 * next page repeats (or continues) the same header band.
 */
export function stitchCrossPageTables(
  pages: readonly PdfA11yPageInput[],
  pageTables: TableBlockNode[][],
): void {
  for (let p = 0; p + 1 < pages.length && p + 1 < pageTables.length; p++) {
    const tailPage = pages[p]!;
    const headPage = pages[p + 1]!;
    const tailList = pageTables[p];
    const headList = pageTables[p + 1];
    if (tailList === undefined || headList === undefined || tailList.length === 0 || headList.length === 0) {
      continue;
    }

    const tail = tailList[tailList.length - 1]!;
    const head = headList[0]!;
    if (!tableXAlignmentSimilar(tail.provenance.bbox, head.provenance.bbox)) continue;
    if (tableLogicalColumnCount(tail) !== tableLogicalColumnCount(head)) continue;

    const tailNearBottom =
      tail.provenance.bbox.y1 >= tailPage.heightPt * 0.58 ||
      tail.provenance.bbox.y1 >= tailPage.heightPt - Math.max(64, tailPage.heightPt * 0.1);
    const headNearTop =
      head.provenance.bbox.y0 <= headPage.heightPt * 0.32 ||
      head.provenance.bbox.y0 <= Math.max(64, headPage.heightPt * 0.1);
    let skipHead = 0;
    const tailHeader = tail.rows[0];
    const headHeader = head.rows[0];
    if (tailHeader !== undefined && headHeader !== undefined && repeatedHeaderRow(tailHeader, headHeader)) {
      skipHead = 1;
    }
    if (skipHead === 0 && (!tailNearBottom || !headNearTop)) continue;

    const mergedRows = [...tail.rows, ...head.rows.slice(skipHead)];
    if (mergedRows.length <= tail.rows.length) continue;

    const mergedBBox = unionBBox([tail.provenance.bbox, head.provenance.bbox]);
    const spanIds = [...new Set([...tail.provenance.spanIds, ...head.provenance.spanIds])];
    tailList[tailList.length - 1] = {
      ...tail,
      rows: mergedRows,
      provenance: {
        ...tail.provenance,
        bbox: mergedBBox,
        spanIds,
        rule: `${tail.provenance.rule}+cross-page`,
      },
    };
    headList.shift();
  }
}

function detectVectorGridTables(
  page: PdfA11yPageInput,
  hSegments: readonly HSegment[],
  vSegments: readonly VSegment[],
  shadedRects: readonly ShadedRect[],
  allSpans: readonly SpanMetrics[],
  allLines: readonly VisualLine[],
  consumedSpanIds: Set<string>,
  consumedHSegmentIds: Set<number>,
  pageIsVisual = false,
): TableBlockNode[] {
  const tables: TableBlockNode[] = [];
  if (hSegments.length < 2 || vSegments.length < 2) return tables;

  // Build connected components between hSegments and vSegments
  const hAdj: number[][] = hSegments.map(() => []);
  const vAdj: number[][] = vSegments.map(() => []);

  for (let hi = 0; hi < hSegments.length; hi++) {
    const h = hSegments[hi];
    if (!h) continue;
    for (let vi = 0; vi < vSegments.length; vi++) {
      const v = vSegments[vi];
      if (!v) continue;
      if (segmentsIntersect(h, v, 2)) {
        hAdj[hi]?.push(vi);
        vAdj[vi]?.push(hi);
      }
    }
  }

  const visitedH = new Set<number>();
  const visitedV = new Set<number>();

  for (let startH = 0; startH < hSegments.length; startH++) {
    if (visitedH.has(startH)) continue;
    if ((hAdj[startH]?.length ?? 0) === 0) continue;

    const compH: HSegment[] = [];
    const compV: VSegment[] = [];
    const queue: Array<{ type: 'h' | 'v'; idx: number }> = [{ type: 'h', idx: startH }];
    visitedH.add(startH);

    while (queue.length > 0) {
      const node = queue.shift();
      if (!node) break;
      if (node.type === 'h') {
        const seg = hSegments[node.idx];
        if (seg) compH.push(seg);
        for (const vi of hAdj[node.idx] ?? []) {
          if (!visitedV.has(vi)) {
            visitedV.add(vi);
            queue.push({ type: 'v', idx: vi });
          }
        }
      } else {
        const seg = vSegments[node.idx];
        if (seg) compV.push(seg);
        for (const hi of vAdj[node.idx] ?? []) {
          if (!visitedH.has(hi)) {
            visitedH.add(hi);
            queue.push({ type: 'h', idx: hi });
          }
        }
      }
    }

    if (compH.length < 2 || compV.length < 2) continue;

    const minHx0 = Math.min(...compH.map((s) => s.x0));
    const maxHx1 = Math.max(...compH.map((s) => s.x1));
    const minVy0 = Math.min(...compV.map((s) => s.y0));
    const maxVy1 = Math.max(...compV.map((s) => s.y1));

    const rawYCoords = clusterAxisCoords(compH.map((s) => s.y), 1.5);
    const rawXCoords = clusterAxisCoords(compV.map((s) => s.x), 1.5);

    if (rawYCoords[0] !== undefined && minVy0 < rawYCoords[0] - 4) {
      rawYCoords.unshift(minVy0);
    }
    const lastRawY = rawYCoords[rawYCoords.length - 1];
    if (lastRawY !== undefined && maxVy1 > lastRawY + 4) {
      rawYCoords.push(maxVy1);
    }

    if (rawXCoords[0] !== undefined && minHx0 < rawXCoords[0] - 4) {
      rawXCoords.unshift(minHx0);
    }
    const lastRawX = rawXCoords[rawXCoords.length - 1];
    if (lastRawX !== undefined && maxHx1 > lastRawX + 4) {
      rawXCoords.push(maxHx1);
    }

    const compBBox: PdfA11yBBox = {
      x0: rawXCoords[0] ?? minHx0,
      y0: rawYCoords[0] ?? minVy0,
      x1: rawXCoords[rawXCoords.length - 1] ?? maxHx1,
      y1: rawYCoords[rawYCoords.length - 1] ?? maxVy1,
    };

    const compSpans = allSpans.filter(
      (s) =>
        !consumedSpanIds.has(s.span.id) &&
        s.cx >= compBBox.x0 - 2 &&
        s.cx <= compBBox.x1 + 2 &&
        s.cy >= compBBox.y0 - 2 &&
        s.cy <= compBBox.y1 + 2,
    );

    if (compSpans.length === 0) continue;

    const { coords: yCoords, doubleBoundaryIndices: doubleYBoundaries } = collapseDoubleBoundaries(
      rawYCoords,
      compSpans,
      'y',
    );
    const { coords: xCoords } = collapseDoubleBoundaries(rawXCoords, compSpans, 'x');

    const numRows = yCoords.length - 1;
    const numCols = xCoords.length - 1;
    if (numRows < 2 || numCols < 2) continue;

    const hasVEdgeBetween = (r: number, cBoundary: number): boolean => {
      const x = xCoords[cBoundary];
      const yTop = yCoords[r];
      const yBot = yCoords[r + 1];
      if (x === undefined || yTop === undefined || yBot === undefined) return true;
      const cellH = Math.max(1, yBot - yTop);
      return compV.some(
        (v) => Math.abs(v.x - x) <= 2.5 && overlapLength(yTop, yBot, v.y0, v.y1) >= cellH * 0.55,
      );
    };

    const hasHEdgeBetween = (rBoundary: number, c: number): boolean => {
      const y = yCoords[rBoundary];
      const xLeft = xCoords[c];
      const xRight = xCoords[c + 1];
      if (y === undefined || xLeft === undefined || xRight === undefined) return true;
      const cellW = Math.max(1, xRight - xLeft);
      return compH.some(
        (h) => Math.abs(h.y - y) <= 4.0 && overlapLength(xLeft, xRight, h.x0, h.x1) >= cellW * 0.55,
      );
    };

    // Require at least one internal vertical edge across the grid (otherwise it's an outer-box + horizontal-rule table).
    let hasInternalVEdge = false;
    for (let r = 0; r < numRows && !hasInternalVEdge; r++) {
      for (let c = 1; c < numCols; c++) {
        if (hasVEdgeBetween(r, c)) {
          hasInternalVEdge = true;
          break;
        }
      }
    }
    const tableRtlEarly = isPredominantlyRtl(compSpans.map((s) => s.text).join(' '));
    const compLines = groupSpansIntoLines(compSpans, pageIsVisual);
    const textColStable = columnStartStability(compLines, xCoords);
    const borderlessTextGridCandidate =
      !hasInternalVEdge && numCols >= 3 && numRows >= 3 && textColStable >= 0.7;
    if (
      !hasInternalVEdge &&
      !(tableRtlEarly && numCols >= 3 && numRows >= 3) &&
      !borderlessTextGridCandidate
    ) {
      continue;
    }

    const covered: boolean[][] = Array.from({ length: numRows }, () =>
      Array.from({ length: numCols }, () => false),
    );
    const rawGridRows: {
      cells: { spans: SpanMetrics[]; bbox: PdfA11yBBox; colSpan?: number; rowSpan?: number }[];
    }[] = [];

    for (let r = 0; r < numRows; r++) {
      const rowCells: { spans: SpanMetrics[]; bbox: PdfA11yBBox; colSpan?: number; rowSpan?: number }[] = [];
      for (let c = 0; c < numCols; c++) {
        if (covered[r]?.[c]) continue;

        let colSpan = 1;
        while (c + colSpan < numCols && !hasVEdgeBetween(r, c + colSpan)) {
          if (covered[r]?.[c + colSpan]) break;
          colSpan++;
        }

        let rowSpan = 1;
        while (r + rowSpan < numRows) {
          let canMergeDown = true;
          for (let k = c; k < c + colSpan; k++) {
            if (covered[r + rowSpan]?.[k] || hasHEdgeBetween(r + rowSpan, k)) {
              canMergeDown = false;
              break;
            }
          }
          for (let k = c + 1; k < c + colSpan; k++) {
            if (hasVEdgeBetween(r + rowSpan, k)) {
              canMergeDown = false;
              break;
            }
          }
          if (!canMergeDown) break;
          rowSpan++;
        }

        for (let rr = r; rr < r + rowSpan; rr++) {
          for (let cc = c; cc < c + colSpan; cc++) {
            const rowFlags = covered[rr];
            if (rowFlags) rowFlags[cc] = true;
          }
        }

        const cellBBox: PdfA11yBBox = {
          x0: xCoords[c] ?? 0,
          y0: yCoords[r] ?? 0,
          x1: xCoords[c + colSpan] ?? 0,
          y1: yCoords[r + rowSpan] ?? 0,
        };

        const cellSpans = compSpans.filter(
          (s) =>
            s.cx >= cellBBox.x0 - 1.5 &&
            s.cx <= cellBBox.x1 + 1.5 &&
            s.cy >= cellBBox.y0 - 1.5 &&
            s.cy <= cellBBox.y1 + 1.5,
        );

        rowCells.push({
          spans: cellSpans,
          bbox: cellBBox,
          ...(colSpan > 1 ? { colSpan } : {}),
          ...(rowSpan > 1 ? { rowSpan } : {}),
        });
      }
      rawGridRows.push({ cells: rowCells });
    }

    const nonEmptyCells = rawGridRows.reduce(
      (sum, row) => sum + row.cells.filter((cell) => cell.spans.length > 0).length,
      0,
    );
    if (nonEmptyCells < 2) continue;

    // Header row criteria
    const row0 = rawGridRows[0];
    const row0BBox: PdfA11yBBox = {
      x0: compBBox.x0,
      y0: yCoords[0] ?? compBBox.y0,
      x1: compBBox.x1,
      y1: yCoords[1] ?? compBBox.y1,
    };
    const row1BBox: PdfA11yBBox = {
      x0: compBBox.x0,
      y0: yCoords[1] ?? compBBox.y0,
      x1: compBBox.x1,
      y1: yCoords[2] ?? compBBox.y1,
    };

    const row0Bold =
      row0 !== undefined &&
      rowAllNonEmptyCellsBold(row0.cells) &&
      !firstColumnBodyIsBoldStub(rawGridRows);
    const row0Shaded = isRowShaded(row0BBox, row1BBox, shadedRects);
    const y1Boundary = yCoords[1] ?? compBBox.y0;
    const row0DoubleRule = doubleYBoundaries.has(1);

    const otherHThicknesses = compH
      .filter((h) => Math.abs(h.y - y1Boundary) > 4.0)
      .map((h) => h.thickness)
      .sort((a, b) => a - b);
    const medianOtherThickness =
      otherHThicknesses.length > 0
        ? (otherHThicknesses[Math.floor(otherHThicknesses.length / 2)] ?? 1)
        : 1;
    const row0BoundarySegs = compH.filter((h) => Math.abs(h.y - y1Boundary) <= 4.0);
    const maxRow0RuleThickness =
      row0BoundarySegs.length > 0 ? Math.max(...row0BoundarySegs.map((h) => h.thickness)) : 0;
    const row0ThickerRule =
      row0BoundarySegs.length > 0 &&
      otherHThicknesses.length > 0 &&
      maxRow0RuleThickness >= Math.max(medianOtherThickness * 1.4, medianOtherThickness + 0.6);

    const row0IsHeader =
      (row0Bold || row0Shaded || row0DoubleRule || row0ThickerRule) && !firstRowRepeatsDown(rawGridRows);

  // A bordered text frame (a callout or two-column prose box) has sentence-length
  // cells and no header. Real grids have short cells or a header row.
    if (!row0IsHeader && gridIsProseFrame(rawGridRows)) continue;
    if (borderlessTextGridCandidate && gridIsProseFrame(rawGridRows)) continue;

    const combinedText = compSpans.map((s) => s.text).join(' ');
    const rtl = isPredominantlyRtl(combinedText);
    const rows = finalizeRowsWithHeaderAndRtl(rawGridRows, rtl, row0IsHeader, pageIsVisual);

    for (const s of compSpans) {
      consumedSpanIds.add(s.span.id);
    }
    for (const h of compH) {
      consumedHSegmentIds.add(h.id);
    }

    const { caption, captionSpanIds } = pairTableCaption(compBBox, allLines, consumedSpanIds);
    for (const id of captionSpanIds) {
      consumedSpanIds.add(id);
    }

    const spanIds = [...compSpans.map((s) => s.span.id), ...captionSpanIds];
    const confidence = row0IsHeader && hasInternalVEdge ? 0.96 : 0.94;

    tables.push({
      kind: 'table',
      rows,
      ...(caption !== undefined ? { caption } : {}),
      ...(rtl ? { dir: 'rtl' as const } : {}),
      provenance: {
        source: 'inferred',
        confidence,
        rule: 'vector-grid-table',
        pageNumber: page.pageNumber,
        bbox: compBBox,
        spanIds,
      },
    });
  }

  return tables;
}

function findWhitespaceValleys(lines: readonly VisualLine[], x0: number, x1: number): number[] {
  if (lines.length === 0 || x1 <= x0) return [];
  const totalW = Math.ceil(x1 - x0);
  if (totalW <= 10) return [];

  // Bucket occupancy at 1pt resolution across all lines in the candidate table
  const counts = new Int32Array(totalW);
  for (const line of lines) {
    const lineCovered = new Uint8Array(totalW);
    for (const s of line.spans) {
      const sx0 = Math.max(0, Math.floor(s.x0 - x0));
      const sx1 = Math.min(totalW - 1, Math.ceil(s.x1 - x0));
      for (let px = sx0; px <= sx1; px++) {
        lineCovered[px] = 1;
      }
    }
    for (let px = 0; px < totalW; px++) {
      if (lineCovered[px] === 1) {
        counts[px] = (counts[px] ?? 0) + 1;
      }
    }
  }

  // Trim outer margins so leading/trailing whitespace isn't treated as an internal valley
  let firstContent = 0;
  while (firstContent < totalW && (counts[firstContent] ?? 0) === 0) firstContent++;
  let lastContent = totalW - 1;
  while (lastContent > firstContent && (counts[lastContent] ?? 0) === 0) lastContent--;

  const valleys: number[] = [];
  let px = firstContent;
  while (px <= lastContent) {
    if ((counts[px] ?? 0) === 0) {
      const start = px;
      while (px <= lastContent && (counts[px] ?? 0) === 0) px++;
      const width = px - start;
      if (width >= 4) {
        valleys.push(x0 + start + width * 0.5);
      }
    } else {
      px++;
    }
  }
  return valleys;
}

function wrapBaselineGap(dy: number, fontSizePt: number): boolean {
  const fs = Math.max(fontSizePt, 6);
  // Tighter than single-line row pitch, so adjacent records stay apart.
  // A wrapped fragment inside one cell is closer than that pitch.
  return dy <= Math.max(0.95 * fs, 7);
}

/** Lines closer than a wrapped-cell leading belong to one table row. */
function clusterLinesIntoRowGroups(lines: readonly VisualLine[]): VisualLine[][] {
  if (lines.length === 0) return [];
  const sorted = [...lines].sort((a, b) => a.yPt - b.yPt);
  const groups: VisualLine[][] = [[sorted[0]!]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    const fs = Math.max(prev.fontSizePt, cur.fontSizePt);
    const last = groups[groups.length - 1]!;
    if (wrapBaselineGap(cur.yPt - prev.yPt, fs)) last.push(cur);
    else groups.push([cur]);
  }
  return groups;
}

/**
 * Split a stack of aligned rules where the gap jumps well past the row pitch.
 * A running header rule or the next table must not be glued on.
 * Gaps that are the only samples stay together up to ~46pt so a normal
 * booktabs body band (top / mid / bottom) is not torn apart.
 */
function splitRulesByPitch(rules: readonly HSegment[]): HSegment[][] {
  if (rules.length === 0) return [];
  const gaps: number[] = [];
  for (let i = 1; i < rules.length; i++) {
    const prev = rules[i - 1];
    const cur = rules[i];
    if (prev && cur) gaps.push(cur.y - prev.y);
  }
  const tight = gaps.filter((g) => g <= 46);
  const pitch = tight.length > 0 ? Math.min(...tight) : 16;
  const limit = tight.length > 0 ? Math.max(50, pitch * 2.6) : 46;
  const clusters: HSegment[][] = [[rules[0]!]];
  for (let i = 1; i < rules.length; i++) {
    const prev = rules[i - 1]!;
    const cur = rules[i]!;
    const last = clusters[clusters.length - 1]!;
    if (cur.y - prev.y > limit) clusters.push([cur]);
    else last.push(cur);
  }
  return clusters;
}

function groupAlignedRules(rules: readonly HSegment[]): HSegment[][] {
  const used = new Set<number>();
  const groups: HSegment[][] = [];
  for (let i = 0; i < rules.length; i++) {
    const first = rules[i];
    if (!first || used.has(first.id)) continue;
    const group: HSegment[] = [first];
    used.add(first.id);
    for (let j = i + 1; j < rules.length; j++) {
      const cand = rules[j];
      if (!cand || used.has(cand.id)) continue;
      if (Math.abs(cand.x0 - first.x0) <= 14 && Math.abs(cand.x1 - first.x1) <= 14) {
        group.push(cand);
        used.add(cand.id);
      }
    }
    groups.push(group);
  }
  return groups;
}

type RuleRawRow = { cells: { spans: SpanMetrics[]; bbox: PdfA11yBBox }[] };

function spansBetweenY(
  spans: readonly SpanMetrics[],
  consumed: ReadonlySet<string>,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): SpanMetrics[] {
  if (y1 < y0) return [];
  return spans.filter(
    (s) =>
      !consumed.has(s.span.id) &&
      s.cx >= x0 &&
      s.cx <= x1 &&
      s.span.yPt >= y0 &&
      s.span.yPt <= y1,
  );
}

function filledCellCount(row: RuleRawRow): number {
  return row.cells.filter((c) => c.spans.some((s) => s.text.trim().length > 0)).length;
}

function bucketLineGroup(lines: readonly VisualLine[], bounds: readonly number[]): RuleRawRow {
  const spans = lines.flatMap((line) => [...line.spans]);
  const y0 = Math.min(...lines.map((line) => line.bbox.y0));
  const y1 = Math.max(...lines.map((line) => line.bbox.y1));
  const cells = bounds.slice(0, -1).map((cx0, c) => {
    const cx1 = bounds[c + 1] ?? cx0;
    const last = c === bounds.length - 2;
    const cellSpans = spans.filter((s) => s.cx >= cx0 - 0.75 && (last ? s.cx <= cx1 + 0.75 : s.cx < cx1));
    return { spans: cellSpans, bbox: { x0: cx0, y0, x1: cx1, y1 } };
  });
  return { cells };
}

function columnBoundsForLines(lines: readonly VisualLine[], x0: number, x1: number): number[] | null {
  if (lines.length === 0) return null;
  const valleys = findWhitespaceValleys(lines, x0, x1);
  if (valleys.length < 1) return null;
  return [x0, ...valleys, x1];
}

function closestLineOnSide(
  lines: readonly VisualLine[],
  ruleY: number,
  side: 'above' | 'below',
  maxDist: number,
): VisualLine | undefined {
  let best: VisualLine | undefined;
  let bestDy = Infinity;
  for (const line of lines) {
    const dy = side === 'above' ? ruleY - line.yPt : line.yPt - ruleY;
    if (dy < 0.8 || dy > maxDist) continue;
    if (dy < bestDy) {
      best = line;
      bestDy = dy;
    }
  }
  return best;
}

function expandWrapGroup(
  seed: VisualLine,
  pool: readonly VisualLine[],
  ruleY: number,
  side: 'above' | 'below',
  maxDist: number,
): VisualLine[] {
  const group = [seed];
  for (let guard = 0; guard < pool.length; guard++) {
    let added = false;
    for (const line of pool) {
      if (group.includes(line)) continue;
      const dyRule = side === 'above' ? ruleY - line.yPt : line.yPt - ruleY;
      if (dyRule < 0.8 || dyRule > maxDist) continue;
      const fs = Math.max(seed.fontSizePt, line.fontSizePt);
      if (group.some((member) => wrapBaselineGap(Math.abs(line.yPt - member.yPt), fs))) {
        group.push(line);
        added = true;
      }
    }
    if (!added) break;
  }
  return group.sort((a, b) => a.yPt - b.yPt);
}

function detectBooktabsTables(
  page: PdfA11yPageInput,
  hSegments: readonly HSegment[],
  allSpans: readonly SpanMetrics[],
  allLines: readonly VisualLine[],
  consumedSpanIds: Set<string>,
  consumedHSegmentIds: Set<number>,
  pageIsVisual = false,
): TableBlockNode[] {
  const tables: TableBlockNode[] = [];
  const remainingH = hSegments
    .filter((h) => !consumedHSegmentIds.has(h.id) && h.x1 - h.x0 >= 60)
    .sort((a, b) => a.y - b.y);
  if (remainingH.length < 2) return tables;

  for (const aligned of groupAlignedRules(remainingH)) {
    for (const cluster of splitRulesByPitch(aligned)) {
      if (cluster.length < 2) continue;
      const built = buildRuleClusterTable(
        page,
        cluster,
        allSpans,
        allLines,
        consumedSpanIds,
        pageIsVisual,
      );
      if (built === null) continue;
      for (const rule of cluster) consumedHSegmentIds.add(rule.id);
      for (const id of built.extraConsumed) consumedSpanIds.add(id);
      tables.push(built.table);
    }
  }

  return tables;
}

function buildRuleClusterTable(
  page: PdfA11yPageInput,
  cluster: readonly HSegment[],
  allSpans: readonly SpanMetrics[],
  allLines: readonly VisualLine[],
  consumedSpanIds: ReadonlySet<string>,
  pageIsVisual: boolean,
): { table: TableBlockNode; extraConsumed: string[] } | null {
  const top = cluster[0];
  const bottom = cluster[cluster.length - 1];
  if (!top || !bottom) return null;
  const x0 = Math.min(...cluster.map((rule) => rule.x0)) - 4;
  const x1 = Math.max(...cluster.map((rule) => rule.x1)) + 4;
  const gaps: number[] = [];
  for (let i = 1; i < cluster.length; i++) {
    const prev = cluster[i - 1];
    const cur = cluster[i];
    if (prev && cur) gaps.push(cur.y - prev.y);
  }
  const pitch = gaps.length > 0 ? Math.min(...gaps) : 16;
  const maxFlank = Math.max(12, pitch * 0.9);

  const bandGroups: VisualLine[][] = [];
  for (let i = 0; i + 1 < cluster.length; i++) {
    const rule = cluster[i];
    const next = cluster[i + 1];
    if (!rule || !next) continue;
    const bandSpans = spansBetweenY(allSpans, consumedSpanIds, x0 - 4, x1 + 4, rule.y + 0.7, next.y - 0.7);
    bandGroups.push(...clusterLinesIntoRowGroups(groupSpansIntoLines(bandSpans)));
  }
  const multiRowBand = (() => {
    const perBand: number[] = [];
    for (let i = 0; i + 1 < cluster.length; i++) {
      const rule = cluster[i];
      const next = cluster[i + 1];
      if (!rule || !next) continue;
      const bandSpans = spansBetweenY(allSpans, consumedSpanIds, x0 - 4, x1 + 4, rule.y + 0.7, next.y - 0.7);
      perBand.push(clusterLinesIntoRowGroups(groupSpansIntoLines(bandSpans)).length);
    }
    return perBand.some((count) => count >= 2);
  })();

  // Pattern A: a booktabs header band plus several data lines before the next rule
  // (top rule, midrule, bottom rule). Pattern B: one text line between each rule,
  // with the header sitting just above the first rule and sometimes a last row
  // just below the final rule (LibreOffice row separators).
  const flankPool = (y0: number, y1: number): VisualLine[] =>
    groupSpansIntoLines(spansBetweenY(allSpans, consumedSpanIds, x0 - 4, x1 + 4, y0, y1));

  let rowLineGroups: VisualLine[][] = [];
  let headerFromFlank = false;
  let belowGroup: VisualLine[] = [];
  if (!multiRowBand) {
    const abovePool = flankPool(top.y - maxFlank - 1, top.y - 0.6);
    const aboveSeed = closestLineOnSide(abovePool, top.y, 'above', maxFlank);
    const aboveRaw = aboveSeed ? expandWrapGroup(aboveSeed, abovePool, top.y, 'above', maxFlank) : [];
    const above = aboveRaw.some((line) => TOC_DOT_LEADER_RE.test(line.text.trim())) ? [] : aboveRaw;
    const belowPool = flankPool(bottom.y + 0.6, bottom.y + maxFlank + 1);
    const belowSeed = closestLineOnSide(belowPool, bottom.y, 'below', maxFlank);
    const belowRaw = belowSeed ? expandWrapGroup(belowSeed, belowPool, bottom.y, 'below', maxFlank) : [];
    belowGroup = belowRaw.some((line) => TOC_DOT_LEADER_RE.test(line.text.trim())) ? [] : belowRaw;
    rowLineGroups = [...(above.length > 0 ? [above] : []), ...bandGroups];
    headerFromFlank = above.length > 0;
  } else {
    const inner = spansBetweenY(allSpans, consumedSpanIds, x0 - 4, x1 + 4, top.y + 0.6, bottom.y - 0.6);
    rowLineGroups = clusterLinesIntoRowGroups(groupSpansIntoLines(inner));
  }

  rowLineGroups = rowLineGroups.filter((group) => group.length > 0);
  if (rowLineGroups.length + (belowGroup.length > 0 ? 1 : 0) < 2) return null;

  const interiorLines = (headerFromFlank ? rowLineGroups.slice(1) : rowLineGroups).flat();
  const bounds =
    columnBoundsForLines(interiorLines, x0, x1) ??
    columnBoundsForLines([...rowLineGroups.flat(), ...belowGroup], x0, x1);
  if (bounds === null || bounds.length < 3) return null;
  // Two rules and only two columns is a list broken by a pair of rules, not a grid.
  if (!multiRowBand && cluster.length < 3 && bounds.length < 4) return null;

  let rawRows: RuleRawRow[] = rowLineGroups.map((group) => bucketLineGroup(group, bounds));
  if (headerFromFlank && filledCellCount(rawRows[0]!) < 2) {
    rawRows = rawRows.slice(1);
    rowLineGroups = rowLineGroups.slice(1);
    headerFromFlank = false;
  }
  if (belowGroup.length > 0) {
    const belowRow = bucketLineGroup(belowGroup, bounds);
    if (filledCellCount(belowRow) >= 2) rawRows.push(belowRow);
  }
  if (rawRows.filter((row) => filledCellCount(row) >= 2).length < 2) return null;
  if (gridIsProseFrame(rawRows)) return null;

  const mid = cluster[1];
  // Two rules plus a line above is a label/value block whose first line is often
  // bold without being a header row. Three or more rules are a real row grid.
  let row0IsHeader = headerFromFlank && cluster.length >= 3;
  if (!row0IsHeader && !headerFromFlank && !multiRowBand) {
    const row0 = rawRows[0];
    row0IsHeader =
      row0 !== undefined && rowAllNonEmptyCellsBold(row0.cells) && !firstColumnBodyIsBoldStub(rawRows);
  }
  if (!row0IsHeader && multiRowBand && mid !== undefined && cluster.length >= 3) {
    const firstLines = rowLineGroups[0] ?? [];
    const laterBody = rowLineGroups.slice(1).some((group) => group.some((line) => line.yPt > mid.y + 0.5));
    row0IsHeader = firstLines.length > 0 && firstLines.every((line) => line.yPt < mid.y - 0.4) && laterBody;
  }
  if (!row0IsHeader && multiRowBand) {
    const row0 = rawRows[0];
    row0IsHeader =
      row0 !== undefined && rowAllNonEmptyCellsBold(row0.cells) && !firstColumnBodyIsBoldStub(rawRows);
  }

  const tableSpans = rawRows.flatMap((row) => row.cells.flatMap((cell) => cell.spans));
  if (tableSpans.length < 4) return null;
  const rtl = isPredominantlyRtl(tableSpans.map((s) => s.text).join(' '));
  const rows = finalizeRowsWithHeaderAndRtl(rawRows, rtl, row0IsHeader, pageIsVisual);
  const yValues = [
    top.y,
    bottom.y,
    ...rawRows.flatMap((row) => row.cells.flatMap((cell) => [cell.bbox.y0, cell.bbox.y1])),
  ];
  const tableBBox: PdfA11yBBox = {
    x0,
    y0: Math.min(...yValues),
    x1,
    y1: Math.max(...yValues),
  };
  const consumedNow = new Set(consumedSpanIds);
  for (const span of tableSpans) consumedNow.add(span.span.id);
  const { caption, captionSpanIds } = pairTableCaption(tableBBox, allLines, consumedNow);
  return {
    extraConsumed: [...tableSpans.map((span) => span.span.id), ...captionSpanIds],
    table: {
      kind: 'table',
      rows,
      ...(caption !== undefined ? { caption } : {}),
      ...(rtl ? { dir: 'rtl' as const } : {}),
      provenance: {
        source: 'inferred',
        confidence: 0.88,
        rule: 'booktabs-table',
        pageNumber: page.pageNumber,
        bbox: tableBBox,
        spanIds: [...tableSpans.map((span) => span.span.id), ...captionSpanIds],
      },
    },
  };
}

interface LineSegment {
  readonly spans: readonly SpanMetrics[];
  readonly text: string;
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
}

function parseTabColumns(text: string): string[] {
  return text.split('\t').map((part) => part.replace(/\s+/g, ' ').trim()).filter((part) => part.length > 0);
}

function lineTabPlainText(line: VisualLine): string {
  return line.spans.map((span) => span.span.text).join('');
}

function lineHasTabField(line: VisualLine): boolean {
  return lineTabPlainText(line).includes('\t');
}

/**
 * LibreOffice often emits table rows as one span with literal tab separators.
 * Rebuild those lines with stable synthetic column boxes shared across the run.
 */
function expandTabularLineRun(run: readonly VisualLine[]): VisualLine[] | null {
  if (run.length < 3 || !run.every(lineHasTabField)) return null;
  const colCount = Math.max(...run.map((line) => parseTabColumns(lineTabPlainText(line)).length));
  if (colCount < 2) return null;
  const anchor = run[0]?.spans[0];
  if (anchor === undefined) return null;
  const gap = Math.max(10, anchor.span.fontSizePt * 1.2);
  const width = Math.max(anchor.x1 - anchor.x0, anchor.span.widthPt ?? 0, colCount * 24);
  const innerW = Math.max(1, width - gap * (colCount - 1));
  const slotW = innerW / colCount;
  const colX0 = Array.from({ length: colCount }, (_, c) => anchor.x0 + c * (slotW + gap));

  return run.map((line) => {
    const cols = parseTabColumns(lineTabPlainText(line));
    const host = line.spans[0] ?? anchor;
    const spans = cols.map((text, c) => {
      const x0 = colX0[c] ?? host.x0;
      const x1 = x0 + slotW;
      return {
        ...host,
        text,
        x0,
        x1,
        cx: (x0 + x1) * 0.5,
        span: { ...host.span, text },
      };
    });
    const bbox = unionBBox(spans.map((m) => ({ x0: m.x0, y0: m.y0, x1: m.x1, y1: m.y1 })));
    return { ...line, spans, bbox, text: joinLineSpansText(spans) };
  });
}

function expandTabDelimitedRuns(lines: readonly VisualLine[]): VisualLine[] {
  if (lines.length === 0) return [];
  const out: VisualLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!lineHasTabField(lines[i]!)) {
      out.push(lines[i]!);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && lineHasTabField(lines[j]!)) {
      const prev = lines[j - 1]!;
      const cur = lines[j]!;
      const dy = cur.yPt - prev.yPt;
      if (dy > Math.max(34, 2.8 * prev.fontSizePt)) break;
      j++;
    }
    const expanded = expandTabularLineRun(lines.slice(i, j));
    if (expanded !== null) out.push(...expanded);
    else for (let k = i; k < j; k++) out.push(lines[k]!);
    i = j;
  }
  return out;
}

function splitLineIntoSegments(line: VisualLine, pageRtl = false): LineSegment[] {
  const ordered = pageRtl ? [...line.spans].sort((a, b) => b.x0 - a.x0) : line.spans;
  if (ordered.length === 0) return [];
  const groups: SpanMetrics[][] = [];
  for (const s of ordered) {
    const last = groups[groups.length - 1];
    if (!last) {
      groups.push([s]);
      continue;
    }
    const prev = last[last.length - 1];
    if (!prev) {
      last.push(s);
      continue;
    }
    const maxFs = Math.max(prev.span.fontSizePt, s.span.fontSizePt);
    const gap = pageRtl ? prev.x0 - s.x1 : s.x0 - prev.x1;
    if (gap >= Math.max(12, 1.8 * maxFs)) {
      groups.push([s]);
    } else {
      last.push(s);
    }
  }

  return groups.map((grp) => {
    const bbox = unionBBox(grp.map((m) => ({ x0: m.x0, y0: m.y0, x1: m.x1, y1: m.y1 })));
    return {
      spans: grp,
      text: joinLineSpansText(grp),
      x0: bbox.x0,
      x1: bbox.x1,
      y0: bbox.y0,
      y1: bbox.y1,
    };
  });
}

interface ColAnchor {
  x0Sum: number;
  x1Sum: number;
  count: number;
  x0Mean: number;
  x1Mean: number;
}

function isNumericToken(text: string): boolean {
  return /^[$€£¥+\-−]?\d[\d,.%]*$/.test(text.trim());
}

function clusterColumnAnchors(linesSegments: readonly LineSegment[][]): number[] {
  const anchors: ColAnchor[] = [];
  const allSegs: LineSegment[] = [];
  for (const segs of linesSegments) {
    for (const seg of segs) allSegs.push(seg);
  }
  allSegs.sort((a, b) => a.x0 - b.x0);

  for (const seg of allSegs) {
    let matched: ColAnchor | undefined;
    for (const a of anchors) {
      if (Math.abs(seg.x0 - a.x0Mean) <= 4) {
        matched = a;
        break;
      }
      if (isNumericToken(seg.text) && Math.abs(seg.x1 - a.x1Mean) <= 4) {
        matched = a;
        break;
      }
    }
    if (matched) {
      matched.x0Sum += seg.x0;
      matched.x1Sum += seg.x1;
      matched.count += 1;
      matched.x0Mean = matched.x0Sum / matched.count;
      matched.x1Mean = matched.x1Sum / matched.count;
    } else {
      anchors.push({
        x0Sum: seg.x0,
        x1Sum: seg.x1,
        count: 1,
        x0Mean: seg.x0,
        x1Mean: seg.x1,
      });
    }
  }

  // A checkbox label and the digit under it often disagree by ~8–10pt.
  // Fold those into one column, then keep anchors backed by >= 2 rows.
  const sortedAnchors = [...anchors].sort((a, b) => a.x0Mean - b.x0Mean);
  const merged: ColAnchor[] = [];
  for (const anchor of sortedAnchors) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && anchor.x0Mean - prev.x0Mean <= 10) {
      prev.x0Sum += anchor.x0Sum;
      prev.x1Sum += anchor.x1Sum;
      prev.count += anchor.count;
      prev.x0Mean = prev.x0Sum / prev.count;
      prev.x1Mean = prev.x1Sum / prev.count;
    } else {
      merged.push({ ...anchor });
    }
  }
  return merged
    .filter((a) => a.count >= 2)
    .map((a) => a.x0Mean);
}

function detectTabDelimitedTables(
  page: PdfA11yPageInput,
  allLines: readonly VisualLine[],
  consumedSpanIds: Set<string>,
  pageRtl: boolean,
): TableBlockNode[] {
  const tables: TableBlockNode[] = [];
  const rawFree = allLines.filter((line) =>
    line.spans.some((span) => !consumedSpanIds.has(span.span.id)),
  );
  let i = 0;
  while (i < rawFree.length) {
    if (!lineHasTabField(rawFree[i]!)) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < rawFree.length && lineHasTabField(rawFree[j]!)) {
      const prev = rawFree[j - 1]!;
      const cur = rawFree[j]!;
      const dy = cur.yPt - prev.yPt;
      if (dy > Math.max(34, 2.8 * prev.fontSizePt)) break;
      j++;
    }
    const expanded = expandTabularLineRun(rawFree.slice(i, j));
    i = j;
    if (expanded === null || expanded.length < 3) continue;

    const colCount = Math.max(...expanded.map((line) => line.spans.length));
    if (colCount < 2) continue;
    const rawRows: RawGridRow[] = expanded.map((line) => ({
      cells: line.spans.map((piece) => ({
        spans: [piece],
        bbox: { x0: piece.x0, y0: piece.y0, x1: piece.x1, y1: piece.y1 },
      })),
    }));
    if (looksLikeMarginToc(rawRows, page) || looksLikeDefinitionList(rawRows)) continue;

    const row0 = rawRows[0];
    const row0Bold =
      row0 !== undefined &&
      rowAllNonEmptyCellsBold(row0.cells) &&
      !firstColumnBodyIsBoldStub(rawRows) &&
      !firstRowRepeatsDown(rawRows);
    const tableSpans = rawRows.flatMap((row) => row.cells.flatMap((cell) => cell.spans));
    const rtl = isPredominantlyRtl(tableSpans.map((span) => span.text).join(' '));
    const rows = finalizeRowsWithHeaderAndRtl(rawRows, rtl, row0Bold, pageRtl);
    for (const span of tableSpans) consumedSpanIds.add(span.span.id);
    const tableBBox = unionBBox(expanded.map((line) => line.bbox));
  const { caption, captionSpanIds } = pairTableCaption(tableBBox, allLines, consumedSpanIds);
    for (const id of captionSpanIds) consumedSpanIds.add(id);
    tables.push({
      kind: 'table',
      rows,
      ...(caption !== undefined ? { caption } : {}),
      ...(rtl ? { dir: 'rtl' as const } : {}),
      provenance: {
        source: 'inferred',
        confidence: 0.86,
        rule: 'tab-delimited-table',
        pageNumber: page.pageNumber,
        bbox: tableBBox,
        spanIds: [...tableSpans.map((span) => span.span.id), ...captionSpanIds],
      },
    });
  }
  return tables;
}

function detectValleyGridTables(
  page: PdfA11yPageInput,
  allLines: readonly VisualLine[],
  consumedSpanIds: Set<string>,
  pageRtl: boolean,
): TableBlockNode[] {
  const tables: TableBlockNode[] = [];
  const freeLines = expandTabDelimitedRuns(
    allLines.filter((l) => l.spans.some((s) => !consumedSpanIds.has(s.span.id))),
  );
  if (freeLines.length < 3) return tables;

  let i = 0;
  while (i < freeLines.length) {
    let j = i;
    while (j + 1 < freeLines.length) {
      const a = freeLines[j] as VisualLine;
      const b = freeLines[j + 1] as VisualLine;
      const dy = b.yPt - a.yPt;
      const maxGap = Math.max(28, 2.2 * a.fontSizePt);
      if (dy > maxGap) break;
      if (TOC_DOT_LEADER_RE.test(b.text.trim()) || TOC_DOT_LEADER_RE.test(a.text.trim())) break;
      j++;
    }
    const run = freeLines.slice(i, j + 1);
    i = j + 1;
    if (run.length < 3) continue;

    const tx0 = Math.min(...run.map((l) => l.bbox.x0));
    const tx1 = Math.max(...run.map((l) => l.bbox.x1));
    if ((tx1 - tx0) / page.widthPt < 0.32) continue;

    const valleys = findWhitespaceValleys(run, tx0 - 4, tx1 + 4);
    if (valleys.length < 1) continue;

    const colBounds = [tx0 - 4, ...valleys, tx1 + 4];
    const numCols = colBounds.length - 1;
    if (numCols < 2) continue;

    let populatedRows = 0;
    let totalChars = 0;
    let nonEmptyCells = 0;
    for (const line of run) {
      let cols = 0;
      for (let c = 0; c < numCols; c++) {
        const cx0 = colBounds[c] ?? tx0;
        const cx1 = colBounds[c + 1] ?? tx1;
        const cellSpans = line.spans.filter(
          (s) => !consumedSpanIds.has(s.span.id) && s.cx >= cx0 && s.cx < cx1,
        );
        const t = cellSpans.map((s) => s.text.trim()).join(' ').trim();
        if (t.length > 0) {
          cols++;
          totalChars += t.length;
          nonEmptyCells++;
        }
      }
      if (cols >= 2) populatedRows++;
    }
    const gutterStability = columnStartStability(run, colBounds);
    const populatedEnough =
      populatedRows >= 3 || (populatedRows >= 2 && numCols >= 3 && gutterStability >= 0.75);
    if (!populatedEnough) continue;

    const avgChars = nonEmptyCells > 0 ? totalChars / nonEmptyCells : 0;
    const runText = run.flatMap((l) => l.spans).map((s) => s.text).join('');
    const cjkHeavy = cjkCharRatio(runText) >= 0.15;
    const borderlessTableLike =
      (cjkHeavy && avgChars <= 52) ||
      (gutterStability >= 0.65 && avgChars <= 38 && populatedEnough);
    if (!borderlessTableLike) continue;
    if (avgChars > 52) continue;
    if (!cjkHeavy && numCols === 2 && avgChars > 32) continue;
    if (looksLikeFullHeightTwoColumnProse(run, page, colBounds)) continue;

    const rawRows: RawGridRow[] = run.map((line) => {
      const cells = Array.from({ length: numCols }, (_, c) => {
        const cx0 = colBounds[c] ?? tx0;
        const cx1 = colBounds[c + 1] ?? tx1;
        const cellSpans = line.spans.filter(
          (s) => !consumedSpanIds.has(s.span.id) && s.cx >= cx0 && s.cx < cx1,
        );
        return {
          spans: cellSpans,
          bbox: {
            x0: cx0,
            y0: line.bbox.y0,
            x1: cx1,
            y1: line.bbox.y1,
          },
        };
      });
      return { cells };
    });

    if (gridIsProseFrame(rawRows)) continue;
    if (looksLikeMarginToc(rawRows, page)) continue;
    if (looksLikeDefinitionList(rawRows)) continue;
    applyColSpansToRawRows(rawRows);

    const tableSpans = rawRows.flatMap((r) => r.cells.flatMap((c) => c.spans));
    if (tableSpans.length < 6) continue;

    const tableBBox = unionBBox(run.map((l) => l.bbox));
    const row0 = rawRows[0];
    const row0Bold =
      row0 !== undefined &&
      rowAllNonEmptyCellsBold(row0.cells) &&
      !firstColumnBodyIsBoldStub(rawRows) &&
      !firstRowRepeatsDown(rawRows);
    const rtl = isPredominantlyRtl(tableSpans.map((s) => s.text).join(' '));
    const rows = finalizeRowsWithHeaderAndRtl(rawRows, rtl, row0Bold, pageRtl);

    for (const s of tableSpans) consumedSpanIds.add(s.span.id);
    const { caption, captionSpanIds } = pairTableCaption(tableBBox, allLines, consumedSpanIds);
    for (const id of captionSpanIds) consumedSpanIds.add(id);

    tables.push({
      kind: 'table',
      rows,
      ...(caption !== undefined ? { caption } : {}),
      ...(rtl ? { dir: 'rtl' as const } : {}),
      provenance: {
        source: 'inferred',
        confidence: gutterStability >= 0.8 ? 0.84 : 0.82,
        rule: 'valley-grid-table',
        pageNumber: page.pageNumber,
        bbox: tableBBox,
        spanIds: [...tableSpans.map((s) => s.span.id), ...captionSpanIds],
      },
    });
  }

  return tables;
}

/** Number of anchor clusters when anchors closer than `mergeWithin` pt (paragraph indents) are merged. */
function countDistinctColumnAnchors(anchors: readonly number[], mergeWithin: number): number {
  return midpointsOfDistinctColumns(anchors, mergeWithin).length + 1;
}

/** Midpoints between consecutive merged anchor clusters (the gutters between real columns). */
function midpointsOfDistinctColumns(anchors: readonly number[], mergeWithin: number): number[] {
  const sorted = [...anchors].sort((a, b) => a - b);
  const clusters: number[][] = [];
  for (const a of sorted) {
    const last = clusters[clusters.length - 1];
    if (last !== undefined && a - (last[last.length - 1] as number) < mergeWithin) last.push(a);
    else clusters.push([a]);
  }
  const mids: number[] = [];
  for (let i = 0; i + 1 < clusters.length; i++) {
    const left = clusters[i] as number[];
    const right = clusters[i + 1] as number[];
    mids.push(((left[left.length - 1] as number) + (right[0] as number)) / 2);
  }
  return mids;
}

function detectAlignedColumnTables(
  page: PdfA11yPageInput,
  bodySizePt: number,
  allSpans: readonly SpanMetrics[],
  allLines: readonly VisualLine[],
  consumedSpanIds: Set<string>,
  pageRtl = false,
): TableBlockNode[] {
  const tables: TableBlockNode[] = [];
  const remainingSpans = allSpans.filter((s) => !consumedSpanIds.has(s.span.id));
  const lines = expandTabDelimitedRuns(groupSpansIntoLines(remainingSpans, pageRtl));
  if (lines.length < 3) return tables;

  const lineEntries = lines.map((line) => ({
    line,
    segments: splitLineIntoSegments(line, pageRtl),
  }));

  let idx = 0;
  while (idx < lineEntries.length) {
    const entry = lineEntries[idx];
    if (!entry || entry.segments.length < 2 || TABLE_CAPTION_RE.test(entry.line.text.trim())) {
      idx++;
      continue;
    }

    // Collect contiguous run of multi-segment lines with consistent vertical spacing
    const run: typeof lineEntries = [entry];
    let j = idx + 1;
    while (j < lineEntries.length) {
      const prev = lineEntries[j - 1];
      const curr = lineEntries[j];
      if (!prev || !curr) break;
      if (TABLE_CAPTION_RE.test(curr.line.text.trim())) break;
      const dy = curr.line.yPt - prev.line.yPt;
      const maxGap = Math.max(32, 3.0 * Math.max(bodySizePt, curr.line.fontSizePt));
      if (dy > maxGap) break;
      if (curr.segments.length < 2) {
        const only = curr.segments[0];
        const fs = Math.max(prev.line.fontSizePt, curr.line.fontSizePt);
        const runX0 = Math.min(...run.flatMap((row) => row.segments.map((seg) => seg.x0)));
        const runX1 = Math.max(...run.flatMap((row) => row.segments.map((seg) => seg.x1)));
        const fragW = only !== undefined ? only.x1 - only.x0 : 0;
        // A full-measure prose line is not a wrapped cell fragment.
        const fragment = fragW > 0 && fragW <= Math.max(1, runX1 - runX0) * 0.62;
        const aligned =
          only !== undefined &&
          fragment &&
          wrapBaselineGap(dy, fs) &&
          run.some((row) =>
            row.segments.some(
              (seg) => Math.abs(seg.x0 - only.x0) <= 8 || (only.x0 >= seg.x0 - 1 && only.x0 <= seg.x1 - 4),
            ),
          );
        if (!aligned) break;
      }
      run.push(curr);
      j++;
    }

    if (run.length >= 3) {
      // Check TOC dot-leader guard
      const hasDotLeader = run.some(
        (r) =>
          TOC_DOT_LEADER_RE.test(r.line.text.trim()) ||
          r.segments.some((seg) => TOC_DOT_LEADER_RE.test(seg.text.trim())),
      );

      if (!hasDotLeader) {
        const anchors = clusterColumnAnchors(run.map((r) => r.segments));
        if (anchors.length >= 2) {
          // Verify each row aligns cleanly to anchors and check anti-2-col-prose guard
          const colCount = anchors.length;
          const colBoundaries = anchors.map((anchor, cIdx) => {
            if (cIdx === 0) return -Infinity;
            const prevAnchor = anchors[cIdx - 1] ?? anchor;
            return (prevAnchor + anchor) * 0.5;
          });

          const rowGroups: (typeof run)[] = [];
          for (const line of run) {
            const prevLine = rowGroups[rowGroups.length - 1]?.at(-1);
            const fs = Math.max(line.line.fontSizePt, prevLine?.line.fontSizePt ?? 0);
            const last = rowGroups[rowGroups.length - 1];
            if (
              prevLine !== undefined &&
              last !== undefined &&
              wrapBaselineGap(line.line.yPt - prevLine.line.yPt, fs)
            ) {
              last.push(line);
            } else {
              rowGroups.push([line]);
            }
          }

          const rawRows = rowGroups.map((group) => {
            const buckets: LineSegment[][] = Array.from({ length: colCount }, () => []);
            for (const r of group) {
              for (const seg of r.segments) {
              let bestCol = 0;
              let bestDist = Infinity;
              for (let c = 0; c < colCount; c++) {
                const anchor = anchors[c] ?? 0;
                const d = Math.abs(seg.x0 - anchor);
                if (d < bestDist) {
                  bestDist = d;
                  bestCol = c;
                }
              }
              if (bestDist > 4) {
                // Fallback to boundary partition if numeric/right-aligned
                for (let c = colCount - 1; c >= 0; c--) {
                  const bound = colBoundaries[c] ?? -Infinity;
                  if (seg.x0 >= bound) {
                    bestCol = c;
                    break;
                  }
                }
              }
              buckets[bestCol]?.push(seg);
              }
            }

            const anchorLine = group[0]?.line;
            const cells = buckets.map((segList) => {
              const cellSpans = segList.flatMap((s) => s.spans);
              const cellBBox =
                segList.length > 0
                  ? unionBBox(segList.map((s) => ({ x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 })))
                  : {
                      x0: anchorLine?.bbox.x0 ?? 0,
                      y0: anchorLine?.bbox.y0 ?? 0,
                      x1: anchorLine?.bbox.x0 ?? 0,
                      y1: anchorLine?.bbox.y1 ?? 0,
                    };
              return { spans: cellSpans, bbox: cellBBox };
            });

            return { cells };
          });

          applyColSpansToRawRows(rawRows);

          const tableLeft = Math.min(...run.map((r) => r.line.bbox.x0));
          const tableRight = Math.max(...run.map((r) => r.line.bbox.x1));
          const gutterBounds: number[] = [tableLeft];
          for (let c = 0; c + 1 < anchors.length; c++) {
            gutterBounds.push((anchors[c]! + anchors[c + 1]!) / 2);
          }
          gutterBounds.push(tableRight);
          const lineRun = run.map((r) => r.line);
          const runText = run.flatMap((r) => r.line.spans).map((s) => s.text).join('');
          const cjkHeavy = cjkCharRatio(runText) >= 0.2;
          const gutterStable = columnStartStability(lineRun, gutterBounds);
          if (!cjkHeavy && colCount <= 3 && gutterStable < 0.55) {
            idx = j;
            continue;
          }

          // Ensure at least 3 rows have >= 2 aligned columns populated
          const populatedMultiColRows = rawRows.filter(
            (row) => row.cells.filter((cell) => cell.spans.length > 0).length >= 2,
          ).length;

          // Anti-2-column-prose guard (Tier 2 has no rules, so prose in a 2-column layout
          // looks like a 2-col table even for 3–4 line chunks).
          let totalChars = 0;
          let nonEmptyCells = 0;
          let wordyCells = 0;
          for (const row of rawRows) {
            for (const cell of row.cells) {
              const txt = cell.spans.map((s) => s.text.trim()).join(' ').trim();
              if (txt.length > 0) {
                totalChars += txt.length;
                nonEmptyCells++;
                if (txt.split(/\s+/).length >= 4) wordyCells++;
              }
            }
          }
          const avgCharsPerCell = nonEmptyCells > 0 ? totalChars / nonEmptyCells : 0;
          let isTwoColProse = false;
          // Paragraph first-line indents add extra anchors inside each prose column
          // (e.g. x = 54 / 66 and 317 / 329 on a two-column paper); count distinct
          // columns, not distinct indents.
          const effectiveColCount = countDistinctColumnAnchors(
            anchors,
            Math.max(20, 2.2 * Math.max(bodySizePt, ...lineRun.map((l) => l.fontSizePt))),
          );
          // 1. Long cells in a 2-column table are prose regardless of row count (3, 4, 5+ rows).
          const proseCharLimit = cjkHeavy ? 42 : 26;
          if (effectiveColCount === 2 && avgCharsPerCell > proseCharLimit) isTwoColProse = true;
          // 2. A column gap near the page centre across most of the page width is a 2-column
          //    PAGE layout (also catches reference lists whose text splits into 3 "columns").
          if (
            !isTwoColProse &&
            effectiveColCount === 2 &&
            looksLikeFullHeightTwoColumnProse(
              lineRun,
              page,
              effectiveColCount === colCount ? gutterBounds : [tableLeft, ...midpointsOfDistinctColumns(anchors, Math.max(20, 2.2 * Math.max(bodySizePt, ...lineRun.map((l) => l.fontSizePt)))), tableRight],
            )
          ) {
            isTwoColProse = true;
          }
          if (!isTwoColProse && page.widthPt > 0) {
            const tableBBoxForGuard = unionBBox(run.map((r) => r.line.bbox));
            const widthFrac = (tableBBoxForGuard.x1 - tableBBoxForGuard.x0) / page.widthPt;
            const proseLike =
              avgCharsPerCell > (cjkHeavy ? 32 : 18) ||
              (nonEmptyCells > 0 && wordyCells / nonEmptyCells >= (cjkHeavy ? 0.55 : 0.4));
            if (widthFrac >= 0.65 && proseLike) {
              for (let c = 0; c + 1 < colCount; c++) {
                let leftRight = -Infinity;
                let rightLeft = Infinity;
                for (const row of rawRows) {
                  const cl = row.cells[c];
                  const cr = row.cells[c + 1];
                  if (cl !== undefined && cl.spans.length > 0 && cl.bbox.x1 > leftRight) leftRight = cl.bbox.x1;
                  if (cr !== undefined && cr.spans.length > 0 && cr.bbox.x0 < rightLeft) rightLeft = cr.bbox.x0;
                }
                const gapCenter = (leftRight + rightLeft) * 0.5;
                if (gapCenter >= 0.38 * page.widthPt && gapCenter <= 0.62 * page.widthPt) {
                  isTwoColProse = true;
                  break;
                }
              }
            }
          }

          const minRows = colCount >= 4 && gutterStable >= 0.7 ? 2 : cjkHeavy && colCount >= 2 ? 2 : 3;
          if (
            populatedMultiColRows >= minRows &&
            !isTwoColProse &&
            !looksLikeMarginToc(rawRows, page) &&
            !looksLikeDefinitionList(rawRows)
          ) {
            const runSpans = run.flatMap((r) => r.line.spans);
            const tableBBox = unionBBox(run.map((r) => r.line.bbox));
            const row0 = rawRows[0];
            const row0Bold =
              row0 !== undefined &&
              rowAllNonEmptyCellsBold(row0.cells) &&
              !firstColumnBodyIsBoldStub(rawRows) &&
              !firstRowRepeatsDown(rawRows);
            const rtl = isPredominantlyRtl(runSpans.map((s) => s.text).join(' '));
            const rows = finalizeRowsWithHeaderAndRtl(rawRows, rtl, row0Bold, pageRtl);

            for (const s of runSpans) {
              consumedSpanIds.add(s.span.id);
            }

            const { caption, captionSpanIds } = pairTableCaption(tableBBox, allLines, consumedSpanIds);
            for (const id of captionSpanIds) {
              consumedSpanIds.add(id);
            }

            tables.push({
              kind: 'table',
              rows,
              ...(caption !== undefined ? { caption } : {}),
              ...(rtl ? { dir: 'rtl' as const } : {}),
              provenance: {
                source: 'inferred',
                confidence: gutterStable >= 0.8 ? 0.8 : 0.78,
                rule: 'aligned-columns-table',
                pageNumber: page.pageNumber,
                bbox: tableBBox,
                spanIds: [...runSpans.map((s) => s.span.id), ...captionSpanIds],
              },
            });
          }
        }
      }
    }

    idx = j;
  }

  return tables;
}

const PAGE_NUM_TOKEN_RE = /^(?:\d{1,4}|[ivxlcdm]{1,8})$/i;

/**
 * A right-margin column of page numbers (arabic or roman) beside longer titles
 * is a table of contents, not a data table. Dot leaders are handled separately;
 * many TOCs use a wide space instead.
 */
/**
 * A borderless two-column list whose left cell is a short token and whose right
 * cell is a phrase (`2G` | `Second Generation`) is a glossary, not a data table.
 * Emitting it as one table erases each entry's 2–3 token body gram.
 */
function looksLikeDefinitionList(
  rawRows: readonly { cells: readonly { spans: readonly SpanMetrics[] }[] }[],
): boolean {
  const cols = rawRows[0]?.cells.length ?? 0;
  if (cols !== 2 || rawRows.length < 4) return false;
  let filled = 0;
  let defs = 0;
  for (const row of rawRows) {
    const left = row.cells[0]?.spans.map((s) => s.text.trim()).join(' ').replace(/\s+/g, ' ').trim() ?? '';
    const right = row.cells[1]?.spans.map((s) => s.text.trim()).join(' ').replace(/\s+/g, ' ').trim() ?? '';
    if (left === '' && right === '') continue;
    filled++;
    const leftTok = left.split(/\s+/).filter((w) => w !== '');
    const rightTok = right.split(/\s+/).filter((w) => w !== '');
    const compact = left.replace(/\s+/g, '');
    const symbol =
      leftTok.length <= 3 &&
      compact.length >= 1 &&
      compact.length <= 8 &&
      /^[\p{L}\p{N}][\p{L}\p{N}+\-]*$/u.test(compact);
    const phrase = rightTok.length >= 2 || ((rightTok[0]?.length ?? 0) >= 6 && right.length > left.length + 2);
    if (symbol && phrase) defs++;
  }
  return filled >= 4 && defs / filled >= 0.65;
}

function looksLikeMarginToc(
  rawRows: readonly { cells: readonly { spans: readonly SpanMetrics[]; bbox: PdfA11yBBox }[] }[],
  page: PdfA11yPageInput,
): boolean {
  if (rawRows.length < 3 || !(page.widthPt > 0)) return false;
  const colCount = rawRows[0]?.cells.length ?? 0;
  if (colCount < 2) return false;
  const last = colCount - 1;
  let pageNums = 0;
  let filled = 0;
  let numX = 0;
  let otherChars = 0;
  let otherN = 0;
  for (const row of rawRows) {
    const cell = row.cells[last];
    if (cell === undefined || cell.spans.length === 0) continue;
    filled++;
    const text = cell.spans.map((s) => s.text.trim()).join('');
    if (PAGE_NUM_TOKEN_RE.test(text)) {
      pageNums++;
      numX +=
        cell.spans.length > 0
          ? cell.spans.reduce((max, s) => Math.max(max, s.x0), cell.bbox.x0)
          : cell.bbox.x0;
    }
    for (let c = 0; c < last; c++) {
      const t = row.cells[c]?.spans.map((s) => s.text.trim()).join(' ') ?? '';
      if (t !== '') {
        otherChars += t.length;
        otherN++;
      }
    }
  }
  if (filled < 3 || pageNums / filled < 0.7) return false;
  if (numX / pageNums < 0.72 * page.widthPt) return false;
  return otherN > 0 && otherChars / otherN >= 6;
}

interface UnderlineRule {
  readonly x0: number;
  readonly x1: number;
  readonly y: number;
}

/**
 * Signature / form rows: two or more underlines on one baseline, a short value
 * above each, and a short label below. The gap between underlines is an empty
 * column, matching the usual 3-cell declaration layout (value | | prompt).
 */
function detectUnderlinePairTables(
  page: PdfA11yPageInput,
  allSpans: readonly SpanMetrics[],
  consumedSpanIds: Set<string>,
  bodySizePt: number,
): TableBlockNode[] {
  const body = bodySizePt > 0 ? bodySizePt : 11;
  const rules: UnderlineRule[] = [];
  for (const g of page.graphics ?? []) {
    const w = g.bbox.x1 - g.bbox.x0;
    const h = g.bbox.y1 - g.bbox.y0;
    const isRule = g.kind === 'h-line' || (g.kind === 'rect' && h <= 2.2 && w >= 50);
    if (!isRule || w < 50 || w > Math.min(260, 0.5 * page.widthPt)) continue;
    const y = (g.bbox.y0 + g.bbox.y1) / 2;
    if (y < 0.35 * page.heightPt) continue;
    if (horizontalRuleMeetsVerticals(page, g.bbox.x0, g.bbox.x1, y)) continue;
    rules.push({ x0: g.bbox.x0, x1: g.bbox.x1, y });
  }
  if (rules.length < 2) return [];
  rules.sort((a, b) => a.y - b.y || a.x0 - b.x0);

  const clusters: UnderlineRule[][] = [];
  for (const rule of rules) {
    const last = clusters[clusters.length - 1];
    const anchor = last?.[0];
    if (last !== undefined && anchor !== undefined && Math.abs(rule.y - anchor.y) <= 2.5) last.push(rule);
    else clusters.push([rule]);
  }

  const tables: TableBlockNode[] = [];
  for (const cluster of clusters) {
    const lines = [...cluster].sort((a, b) => a.x0 - b.x0);
    if (lines.length < 2 || lines.length > 4) continue;
    let separated = true;
    for (let i = 1; i < lines.length; i++) {
      const prev = lines[i - 1];
      const cur = lines[i];
      if (prev === undefined || cur === undefined || cur.x0 - prev.x1 < 16) separated = false;
    }
    if (!separated) continue;

    const y = lines.reduce((s, r) => s + r.y, 0) / lines.length;
    type Slot = { readonly x0: number; readonly x1: number; readonly empty: boolean };
    const slots: Slot[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined) continue;
      const prev = lines[i - 1];
      if (prev !== undefined && line.x0 - prev.x1 >= 24) {
        slots.push({ x0: prev.x1, x1: line.x0, empty: true });
      }
      slots.push({ x0: line.x0, x1: line.x1, empty: false });
    }

    const free = allSpans.filter((s) => !consumedSpanIds.has(s.span.id));
    const inSlot = (s: SpanMetrics, slot: Slot, y0: number, y1: number): boolean => {
      if (slot.empty) return false;
      const cx = (s.x0 + s.x1) / 2;
      return cx >= slot.x0 - 8 && cx <= slot.x1 + 8 && s.span.yPt >= y0 && s.span.yPt <= y1;
    };
    const above = slots.map((slot) =>
      free.filter((s) => inSlot(s, slot, y - 4.4 * body, y - 1)).sort((a, b) => a.x0 - b.x0),
    );
    const below = slots.map((slot) =>
      free.filter((s) => inSlot(s, slot, y + 1, y + 1.8 * body)).sort((a, b) => a.x0 - b.x0),
    );
    const aboveN = above.reduce((n, c) => n + c.length, 0);
    const belowN = below.reduce((n, c) => n + c.length, 0);
    if (aboveN < 1 || belowN < 1) continue;
    const shortEnough = (cells: SpanMetrics[][]): boolean =>
      cells.every((c) => c.map((s) => s.text.trim()).join(' ').length <= 48);
    if (!shortEnough(above) || !shortEnough(below)) continue;

    const used = [...above, ...below].flat();
    const rawRows = [above, below].map((row) => ({
      cells: row.map((spans, i) => {
        const slot = slots[i];
        const bbox =
          spans.length > 0
            ? unionBBox(spans.map((s) => ({ x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 })))
            : { x0: slot?.x0 ?? 0, y0: y - body, x1: slot?.x1 ?? 0, y1: y + 0.3 * body };
        return { spans, bbox };
      }),
    }));
    const rows = finalizeRowsWithHeaderAndRtl(rawRows, false, false);
    for (const s of used) consumedSpanIds.add(s.span.id);
    const bbox = unionBBox(lines.map((r) => ({ x0: r.x0, y0: y - 4.4 * body, x1: r.x1, y1: y + 1.8 * body })));
    tables.push({
      kind: 'table',
      rows,
      provenance: {
        source: 'inferred',
        confidence: 0.8,
        rule: 'underline-pair-table',
        pageNumber: page.pageNumber,
        bbox,
        spanIds: used.map((s) => s.span.id),
      },
    });
  }
  return tables;
}

function horizontalRuleMeetsVerticals(page: PdfA11yPageInput, x0: number, x1: number, y: number): boolean {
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

function joinEdgeSpaces(spans: readonly SpanMetrics[]): string {
  let out = '';
  for (const span of spans) {
    const raw = span.text.replace(/\s+/g, ' ');
    if (raw.trim().length === 0) continue;
    if (out.length === 0) {
      out = raw.trimStart();
      continue;
    }
    if (raw.startsWith(' ') || out.endsWith(' ')) out += ` ${raw.trim()}`;
    else out += raw.trim();
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Borderless label/value rows whose value starts where the label's colon
 * ends ("Supervisor:" | name). The two spans touch, so a whitespace gap
 * never opens. A repeated value x and a colon on each of ≥3 lines is the grid.
 */
function detectColonLabelTables(
  page: PdfA11yPageInput,
  allSpans: readonly SpanMetrics[],
  consumedSpanIds: Set<string>,
): TableBlockNode[] {
  const free = allSpans.filter((span) => !consumedSpanIds.has(span.span.id));
  const lines = groupSpansIntoLines(free, false);
  const tables: TableBlockNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const seed = lines[i];
    if (!seed) {
      i++;
      continue;
    }
    const run: VisualLine[] = [seed];
    let j = i + 1;
    while (j < lines.length) {
      const prev = lines[j - 1];
      const cur = lines[j];
      if (!prev || !cur) break;
      const dy = cur.yPt - prev.yPt;
      const fs = Math.max(prev.fontSizePt, cur.fontSizePt);
      if (dy > Math.max(34, 2.8 * fs)) break;
      run.push(cur);
      j++;
    }
    const parsed = run.map((line) => {
      const ordered = [...line.spans].sort((a, b) => a.x0 - b.x0);
      let colonAt = -1;
      for (let k = 0; k < ordered.length; k++) {
        const text = ordered[k]?.text.trim() ?? '';
        if (text.endsWith(':') || text.endsWith('：')) colonAt = k;
      }
      if (colonAt < 0 || colonAt >= ordered.length - 1) return null;
      const labelSpans = ordered.slice(0, colonAt + 1);
      const valueSpans = ordered.slice(colonAt + 1);
      const label = joinEdgeSpaces(labelSpans);
      const value = joinEdgeSpaces(valueSpans);
      const valueX = valueSpans[0]?.x0 ?? 0;
      if (label.length < 2 || label.length > 32 || value.length < 1 || value.length > 48) return null;
      if (!labelSpans.every((span) => span.span.bold === true)) return null;
      if (valueSpans.some((span) => span.span.bold === true)) return null;
      return { line, labelSpans, valueSpans, label, value, valueX };
    });
    let count = 0;
    while (count < parsed.length && parsed[count] !== null) count++;
    const rows = parsed.slice(0, count).filter((row): row is NonNullable<(typeof parsed)[number]> => row !== null);
    const valueSpread =
      rows.length > 0 ? Math.max(...rows.map((row) => row.valueX)) - Math.min(...rows.map((row) => row.valueX)) : 99;
    if (count > 8) {
      i += count;
      continue;
    }
    if (rows.length >= 3 && valueSpread <= 5) {
      const rawRows = rows.map((row) => ({
        cells: [
          {
            spans: row.labelSpans,
            bbox: unionBBox(row.labelSpans.map((span) => ({ x0: span.x0, y0: span.y0, x1: span.x1, y1: span.y1 }))),
          },
          {
            spans: row.valueSpans,
            bbox: unionBBox(row.valueSpans.map((span) => ({ x0: span.x0, y0: span.y0, x1: span.x1, y1: span.y1 }))),
          },
        ],
      }));
      const finalized = finalizeRowsWithHeaderAndRtl(rawRows, false, false);
      const used = rows.flatMap((row) => [...row.labelSpans, ...row.valueSpans]);
      for (const span of used) consumedSpanIds.add(span.span.id);
      const bbox = unionBBox(used.map((span) => ({ x0: span.x0, y0: span.y0, x1: span.x1, y1: span.y1 })));
      tables.push({
        kind: 'table',
        rows: finalized,
        provenance: {
          source: 'inferred',
          confidence: 0.8,
          rule: 'colon-label-table',
          pageNumber: page.pageNumber,
          bbox,
          spanIds: used.map((span) => span.span.id),
        },
      });
      i += count;
      continue;
    }
    i++;
  }
  return tables;
}

/**
 * Word and LibreOffice paint each cell as a filled rectangle, often white,
 * and omit the stroke on body-row boundaries. Shared edges of those tiles
 * are the missing rules. A lone highlight has no neighbor, so it adds nothing.
 */
function gridLinesFromCellRects(
  rects: readonly ShadedRect[],
  page: PdfA11yPageInput,
): { h: HSegment[]; v: VSegment[] } {
  const boxes: PdfA11yBBox[] = [];
  for (const rect of rects) {
    const x0 = Math.min(rect.bbox.x0, rect.bbox.x1);
    const x1 = Math.max(rect.bbox.x0, rect.bbox.x1);
    const y0 = Math.min(rect.bbox.y0, rect.bbox.y1);
    const y1 = Math.max(rect.bbox.y0, rect.bbox.y1);
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 18 || h < 10 || h > 180) continue;
    if (w > page.widthPt * 0.96 && h > page.heightPt * 0.4) continue;
    if (
      boxes.some(
        (box) =>
          Math.abs(box.x0 - x0) < 0.6 &&
          Math.abs(box.x1 - x1) < 0.6 &&
          Math.abs(box.y0 - y0) < 0.6 &&
          Math.abs(box.y1 - y1) < 0.6,
      )
    ) {
      continue;
    }
    boxes.push({ x0, y0, x1, y1 });
  }
  if (boxes.length < 4) return { h: [], v: [] };

  const tol = 1.8;
  type XEdge = { x: number; y0: number; y1: number };
  type YEdge = { y: number; x0: number; x1: number };
  const xEdges: XEdge[] = [];
  const yEdges: YEdge[] = [];
  const considerX = (x: number, vertical: boolean): void => {
    const touching = boxes.filter((box) => (vertical ? Math.abs(box.x0 - x) <= tol : Math.abs(box.x1 - x) <= tol));
    if (touching.length < 2) return;
    const sorted = [...touching].sort((a, b) => a.y0 - b.y0);
    let y0 = sorted[0]!.y0;
    let y1 = sorted[0]!.y1;
    const flush = (): void => {
      if (y1 - y0 >= 16) xEdges.push({ x, y0, y1 });
    };
    for (let i = 1; i < sorted.length; i++) {
      const box = sorted[i]!;
      if (box.y0 <= y1 + 3) y1 = Math.max(y1, box.y1);
      else {
        flush();
        y0 = box.y0;
        y1 = box.y1;
      }
    }
    flush();
  };
  const considerY = (y: number, horizontalTop: boolean): void => {
    const touching = boxes.filter((box) => (horizontalTop ? Math.abs(box.y0 - y) <= tol : Math.abs(box.y1 - y) <= tol));
    if (touching.length < 2) return;
    const sorted = [...touching].sort((a, b) => a.x0 - b.x0);
    let x0 = sorted[0]!.x0;
    let x1 = sorted[0]!.x1;
    const flush = (): void => {
      if (x1 - x0 >= 24) yEdges.push({ y, x0, x1 });
    };
    for (let i = 1; i < sorted.length; i++) {
      const box = sorted[i]!;
      if (box.x0 <= x1 + 3) x1 = Math.max(x1, box.x1);
      else {
        flush();
        x0 = box.x0;
        x1 = box.x1;
      }
    }
    flush();
  };

  const xs = clusterAxisCoords(
    boxes.flatMap((box) => [box.x0, box.x1]),
    tol,
  );
  const ys = clusterAxisCoords(
    boxes.flatMap((box) => [box.y0, box.y1]),
    tol,
  );
  for (const x of xs) {
    considerX(x, true);
    considerX(x, false);
  }
  for (const y of ys) {
    considerY(y, true);
    considerY(y, false);
  }
  const distinctX = clusterAxisCoords(xEdges.map((edge) => edge.x), tol);
  const distinctY = clusterAxisCoords(yEdges.map((edge) => edge.y), tol);
  if (distinctX.length < 3 || distinctY.length < 3) return { h: [], v: [] };

  let id = 1;
  return {
    h: yEdges.map((edge) => ({ id: id++, x0: edge.x0, x1: edge.x1, y: edge.y, thickness: 0.6 })),
    v: xEdges.map((edge) => ({ id: id++, x: edge.x, y0: edge.y0, y1: edge.y1, thickness: 0.6 })),
  };
}

/** Bare list label: "i." / "ii)" / "a." / "(b)" / "1." / bullet glyph (a bare "3" is a row number, not a label). */
const LIST_LABEL_CELL_RE =
  /^(?:\(?(?:[ivxlcdm]{1,6}|[a-z]|\d{1,3})[.)]|\((?:[ivxlcdm]{1,6}|[a-z]|\d{1,3})\)|[•●○◯◦▪▫■□☐☑✓✔➢➤►▸‣⁃–—-])$/i;

/**
 * A two-column "table" whose first column holds only list labels is an
 * outline list ("i. | No formal education") laid out with a wide marker gap,
 * not a grid. Returning its spans to the line pipeline lets list/paragraph
 * inference read each item as one unit.
 */
function isLabelColumnList(table: TableBlockNode): boolean {
  if (table.rows.length < 3) return false;
  let labels = 0;
  let filled = 0;
  for (const row of table.rows) {
    if (row.cells.length !== 2) return false;
    const first = (row.cells[0]?.text ?? '').replace(/\s+/g, ' ').trim();
    const second = (row.cells[1]?.text ?? '').trim();
    if (first === '' && second === '') continue;
    filled++;
    if (LIST_LABEL_CELL_RE.test(first) && second !== '') labels++;
  }
  return filled >= 3 && labels / filled >= 0.8;
}

export function detectTablesOnPage(
  page: PdfA11yPageInput,
  bodySizePt: number,
): DetectTablesResult {
  const consumedSpanIds = new Set<string>();
  const pageRtl = detectVisualRtlOrder(
    page.spans.filter((s) => s.actualText === undefined && s.hidden !== true).map((s) => s.text),
  );
  const allSpans = page.spans.filter(isUsableSpan).map((s) => toSpanMetrics(s, pageRtl));
  if (allSpans.length === 0) {
    return { tables: [], consumedSpanIds };
  }

  const allLines = groupSpansIntoLines(allSpans, pageRtl);
  const { hSegments: rawH, vSegments: rawV, shadedRects } = normalizeGraphics(
    page.graphics ?? [],
    page,
  );
  const cellRules = gridLinesFromCellRects(shadedRects, page);
  const hSegments = snapAndMergeHSegments([...rawH, ...cellRules.h]);
  const vSegments = snapAndMergeVSegments([...rawV, ...cellRules.v]);
  const consumedHSegmentIds = new Set<number>();

  const tabDelimitedTables = detectTabDelimitedTables(page, allLines, consumedSpanIds, pageRtl);

  const tier1ATables = detectVectorGridTables(
    page,
    hSegments,
    vSegments,
    shadedRects,
    allSpans,
    allLines,
    consumedSpanIds,
    consumedHSegmentIds,
    pageRtl,
  );

  const tier1BTables = detectBooktabsTables(
    page,
    hSegments,
    allSpans,
    allLines,
    consumedSpanIds,
    consumedHSegmentIds,
    pageRtl,
  );

  const underlineTables = detectUnderlinePairTables(page, allSpans, consumedSpanIds, bodySizePt);

  const colonLabelTables = detectColonLabelTables(page, allSpans, consumedSpanIds);

  const tier2Tables = detectAlignedColumnTables(
    page,
    bodySizePt,
    allSpans,
    allLines,
    consumedSpanIds,
    pageRtl,
  );

  const tier1CTables = detectValleyGridTables(page, allLines, consumedSpanIds, pageRtl);

  const tables = [
    ...tabDelimitedTables,
    ...tier1ATables,
    ...tier1BTables,
    ...underlineTables,
    ...colonLabelTables,
    ...tier2Tables,
    ...tier1CTables,
  ]
    .filter((t) => {
      if (!isLabelColumnList(t)) return true;
      for (const id of t.provenance.spanIds) consumedSpanIds.delete(id);
      return false;
    })
    .sort((a, b) => a.provenance.bbox.y0 - b.provenance.bbox.y0 || a.provenance.bbox.x0 - b.provenance.bbox.x0);

  return { tables, consumedSpanIds };
}
