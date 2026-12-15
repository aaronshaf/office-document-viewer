import type { PdfTextSpan } from '@office-document-viewer/core';

/** A PDF text span tagged with column/paragraph/line structure for selection. */
export interface OrderedPdfSpan {
  readonly span: PdfTextSpan;
  readonly colIndex: number;
  readonly paraIndex: number;
  readonly lineIndex: number;
  readonly isRotated: boolean;
  readonly estWidthPt: number;
}

interface SpanWork {
  readonly span: PdfTextSpan;
  readonly estWidthPt: number;
  readonly isRotated: boolean;
}

interface TaggedLine {
  readonly items: SpanWork[];
  readonly colIndex: number;
}

const ROTATION_THRESHOLD_DEG = 15;
const LINE_Y_FACTOR = 0.45;
const BAND_GAP_MIN_PT = 28;
const BAND_GAP_FS_FACTOR = 2.2;
const GUTTER_MIN_X_RATIO = 0.22;
const GUTTER_MAX_X_RATIO = 0.78;
const MIN_GUTTER_WIDTH_PT = 8;
const GUTTER_CROSS_PAD_PT = 3;
const GUTTER_RIGHT_PAD_PT = 6;
const PARA_Y_GAP_FACTOR = 1.55;
const PARA_FS_DELTA_PT = 1.5;
const PARA_INDENT_FS_FACTOR = 0.9;
const MIN_SPANS_FOR_COLUMNS = 4;
const MIN_LINES_PER_SIDE = 2;
const SHORT_HEADING_CHARS = 60;
const LIST_PREFIX = /^([•●▪◦\-–—]|\d+[.)]|\([a-z0-9]+\))\s/;

/**
 * Orders PDF text spans in column-aware visual reading order and assigns
 * line/paragraph indices used by the fixed-page text layer.
 */
export function orderPdfSpansForSelection(
  spans: readonly PdfTextSpan[],
  pageWidthPt: number,
): readonly OrderedPdfSpan[] {
  const works: SpanWork[] = spans.map((span) => ({
    span,
    estWidthPt: estimateWidthPt(span),
    isRotated: Math.abs(span.rotationDeg ?? 0) > ROTATION_THRESHOLD_DEG,
  }));

  const horizontal = works.filter((item) => !item.isRotated);
  const rotated = works.filter((item) => item.isRotated);

  const orderedLines = orderHorizontalLines(horizontal, pageWidthPt);
  const typicalLeadingByCol = computeTypicalLeadingByColumn(orderedLines);
  const result: OrderedPdfSpan[] = [];
  let paraIndex = 0;
  let lineIndex = 0;
  let prevLine: TaggedLine | undefined;

  for (const line of orderedLines) {
    if (
      prevLine !== undefined &&
      isNewParagraph(prevLine, line, typicalLeadingByCol.get(line.colIndex) ?? 0)
    ) {
      paraIndex += 1;
      lineIndex = 0;
    } else if (prevLine !== undefined) {
      lineIndex += 1;
    }
    pushLine(result, line, paraIndex, lineIndex);
    prevLine = line;
  }

  const rotatedSorted = [...rotated].sort(
    (a, b) => a.span.yPt - b.span.yPt || a.span.xPt - b.span.xPt,
  );
  for (const item of rotatedSorted) {
    if (result.length > 0) {
      paraIndex += 1;
      lineIndex = 0;
    }
    result.push({
      span: item.span,
      colIndex: 0,
      paraIndex,
      lineIndex,
      isRotated: true,
      estWidthPt: item.estWidthPt,
    });
  }

  return result;
}

/**
 * Tags spans that are ALREADY in reading order (e.g. from `@office-document-viewer/pdf-a11y`'s
 * `page.spanOrder`) with visual column, paragraph, and line indices WITHOUT altering their order.
 */
export function tagPreorderedPdfSpans(
  orderedSpans: readonly PdfTextSpan[],
): readonly OrderedPdfSpan[] {
  const horizontal: SpanWork[] = [];
  const rotated: SpanWork[] = [];
  for (const span of orderedSpans) {
    const work: SpanWork = {
      span,
      estWidthPt: estimateWidthPt(span),
      isRotated: Math.abs(span.rotationDeg ?? 0) > ROTATION_THRESHOLD_DEG,
    };
    if (work.isRotated) {
      rotated.push(work);
    } else {
      horizontal.push(work);
    }
  }

  const taggedLines: TaggedLine[] = [];
  let currentCol = 0;
  let prevY = -Infinity;
  const recentWindow: { left: number; right: number }[] = [];

  for (const work of horizontal) {
    const { span, estWidthPt } = work;
    const left = span.xPt;
    const right = span.xPt + estWidthPt;
    if (recentWindow.length > 0 && span.yPt < prevY - 24) {
      let maxR = -Infinity;
      let minL = Infinity;
      for (const prev of recentWindow) {
        if (prev.right > maxR) maxR = prev.right;
        if (prev.left < minL) minL = prev.left;
      }
      if (left >= maxR - 16 || right <= minL + 16) {
        currentCol += 1;
        recentWindow.length = 0;
      }
    }
    recentWindow.push({ left, right });
    if (recentWindow.length > 8) recentWindow.shift();
    prevY = span.yPt;

    const lastLine = taggedLines[taggedLines.length - 1];
    const lastWork = lastLine?.items[lastLine.items.length - 1];
    if (
      lastLine !== undefined &&
      lastWork !== undefined &&
      lastLine.colIndex === currentCol &&
      sameLine(lastWork, work) &&
      span.xPt >= lastWork.span.xPt - 4
    ) {
      lastLine.items.push(work);
    } else {
      taggedLines.push({ items: [work], colIndex: currentCol });
    }
  }

  const typicalLeadingByCol = computeTypicalLeadingByColumn(taggedLines);
  const result: OrderedPdfSpan[] = [];
  let paraIndex = 0;
  let lineIndex = 0;
  let prevLine: TaggedLine | undefined;

  for (const line of taggedLines) {
    if (
      prevLine !== undefined &&
      isNewParagraph(prevLine, line, typicalLeadingByCol.get(line.colIndex) ?? 0)
    ) {
      paraIndex += 1;
      lineIndex = 0;
    } else if (prevLine !== undefined) {
      lineIndex += 1;
    }
    pushLine(result, line, paraIndex, lineIndex);
    prevLine = line;
  }

  for (const item of rotated) {
    if (result.length > 0) {
      paraIndex += 1;
      lineIndex = 0;
    }
    result.push({
      span: item.span,
      colIndex: 0,
      paraIndex,
      lineIndex,
      isRotated: true,
      estWidthPt: item.estWidthPt,
    });
  }

  return result;
}

function estimateWidthPt(span: PdfTextSpan): number {
  if (span.widthPt !== undefined && span.widthPt > 0) {
    return span.widthPt;
  }
  return Math.max(span.fontSizePt * 0.5, span.text.length * span.fontSizePt * 0.52);
}

function spanRight(item: SpanWork): number {
  return item.span.xPt + item.estWidthPt;
}

function sameLine(a: SpanWork, b: SpanWork): boolean {
  const minFs = Math.min(a.span.fontSizePt, b.span.fontSizePt);
  const maxFs = Math.max(a.span.fontSizePt, b.span.fontSizePt);
  const dy = Math.abs(a.span.yPt - b.span.yPt);
  if (dy <= LINE_Y_FACTOR * minFs) {
    return true;
  }
  // Superscript / subscript runs (smaller font shifted vertically via Ts or Td) stay on the
  // same visual line as their base text when their vertical boxes still overlap.
  if (minFs <= 0.85 * maxFs && dy <= 0.65 * maxFs) {
    const aTop = a.span.yPt - a.span.fontSizePt;
    const aBot = a.span.yPt + a.span.fontSizePt * 0.2;
    const bTop = b.span.yPt - b.span.fontSizePt;
    const bBot = b.span.yPt + b.span.fontSizePt * 0.2;
    if (aTop <= bBot && bTop <= aBot) {
      return true;
    }
  }
  return false;
}

function avgY(line: readonly SpanWork[]): number {
  if (line.length === 0) {
    return 0;
  }
  return line.reduce((sum, item) => sum + item.span.yPt, 0) / line.length;
}

function avgFontSize(line: readonly SpanWork[]): number {
  if (line.length === 0) {
    return 0;
  }
  return line.reduce((sum, item) => sum + item.span.fontSizePt, 0) / line.length;
}

function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 12;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function groupVisualLines(spans: readonly SpanWork[]): SpanWork[][] {
  if (spans.length === 0) {
    return [];
  }
  const sorted = [...spans].sort(
    (a, b) => a.span.yPt - b.span.yPt || a.span.xPt - b.span.xPt,
  );
  const lines: SpanWork[][] = [];
  for (const item of sorted) {
    let bestIndex = -1;
    let bestDy = Infinity;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      const dyAvg = Math.abs(avgY(line) - item.span.yPt);
      if (dyAvg > Math.max(item.span.fontSizePt, avgFontSize(line)) * 2) {
        break;
      }
      for (const existing of line) {
        if (sameLine(existing, item)) {
          const dy = Math.abs(existing.span.yPt - item.span.yPt);
          if (dy < bestDy) {
            bestDy = dy;
            bestIndex = i;
          }
        }
      }
    }
    if (bestIndex >= 0) {
      lines[bestIndex]!.push(item);
    } else {
      lines.push([item]);
    }
  }
  for (const line of lines) {
    line.sort((a, b) => a.span.xPt - b.span.xPt);
  }
  lines.sort((a, b) => avgY(a) - avgY(b) || minX(a) - minX(b));
  return lines;
}

function minX(line: readonly SpanWork[]): number {
  if (line.length === 0) {
    return 0;
  }
  return Math.min(...line.map((item) => item.span.xPt));
}

function splitYBands(lines: readonly SpanWork[][], medianFontSize: number): SpanWork[][][] {
  if (lines.length === 0) {
    return [];
  }
  const threshold = Math.max(BAND_GAP_MIN_PT, BAND_GAP_FS_FACTOR * medianFontSize);
  const bands: SpanWork[][][] = [[lines[0]!]];
  for (let i = 1; i < lines.length; i += 1) {
    const prev = lines[i - 1]!;
    const curr = lines[i]!;
    const gap = avgY(curr) - avgY(prev);
    if (gap > threshold) {
      bands.push([curr]);
    } else {
      bands[bands.length - 1]!.push(curr);
    }
  }
  return bands;
}

function findGutterX(lines: readonly SpanWork[][], pageWidthPt: number): number | undefined {
  const spans = lines.flat();
  if (spans.length < MIN_SPANS_FOR_COLUMNS) {
    return undefined;
  }
  const minGutterX = GUTTER_MIN_X_RATIO * pageWidthPt;
  const maxGutterX = GUTTER_MAX_X_RATIO * pageWidthPt;

  const occupied = spans
    .map((item) => ({ left: item.span.xPt, right: spanRight(item) }))
    .filter((iv) => Number.isFinite(iv.left) && Number.isFinite(iv.right))
    .sort((a, b) => a.left - b.left || a.right - b.right);

  const merged: { left: number; right: number }[] = [];
  for (const iv of occupied) {
    const last = merged[merged.length - 1];
    if (last !== undefined && iv.left <= last.right) {
      last.right = Math.max(last.right, iv.right);
    } else {
      merged.push({ left: iv.left, right: iv.right });
    }
  }

  let bestX: number | undefined;
  let bestWidth = 0;
  for (let i = 0; i < merged.length - 1; i += 1) {
    const gapLeft = merged[i]!.right;
    const gapRight = merged[i + 1]!.left;
    const width = gapRight - gapLeft;
    if (width < MIN_GUTTER_WIDTH_PT) {
      continue;
    }
    const rawX = gapLeft;
    const gutterX = Math.min(Math.max(rawX, minGutterX), maxGutterX);
    if (gutterX < minGutterX || gutterX > maxGutterX) {
      continue;
    }
    if (gutterX < gapLeft - 0.01 || gutterX > gapRight - GUTTER_RIGHT_PAD_PT + 0.01) {
      continue;
    }
    if (!isCleanGutter(spans, lines, gutterX)) {
      continue;
    }
    if (width > bestWidth) {
      bestWidth = width;
      bestX = gutterX;
    }
  }
  return bestX;
}

function isCleanGutter(
  spans: readonly SpanWork[],
  lines: readonly SpanWork[][],
  gutterX: number,
): boolean {
  const crossLo = gutterX - GUTTER_CROSS_PAD_PT;
  const crossHi = gutterX + GUTTER_CROSS_PAD_PT;
  for (const item of spans) {
    const left = item.span.xPt;
    const right = spanRight(item);
    const onLeft = right <= gutterX;
    const onRight = left >= gutterX + GUTTER_RIGHT_PAD_PT;
    if (!onLeft && !onRight) {
      return false;
    }
    if (left < crossHi && right > crossLo && !onLeft && !onRight) {
      return false;
    }
  }

  let leftLines = 0;
  let rightLines = 0;
  for (const line of lines) {
    let hasLeft = false;
    let hasRight = false;
    for (const item of line) {
      if (spanRight(item) <= gutterX) {
        hasLeft = true;
      }
      if (item.span.xPt >= gutterX + GUTTER_RIGHT_PAD_PT) {
        hasRight = true;
      }
    }
    if (hasLeft) {
      leftLines += 1;
    }
    if (hasRight) {
      rightLines += 1;
    }
  }
  return leftLines >= MIN_LINES_PER_SIDE && rightLines >= MIN_LINES_PER_SIDE;
}

function projectColumn(lines: readonly SpanWork[][], side: 'left' | 'right', gutterX: number): SpanWork[][] {
  const projected: SpanWork[][] = [];
  for (const line of lines) {
    const items = line.filter((item) => {
      const left = item.span.xPt;
      const right = spanRight(item);
      if (side === 'left') {
        if (right <= gutterX) {
          return true;
        }
        if (left >= gutterX + GUTTER_RIGHT_PAD_PT) {
          return false;
        }
        return (left + right) / 2 < gutterX + 5;
      }
      if (left >= gutterX + GUTTER_RIGHT_PAD_PT) {
        return true;
      }
      if (right <= gutterX) {
        return false;
      }
      return (left + right) / 2 >= gutterX + 5;
    });
    if (items.length > 0) {
      projected.push(items);
    }
  }
  return projected;
}

function flattenLines(lines: readonly SpanWork[][], colIndex: number): TaggedLine[] {
  return lines.map((items) => ({
    items: [...items].sort((a, b) => a.span.xPt - b.span.xPt),
    colIndex,
  }));
}

function orderBandXyCut(lines: readonly SpanWork[][], pageWidthPt: number): TaggedLine[] {
  const out: TaggedLine[] = [];
  let i = 0;
  while (i < lines.length) {
    let bestEnd = -1;
    let bestGutter: number | undefined;
    for (let j = i + 1; j < lines.length; j += 1) {
      const gutterX = findGutterX(lines.slice(i, j + 1), pageWidthPt);
      if (gutterX !== undefined) {
        bestEnd = j;
        bestGutter = gutterX;
      }
    }
    if (bestEnd >= 0 && bestGutter !== undefined) {
      const slice = lines.slice(i, bestEnd + 1);
      const left = projectColumn(slice, 'left', bestGutter);
      const right = projectColumn(slice, 'right', bestGutter);
      out.push(...flattenLines(left, 0), ...flattenLines(right, 1));
      i = bestEnd + 1;
    } else {
      out.push(...flattenLines([lines[i]!], 0));
      i += 1;
    }
  }
  return out;
}

function orderHorizontalLines(horizontal: readonly SpanWork[], pageWidthPt: number): TaggedLine[] {
  if (horizontal.length === 0) {
    return [];
  }
  const lines = groupVisualLines(horizontal);
  const medianFs = median(horizontal.map((item) => item.span.fontSizePt));
  const bands = splitYBands(lines, medianFs);
  const ordered: TaggedLine[] = [];
  for (const band of bands) {
    ordered.push(...orderBandXyCut(band, pageWidthPt));
  }
  return ordered;
}

function lineText(line: readonly SpanWork[]): string {
  return line.map((item) => item.span.text).join('');
}

function lineAllBold(line: readonly SpanWork[]): boolean {
  const substantive = line.filter((item) => /[\p{L}\p{N}]/u.test(item.span.text));
  if (substantive.length === 0) {
    return line.length > 0 && line.every((item) => item.span.bold === true);
  }
  return substantive.every((item) => item.span.bold === true);
}

function isShortLine(line: readonly SpanWork[]): boolean {
  return lineText(line).trim().length <= SHORT_HEADING_CHARS;
}

function isNearColumnLeft(line: TaggedLine, prev: TaggedLine): boolean {
  const colLeft = Math.min(minX(prev.items), minX(line.items));
  const fs = avgFontSize(prev.items);
  return minX(prev.items) <= colLeft + 0.5 * fs;
}

function computeTypicalLeadingByColumn(lines: readonly TaggedLine[]): Map<number, number> {
  const gapsByCol = new Map<number, number[]>();
  for (let i = 1; i < lines.length; i += 1) {
    const prev = lines[i - 1]!;
    const curr = lines[i]!;
    if (prev.colIndex !== curr.colIndex) {
      continue;
    }
    const prevFs = avgFontSize(prev.items);
    const currFs = avgFontSize(curr.items);
    if (Math.abs(currFs - prevFs) > PARA_FS_DELTA_PT) {
      continue;
    }
    const dy = avgY(curr.items) - avgY(prev.items);
    const maxFs = Math.max(prevFs, currFs);
    // Only include plausible body leading (0.9x..2.6x font size) so section gaps do not skew it.
    if (dy >= 0.9 * maxFs && dy <= 2.6 * maxFs) {
      let bucket = gapsByCol.get(curr.colIndex);
      if (bucket === undefined) {
        bucket = [];
        gapsByCol.set(curr.colIndex, bucket);
      }
      bucket.push(dy);
    }
  }
  const result = new Map<number, number>();
  for (const [col, gaps] of gapsByCol) {
    if (gaps.length >= 2) {
      result.set(col, median(gaps));
    }
  }
  return result;
}

function isNewParagraph(prev: TaggedLine, next: TaggedLine, typicalLeading: number): boolean {
  if (prev.colIndex !== next.colIndex) {
    return true;
  }
  const prevY = avgY(prev.items);
  const nextY = avgY(next.items);
  const prevFs = avgFontSize(prev.items);
  const nextFs = avgFontSize(next.items);
  const dy = nextY - prevY;
  if (dy < -0.5 * Math.max(prevFs, nextFs)) {
    return true;
  }
  const paraGapThreshold = Math.max(
    PARA_Y_GAP_FACTOR * Math.max(prevFs, nextFs),
    typicalLeading > 0 ? typicalLeading * 1.25 : 0,
  );
  if (dy > paraGapThreshold) {
    return true;
  }
  if (Math.abs(nextFs - prevFs) > PARA_FS_DELTA_PT) {
    return true;
  }
  const prevBold = lineAllBold(prev.items);
  const nextBold = lineAllBold(next.items);
  if (prevBold && isShortLine(prev.items)) {
    return true;
  }
  if (nextBold && !prevBold) {
    return true;
  }
  if (
    isNearColumnLeft(next, prev) &&
    minX(next.items) - minX(prev.items) > PARA_INDENT_FS_FACTOR * nextFs
  ) {
    return true;
  }
  if (LIST_PREFIX.test(lineText(next.items).trimStart())) {
    return true;
  }
  return false;
}

function pushLine(
  result: OrderedPdfSpan[],
  line: TaggedLine,
  paraIndex: number,
  lineIndex: number,
): void {
  for (const item of line.items) {
    result.push({
      span: item.span,
      colIndex: line.colIndex,
      paraIndex,
      lineIndex,
      isRotated: false,
      estWidthPt: item.estWidthPt,
    });
  }
}
