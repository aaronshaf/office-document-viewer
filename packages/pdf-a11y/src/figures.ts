import type {
  PdfA11yBBox,
  PdfA11yBlockNode,
  PdfA11yImageInput,
  PdfA11yPageInput,
  PdfA11yRuleOrRect,
  PdfA11ySpanInput,
} from './types.js';

type FigureBlockNode = Extract<PdfA11yBlockNode, { readonly kind: 'figure' }>;

export interface FigureCaptionInput {
  readonly text: string;
  readonly bbox: PdfA11yBBox;
  readonly spanIds: readonly string[];
}

interface NormalizedGraphic {
  readonly raw: PdfA11yRuleOrRect;
  readonly bbox: PdfA11yBBox;
  readonly w: number;
  readonly h: number;
  readonly cx: number;
  readonly cy: number;
  readonly isHLine: boolean;
  readonly isVLine: boolean;
}

interface SpanBox {
  readonly span: PdfA11ySpanInput;
  readonly text: string;
  readonly bbox: PdfA11yBBox;
  readonly cx: number;
  readonly cy: number;
}

const PUA_RE = /[\uE000-\uF8FF\uFFF0-\uFFFF]|[\u{F0000}-\u{10FFFF}]/gu;
const FIGURE_CAPTION_RE = /^(?:Figure|Fig\.?|Chart|Diagram|図|圖)\s*\d+[.:]?\s*.*/i;
const READABLE_CHAR_RE = /[\p{L}\p{N}]/gu;
const HEADING_ROLE_RE = /^H[1-6]$/i;
const NUMBERED_HEADING_RE = /^\d+(?:\.\d+)*\.?\s+[A-Z]/;

function stripPua(text: string): string {
  return text.replace(PUA_RE, '');
}

function cleanLabel(text: string): string | null {
  const stripped = stripPua(text).replace(/\s+/g, ' ').trim();
  if (stripped.length === 0) return null;
  const readableCount = stripped.match(READABLE_CHAR_RE)?.length ?? 0;
  if (readableCount < 2) return null;
  return stripped;
}

function overlap1D(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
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

function estimateSpanWidth(span: PdfA11ySpanInput, text: string): number {
  if (span.widthPt !== undefined && span.widthPt > 0) {
    return span.widthPt;
  }
  return Math.max(text.length * span.fontSizePt * 0.52, span.fontSizePt * 0.5);
}

function normalizeGraphic(g: PdfA11yRuleOrRect): NormalizedGraphic {
  const x0 = Math.min(g.bbox.x0, g.bbox.x1);
  const x1 = Math.max(g.bbox.x0, g.bbox.x1);
  const y0 = Math.min(g.bbox.y0, g.bbox.y1);
  const y1 = Math.max(g.bbox.y0, g.bbox.y1);
  const w = x1 - x0;
  const h = y1 - y0;
  const isHLine = g.kind === 'h-line' || (g.kind === 'rect' && h <= 3 && w >= 12);
  const isVLine = g.kind === 'v-line' || (g.kind === 'rect' && w <= 3 && h >= 10);
  return {
    raw: g,
    bbox: { x0, y0, x1, y1 },
    w,
    h,
    cx: (x0 + x1) * 0.5,
    cy: (y0 + y1) * 0.5,
    isHLine,
    isVLine,
  };
}

function belongsToColumn(bbox: PdfA11yBBox, colX0: number, colX1: number): boolean {
  const x0 = Math.min(bbox.x0, bbox.x1);
  const x1 = Math.max(bbox.x0, bbox.x1);
  const cx = (x0 + x1) * 0.5;
  if (cx >= colX0 && cx <= colX1) return true;
  const w = Math.max(1, x1 - x0);
  const ox = overlap1D(colX0, colX1, x0, x1);
  return ox >= w * 0.5;
}

function extractUsableSpans(page: PdfA11yPageInput): SpanBox[] {
  const out: SpanBox[] = [];
  for (const span of page.spans) {
    if (span.hidden === true || span.opacity === 0 || span.isArtifact === true) continue;
    const baseText =
      span.actualText !== undefined && span.actualText.length > 0 ? span.actualText : span.text;
    const cleaned = stripPua(baseText);
    if (cleaned.trim().length === 0) continue;
    const w = estimateSpanWidth(span, cleaned);
    const bbox: PdfA11yBBox = {
      x0: span.xPt,
      y0: span.yPt - span.fontSizePt * 0.85,
      x1: span.xPt + w,
      y1: span.yPt + span.fontSizePt * 0.2,
    };
    out.push({
      span,
      text: cleaned,
      bbox,
      cx: (bbox.x0 + bbox.x1) * 0.5,
      cy: span.yPt - span.fontSizePt * 0.3,
    });
  }
  return out;
}

function detectHeadingStopLines(
  page: PdfA11yPageInput,
  spans: readonly SpanBox[],
  graphics: readonly NormalizedGraphic[],
  captionSpanIds: ReadonlySet<string>,
): readonly PdfA11yBBox[] {
  if (spans.length === 0) return [];
  const sizes = spans.map((s) => s.span.fontSizePt).sort((a, b) => a - b);
  const medianSize = sizes[Math.floor(sizes.length / 2)] ?? 10;

  const sorted = [...spans].sort((a, b) => a.span.yPt - b.span.yPt || a.bbox.x0 - b.bbox.x0);
  const lines: SpanBox[][] = [];
  for (const s of sorted) {
    const last = lines[lines.length - 1];
    if (!last || !last[0]) {
      lines.push([s]);
      continue;
    }
    const maxFs = Math.max(last[0].span.fontSizePt, s.span.fontSizePt);
    if (Math.abs(s.span.yPt - last[0].span.yPt) <= Math.max(1.5, 0.45 * maxFs)) {
      last.push(s);
    } else {
      lines.push([s]);
    }
  }

  const headings: PdfA11yBBox[] = [];
  for (const line of lines) {
    if (line.some((s) => captionSpanIds.has(s.span.id))) continue;
    const lineBBox = unionBBox(line.map((s) => s.bbox));
    const lineText = line.map((s) => s.text.trim()).join(' ').trim();
    if (FIGURE_CAPTION_RE.test(lineText)) continue;

    // Ignore text enclosed inside a graphic box (e.g. chart title or diagram node)
    const insideGraphicBox = graphics.some(
      (g) =>
        (g.raw.kind === 'rect' || g.raw.kind === 'curve-bbox') &&
        g.w >= 16 &&
        g.h >= 10 &&
        lineBBox.x0 >= g.bbox.x0 - 2 &&
        lineBBox.x1 <= g.bbox.x1 + 2 &&
        lineBBox.y0 >= g.bbox.y0 - 2 &&
        lineBBox.y1 <= g.bbox.y1 + 2,
    );
    if (insideGraphicBox) continue;

    const hasHeadingTag = line.some((s) => {
      if (s.span.markedTag && HEADING_ROLE_RE.test(s.span.markedTag)) return true;
      if (s.span.mcid !== undefined && page.structRoles) {
        const role = page.structRoles.get(s.span.mcid);
        if (role && HEADING_ROLE_RE.test(role)) return true;
      }
      return false;
    });

    const maxFs = Math.max(...line.map((s) => s.span.fontSizePt));
    const allBold = line.every((s) => s.span.bold === true);
    const isLargeHeading = maxFs >= medianSize * 1.2 && lineText.length <= 120;
    const isNumberedBoldHeading =
      allBold && maxFs >= medianSize && NUMBERED_HEADING_RE.test(lineText) && lineText.length <= 100;

    if (hasHeadingTag || isLargeHeading || isNumberedBoldHeading) {
      headings.push(lineBBox);
    }
  }

  return headings;
}

function countChartBars(graphics: readonly NormalizedGraphic[]): NormalizedGraphic[] {
  const filledRects = graphics.filter(
    (g) => g.raw.kind === 'rect' && g.raw.filled === true && g.w > 3 && g.h > 3,
  );
  if (filledRects.length === 0) return [];

  // Exclude outer chart background rects that enclose >= 2 other filled rects
  const nonBackground = filledRects.filter((cand) => {
    let enclosedCount = 0;
    for (const other of filledRects) {
      if (other === cand) continue;
      if (
        other.bbox.x0 >= cand.bbox.x0 - 1 &&
        other.bbox.x1 <= cand.bbox.x1 + 1 &&
        other.bbox.y0 >= cand.bbox.y0 - 1 &&
        other.bbox.y1 <= cand.bbox.y1 + 1
      ) {
        enclosedCount++;
      }
    }
    return enclosedCount < 2;
  });

  // Deduplicate virtually identical rects (e.g. fill + stroke overlay)
  const unique: NormalizedGraphic[] = [];
  for (const r of nonBackground) {
    const dup = unique.some(
      (u) =>
        Math.abs(u.bbox.x0 - r.bbox.x0) <= 1.5 &&
        Math.abs(u.bbox.y0 - r.bbox.y0) <= 1.5 &&
        Math.abs(u.bbox.x1 - r.bbox.x1) <= 1.5 &&
        Math.abs(u.bbox.y1 - r.bbox.y1) <= 1.5,
    );
    if (!dup) unique.push(r);
  }
  return unique;
}

function extractDiagramNodes(
  graphics: readonly NormalizedGraphic[],
  spans: readonly SpanBox[],
): { labels: string[]; nodeSpanIds: string[] } {
  const candidateBoxes = graphics.filter(
    (g) => (g.raw.kind === 'curve-bbox' || g.raw.kind === 'rect') && g.w >= 16 && g.h >= 10,
  );
  if (candidateBoxes.length === 0) return { labels: [], nodeSpanIds: [] };

  // Deduplicate concentric/overlapping boxes enclosing the same spans
  const nodes: { box: NormalizedGraphic; label: string; spanIds: string[] }[] = [];
  const sortedBoxes = [...candidateBoxes].sort(
    (a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0,
  );

  for (const box of sortedBoxes) {
    const enclosed = spans
      .filter(
        (s) =>
          s.cx >= box.bbox.x0 - 2 &&
          s.cx <= box.bbox.x1 + 2 &&
          s.cy >= box.bbox.y0 - 2 &&
          s.cy <= box.bbox.y1 + 2,
      )
      .sort((a, b) => a.span.yPt - b.span.yPt || a.bbox.x0 - b.bbox.x0);

    if (enclosed.length === 0) continue;

    // Skip huge outer container boxes that enclose >= 2 smaller candidate boxes with text
    const enclosesSmallerBoxes =
      candidateBoxes.filter(
        (other) =>
          other !== box &&
          other.bbox.x0 >= box.bbox.x0 - 1 &&
          other.bbox.x1 <= box.bbox.x1 + 1 &&
          other.bbox.y0 >= box.bbox.y0 - 1 &&
          other.bbox.y1 <= box.bbox.y1 + 1 &&
          other.w * other.h < box.w * box.h * 0.75,
      ).length >= 2;
    if (enclosesSmallerBoxes) continue;

    const rawJoined = enclosed.map((s) => s.text.trim()).join(' ');
    const cleaned = cleanLabel(rawJoined);
    if (!cleaned) continue;

    const spanKey = enclosed.map((s) => s.span.id).join('|');
    const alreadySeen = nodes.some(
      (n) =>
        n.spanIds.join('|') === spanKey ||
        (Math.abs(n.box.bbox.x0 - box.bbox.x0) <= 3 &&
          Math.abs(n.box.bbox.y0 - box.bbox.y0) <= 3 &&
          Math.abs(n.box.bbox.x1 - box.bbox.x1) <= 3 &&
          Math.abs(n.box.bbox.y1 - box.bbox.y1) <= 3),
    );
    if (alreadySeen) continue;

    nodes.push({
      box,
      label: cleaned,
      spanIds: enclosed.map((s) => s.span.id),
    });
  }

  return {
    labels: nodes.map((n) => n.label),
    nodeSpanIds: nodes.flatMap((n) => n.spanIds),
  };
}

/**
 * A boxed text listing (code, zone file, ABNF grammar...): the figure's graphics are one frame (possibly drawn as
 * concentric rects: border + fill) and the text inside it is several lines of prose-like text, not short node labels.
 * Returns the text one line per row (indent and blank lines preserved), or null for real graphics.
 */
function extractBoxedListing(
  graphics: readonly NormalizedGraphic[],
  spans: readonly SpanBox[],
): { lines: string[]; spanIds: string[] } | null {
  const frames = graphics.filter((g) => (g.raw.kind === 'rect' || g.raw.kind === 'curve-bbox') && g.w >= 60 && g.h >= 24);
  if (frames.length === 0) return null;
  const outer = frames.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a));
  // Everything else in the cluster must be a concentric copy of the frame (border + fill), not a diagram part.
  const tol = 6;
  for (const g of graphics) {
    if (g === outer) continue;
    const nested =
      g.bbox.x0 >= outer.bbox.x0 - 1 &&
      g.bbox.x1 <= outer.bbox.x1 + 1 &&
      g.bbox.y0 >= outer.bbox.y0 - 1 &&
      g.bbox.y1 <= outer.bbox.y1 + 1 &&
      g.bbox.x0 - outer.bbox.x0 <= tol &&
      outer.bbox.x1 - g.bbox.x1 <= tol &&
      g.bbox.y0 - outer.bbox.y0 <= tol &&
      outer.bbox.y1 - g.bbox.y1 <= tol;
    if (!nested) return null;
  }
  const inside = spans
    .filter(
      (s) =>
        s.cx >= outer.bbox.x0 &&
        s.cx <= outer.bbox.x1 &&
        s.cy >= outer.bbox.y0 &&
        s.cy <= outer.bbox.y1 &&
        s.span.rotationDeg !== 90 &&
        s.span.rotationDeg !== 270,
    )
    .sort((a, b) => a.span.yPt - b.span.yPt || a.span.xPt - b.span.xPt);
  if (inside.length === 0) return null;

  // Group into visual lines by baseline.
  const rows: SpanBox[][] = [];
  for (const s of inside) {
    const last = rows[rows.length - 1];
    const ref = last?.[0];
    if (last && ref && Math.abs(s.span.yPt - ref.span.yPt) <= Math.max(1.5, 0.35 * Math.max(ref.span.fontSizePt, s.span.fontSizePt))) {
      last.push(s);
    } else {
      rows.push([s]);
    }
  }
  for (const r of rows) r.sort((a, b) => a.span.xPt - b.span.xPt);
  if (rows.length < 3) return null;

  const rowText = (r: readonly SpanBox[]): string => {
    let out = '';
    let prevEnd: number | null = null;
    for (const s of r) {
      const t = s.text.replace(/\s+/g, ' ').trim();
      if (t === '') continue;
      if (prevEnd !== null) {
        const gap = s.span.xPt - prevEnd;
        const charW = s.span.fontSizePt * 0.5;
        if (gap > charW * 2.5) out += ' '.repeat(Math.min(8, Math.round(gap / charW)));
        else if (gap > s.span.fontSizePt * 0.12) out += ' ';
      }
      out += t;
      prevEnd = s.span.xPt + estimateSpanWidth(s.span, s.text);
    }
    return out;
  };
  const texts = rows.map(rowText);
  const nonEmpty = texts.filter((t) => t.trim() !== '');
  const avgLen = nonEmpty.reduce((n, t) => n + t.length, 0) / Math.max(1, nonEmpty.length);
  // Node-label boxes hold a few words; a listing holds several lines of running text.
  if (nonEmpty.length < 3 || avgLen < 14) return null;

  const fs = inside.reduce((n, s) => n + s.span.fontSizePt, 0) / inside.length;
  const charW = fs * 0.5;
  const pitches: number[] = [];
  for (let i = 1; i < rows.length; i++) pitches.push((rows[i]![0]!.span.yPt - rows[i - 1]![0]!.span.yPt));
  const sortedPitch = [...pitches].sort((a, b) => a - b);
  const medianPitch = sortedPitch[Math.floor(sortedPitch.length / 2)] ?? fs * 1.2;
  const left = Math.min(...rows.map((r) => r[0]!.span.xPt));

  const lines: string[] = [];
  rows.forEach((r, i) => {
    if (i > 0 && (pitches[i - 1] ?? 0) > medianPitch * 1.7) lines.push('');
    const indent = Math.min(24, Math.max(0, Math.round((r[0]!.span.xPt - left) / charW)));
    lines.push(' '.repeat(indent >= 2 ? indent : 0) + texts[i]!);
  });
  return { lines, spanIds: inside.map((s) => s.span.id) };
}

export function inferPageFigures(
  page: PdfA11yPageInput,
  captionLines: readonly FigureCaptionInput[],
): readonly FigureBlockNode[] {
  const matchedCaptions = captionLines
    .map((cap) => ({
      raw: cap,
      cleanedText: stripPua(cap.text).replace(/\s+/g, ' ').trim(),
    }))
    .filter((item) => FIGURE_CAPTION_RE.test(item.cleanedText));

  if (matchedCaptions.length === 0) return [];

  const allGraphics = (page.graphics ?? []).map(normalizeGraphic);
  const allImages = page.images ?? [];
  const allSpans = extractUsableSpans(page);
  const captionSpanIdSet = new Set<string>();
  for (const cap of matchedCaptions) {
    for (const id of cap.raw.spanIds) captionSpanIdSet.add(id);
  }
  const headingBoxes = detectHeadingStopLines(page, allSpans, allGraphics, captionSpanIdSet);

  // ---- per-caption geometry (column extent + hard stops at neighbouring captions / headings) ----
  interface CaptionCtx {
    readonly idx: number;
    readonly cap: FigureCaptionInput;
    readonly capText: string;
    readonly colX0: number;
    readonly colX1: number;
    readonly hardMinY: number;
    readonly hardMaxY: number;
  }
  const ctxs: CaptionCtx[] = [];
  for (let idx = 0; idx < matchedCaptions.length; idx++) {
    const entry = matchedCaptions[idx];
    if (!entry) continue;
    const cap = entry.raw;

    // Column-bounded horizontal extent: [caption.x0 - 40, caption.x1 + 40],
    // clipped at midpoint against horizontally adjacent captions in the same Y neighborhood.
    let colX0 = cap.bbox.x0 - 40;
    let colX1 = cap.bbox.x1 + 40;
    for (let j = 0; j < matchedCaptions.length; j++) {
      if (j === idx) continue;
      const other = matchedCaptions[j]?.raw;
      if (!other) continue;
      const yOverlap = overlap1D(cap.bbox.y0 - 260, cap.bbox.y1 + 260, other.bbox.y0 - 40, other.bbox.y1 + 40);
      if (yOverlap <= 0) continue;

      const otherX0 = other.bbox.x0 - 40;
      const otherX1 = other.bbox.x1 + 40;
      const capCx = (cap.bbox.x0 + cap.bbox.x1) * 0.5;
      const otherCx = (other.bbox.x0 + other.bbox.x1) * 0.5;

      // Only clip horizontally if captions sit side-by-side (overlapping Y bands or non-overlapping X)
      const capXOverlap = overlap1D(cap.bbox.x0, cap.bbox.x1, other.bbox.x0, other.bbox.x1);
      if (capXOverlap === 0 && overlap1D(colX0, colX1, otherX0, otherX1) > 0) {
        if (otherCx > capCx) {
          colX1 = Math.min(colX1, (cap.bbox.x1 + other.bbox.x0) * 0.5);
        } else {
          colX0 = Math.max(colX0, (other.bbox.x1 + cap.bbox.x0) * 0.5);
        }
      }
    }

    // Hard vertical stops: a graphic may not cross the next caption or heading in this column.
    let hardMinY = -Infinity;
    let hardMaxY = Infinity;
    for (let j = 0; j < matchedCaptions.length; j++) {
      if (j === idx) continue;
      const other = matchedCaptions[j]?.raw;
      if (!other) continue;
      if (overlap1D(colX0, colX1, other.bbox.x0, other.bbox.x1) <= 0) continue;
      if (other.bbox.y1 <= cap.bbox.y0) {
        hardMinY = Math.max(hardMinY, other.bbox.y1);
      } else if (other.bbox.y0 >= cap.bbox.y1) {
        hardMaxY = Math.min(hardMaxY, other.bbox.y0);
      }
    }
    for (const hBox of headingBoxes) {
      if (overlap1D(colX0, colX1, hBox.x0, hBox.x1) <= 0) continue;
      if (hBox.y1 <= cap.bbox.y0) {
        hardMinY = Math.max(hardMinY, hBox.y1);
      } else if (hBox.y0 >= cap.bbox.y1) {
        hardMaxY = Math.min(hardMaxY, hBox.y0);
      }
    }
    ctxs.push({ idx, cap, capText: entry.cleanedText, colX0, colX1, hardMinY, hardMaxY });
  }

  // ---- one-to-one caption <-> graphic assignment (closest pair first) ----
  interface Choice {
    readonly side: 'above' | 'below';
    readonly gap: number;
    readonly graphics: readonly NormalizedGraphic[];
    readonly images: readonly PdfA11yImageInput[];
  }
  const WINDOW = 260;
  const claimedGraphics = new Set<NormalizedGraphic>();
  const claimedImages = new Set<PdfA11yImageInput>();

  /** Best side for one caption among the graphics/images no closer caption has claimed. */
  const choose = (c: CaptionCtx): Choice | null => {
    const { cap } = c;
    const inCol = (b: PdfA11yBBox): boolean => belongsToColumn(b, c.colX0, c.colX1);
    // A graphic belongs to a side when its edge nearest the caption lies within the window
    // (a tall boxed listing is allowed to extend further away) and it does not cross a hard stop.
    const above = <T extends { bbox: PdfA11yBBox }>(items: readonly T[]): T[] =>
      items.filter(
        (g) => inCol(g.bbox) && g.bbox.y1 <= cap.bbox.y0 + 4 && g.bbox.y1 >= cap.bbox.y0 - WINDOW && g.bbox.y0 >= c.hardMinY - 2,
      );
    const below = <T extends { bbox: PdfA11yBBox }>(items: readonly T[]): T[] =>
      items.filter(
        (g) => inCol(g.bbox) && g.bbox.y0 >= cap.bbox.y1 - 4 && g.bbox.y0 <= cap.bbox.y1 + WINDOW && g.bbox.y1 <= c.hardMaxY + 2,
      );
    const freeG = allGraphics.filter((g) => !claimedGraphics.has(g));
    const freeI = allImages.filter((i) => !claimedImages.has(i));
    const aG = above(freeG);
    const aI = above(freeI);
    const bG = below(freeG);
    const bI = below(freeI);
    const aboveCount = aG.length + aI.length;
    const belowCount = bG.length + bI.length;
    if (aboveCount === 0 && belowCount === 0) return null;
    const aboveGap =
      aboveCount === 0
        ? Infinity
        : Math.max(0, cap.bbox.y0 - Math.max(...aG.map((g) => g.bbox.y1), ...aI.map((i) => i.bbox.y1)));
    const belowGap =
      belowCount === 0
        ? Infinity
        : Math.max(0, Math.min(...bG.map((g) => g.bbox.y0), ...bI.map((i) => i.bbox.y0)) - cap.bbox.y1);
    // Prefer the graphic above (figure captions usually sit below) unless the one below is clearly closer.
    const side: 'above' | 'below' = belowCount > 0 && (aboveCount === 0 || belowGap + 8 < aboveGap) ? 'below' : 'above';
    return side === 'above'
      ? { side, gap: aboveGap, graphics: aG, images: aI }
      : { side, gap: belowGap, graphics: bG, images: bI };
  };

  const assigned = new Map<number, Choice>();
  const pending = new Set(ctxs.map((c) => c.idx));
  while (pending.size > 0) {
    let best: { c: CaptionCtx; choice: Choice } | null = null;
    for (const c of ctxs) {
      if (!pending.has(c.idx)) continue;
      const choice = choose(c);
      if (choice === null) continue;
      if (best === null || choice.gap < best.choice.gap) best = { c, choice };
    }
    if (best === null) break;
    assigned.set(best.c.idx, best.choice);
    pending.delete(best.c.idx);
    for (const g of best.choice.graphics) claimedGraphics.add(g);
    for (const i of best.choice.images) claimedImages.add(i);
  }

  const results: FigureBlockNode[] = [];

  for (const c of ctxs) {
    const { idx, cap, capText } = c;
    const choice = assigned.get(idx);
    const clusterGraphics: readonly NormalizedGraphic[] = choice?.graphics ?? [];
    const clusterImages: readonly PdfA11yImageInput[] = choice?.images ?? [];

    const clusterBoxes: PdfA11yBBox[] = [
      cap.bbox,
      ...clusterGraphics.map((g) => g.bbox),
      ...clusterImages.map((img) => img.bbox),
    ];
    const clusterBBox = unionBBox(clusterBoxes);

    const clusterSpans = allSpans.filter(
      (s) =>
        !captionSpanIdSet.has(s.span.id) &&
        s.cx >= clusterBBox.x0 - 2 &&
        s.cx <= clusterBBox.x1 + 2 &&
        s.cy >= clusterBBox.y0 - 2 &&
        s.cy <= clusterBBox.y1 + 2,
    );

    const hasHLine = clusterGraphics.some((g) => g.isHLine);
    const hasVLine = clusterGraphics.some((g) => g.isVLine);
    const hasOrthogonalAxes = hasHLine && hasVLine;
    const bars = hasOrthogonalAxes ? countChartBars(clusterGraphics) : [];
    const hasCurves = clusterGraphics.some((g) => g.raw.kind === 'curve-bbox');

    let figureKind: 'figure' | 'chart' | 'diagram' = 'figure';
    let alt = `Inferred figure — ${capText}`;
    let rule = 'caption-figure';
    let confidence = 0.8;
    const extraSpanIds: string[] = [];
    let textLines: string[] | undefined;
    let nodes: string[] | undefined;

    const listing =
      clusterImages.length === 0 && !(hasOrthogonalAxes && bars.length >= 2)
        ? extractBoxedListing(clusterGraphics, clusterSpans)
        : null;

    if (listing !== null) {
      textLines = listing.lines;
      alt = `Inferred listing (${listing.lines.filter((l) => l.trim() !== '').length} lines) — ${capText}`;
      rule = 'caption-listing';
      confidence = 0.86;
      extraSpanIds.push(...listing.spanIds);
    } else if (hasOrthogonalAxes && bars.length >= 2) {
      figureKind = 'chart';
      alt = `Inferred bar chart (${bars.length} bars) — ${capText}`;
      rule = 'caption-bar-chart';
      confidence = 0.86;
    } else {
      const { labels: nodeLabels, nodeSpanIds } = extractDiagramNodes(clusterGraphics, clusterSpans);
      if (nodeLabels.length >= 2 || (nodeLabels.length >= 1 && hasCurves)) {
        figureKind = 'diagram';
        const preview = nodeLabels.slice(0, 8).join(', ');
        const suffix = nodeLabels.length > 8 ? ', ...' : '';
        alt = `Inferred diagram (nodes: ${preview}${suffix}) — ${capText}`;
        rule = 'caption-diagram';
        confidence = 0.84;
        extraSpanIds.push(...nodeSpanIds);
        nodes = nodeLabels;
      } else if (hasOrthogonalAxes && hasCurves) {
        figureKind = 'chart';
        alt = `Inferred chart — ${capText}`;
        rule = 'caption-chart';
        confidence = 0.82;
      } else {
        const cleanImgAlts = clusterImages
          .map((img) => (img.alt !== undefined ? cleanLabel(img.alt) : null))
          .filter((a): a is string => a !== null);
        if (cleanImgAlts.length > 0) {
          alt = `Inferred figure (${cleanImgAlts.join('; ')}) — ${capText}`;
        }
      }
    }

    // Chart / picture figures render their labels inside the figure region (Reader draws the graphic with its text),
    // so those labels are consumed here instead of being emitted again as body paragraphs.
    if (figureKind === 'chart' || (figureKind === 'diagram' && clusterImages.length > 0)) {
      // Only labels inside the graphics' own extent (never the caption-inflated cluster box, which can reach body text).
      const gBoxes = [...clusterGraphics.map((g) => g.bbox), ...clusterImages.map((img) => img.bbox)];
      if (gBoxes.length > 0) {
        const gb = unionBBox(gBoxes);
        for (const s of clusterSpans) {
          if (s.cx >= gb.x0 - 2 && s.cx <= gb.x1 + 2 && s.cy >= gb.y0 - 2 && s.cy <= gb.y1 + 2) extraSpanIds.push(s.span.id);
        }
      }
    }

    const spanIds = Array.from(new Set([...cap.spanIds, ...extraSpanIds]));
    const hadImageAlt = clusterImages.some((img) => img.alt !== undefined && cleanLabel(img.alt) !== null);
    const altMissing = !hadImageAlt && figureKind === 'figure' && textLines === undefined;

    results.push({
      kind: 'figure',
      id: `fig-p${page.pageNumber}-${idx + 1}`,
      figureKind,
      alt,
      caption: capText,
      ...(textLines !== undefined ? { textLines } : {}),
      ...(nodes !== undefined ? { nodes } : {}),
      ...(altMissing ? { altMissing: true } : {}),
      provenance: {
        source: 'inferred',
        confidence,
        rule,
        pageNumber: page.pageNumber,
        bbox: clusterBBox,
        spanIds,
      },
    });
  }

  return results;
}

/** Tag raster images not already consumed by caption pairing (large enough to be figures). */
export function inferStandaloneImageFigures(
  page: PdfA11yPageInput,
  consumedImageIds: ReadonlySet<string>,
): readonly FigureBlockNode[] {
  const results: FigureBlockNode[] = [];
  let idx = 0;
  for (const img of page.images ?? []) {
    if (consumedImageIds.has(img.id)) continue;
    const w = Math.abs(img.bbox.x1 - img.bbox.x0);
    const h = Math.abs(img.bbox.y1 - img.bbox.y0);
    if (w < 28 || h < 28) continue;
    // Stacked copies of one picture (blend-mode layers, shadow/mask pairs) are one figure, not N identical ones.
    if (
      results.some(
        (r) =>
          Math.abs(r.provenance.bbox.x0 - img.bbox.x0) <= 1.5 &&
          Math.abs(r.provenance.bbox.y0 - img.bbox.y0) <= 1.5 &&
          Math.abs(r.provenance.bbox.x1 - img.bbox.x1) <= 1.5 &&
          Math.abs(r.provenance.bbox.y1 - img.bbox.y1) <= 1.5,
      )
    ) {
      continue;
    }
    const cleaned = img.alt !== undefined ? cleanLabel(img.alt) : null;
    const altMissing = cleaned === null;
    const alt = cleaned ?? 'Figure without alternative text';
    results.push({
      kind: 'figure',
      id: `img-p${page.pageNumber}-${idx + 1}`,
      figureKind: 'figure',
      alt,
      ...(altMissing ? { altMissing: true } : {}),
      provenance: {
        source: 'inferred',
        confidence: altMissing ? 0.62 : 0.78,
        rule: 'standalone-image',
        pageNumber: page.pageNumber,
        bbox: img.bbox,
        spanIds: [],
      },
    });
    idx += 1;
  }
  return results;
}

