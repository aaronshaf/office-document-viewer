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

  const results: FigureBlockNode[] = [];

  for (let idx = 0; idx < matchedCaptions.length; idx++) {
    const entry = matchedCaptions[idx];
    if (!entry) continue;
    const cap = entry.raw;
    const capText = entry.cleanedText;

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

    // Vertical window bounds (<= 260pt above/below, stopping at next caption or heading)
    let minY = cap.bbox.y0 - 260;
    let maxY = cap.bbox.y1 + 260;

    for (let j = 0; j < matchedCaptions.length; j++) {
      if (j === idx) continue;
      const other = matchedCaptions[j]?.raw;
      if (!other) continue;
      if (overlap1D(colX0, colX1, other.bbox.x0, other.bbox.x1) <= 0) continue;
      if (other.bbox.y1 <= cap.bbox.y0) {
        minY = Math.max(minY, other.bbox.y1);
      } else if (other.bbox.y0 >= cap.bbox.y1) {
        maxY = Math.min(maxY, other.bbox.y0);
      }
    }

    for (const hBox of headingBoxes) {
      if (overlap1D(colX0, colX1, hBox.x0, hBox.x1) <= 0) continue;
      if (hBox.y1 <= cap.bbox.y0) {
        minY = Math.max(minY, hBox.y1);
      } else if (hBox.y0 >= cap.bbox.y1) {
        maxY = Math.min(maxY, hBox.y0);
      }
    }

    const colGraphics = allGraphics.filter((g) => belongsToColumn(g.bbox, colX0, colX1));
    const colImages = allImages.filter((img) => belongsToColumn(img.bbox, colX0, colX1));

    const aboveGraphics = colGraphics.filter((g) => g.bbox.y1 <= cap.bbox.y0 + 4 && g.bbox.y0 >= minY - 2);
    const aboveImages = colImages.filter((img) => img.bbox.y1 <= cap.bbox.y0 + 4 && img.bbox.y0 >= minY - 2);
    const belowGraphics = colGraphics.filter((g) => g.bbox.y0 >= cap.bbox.y1 - 4 && g.bbox.y1 <= maxY + 2);
    const belowImages = colImages.filter((img) => img.bbox.y0 >= cap.bbox.y1 - 4 && img.bbox.y1 <= maxY + 2);

    const aboveCount = aboveGraphics.length + aboveImages.length;
    const belowCount = belowGraphics.length + belowImages.length;

    let chosenSide: 'above' | 'below' = 'above';
    if (aboveCount === 0 && belowCount > 0) {
      chosenSide = 'below';
    } else if (aboveCount > 0 && belowCount > 0) {
      const aboveMaxY = Math.max(
        ...aboveGraphics.map((g) => g.bbox.y1),
        ...aboveImages.map((img) => img.bbox.y1),
      );
      const belowMinY = Math.min(
        ...belowGraphics.map((g) => g.bbox.y0),
        ...belowImages.map((img) => img.bbox.y0),
      );
      const aboveGap = Math.max(0, cap.bbox.y0 - aboveMaxY);
      const belowGap = Math.max(0, belowMinY - cap.bbox.y1);
      if (belowGap + 8 < aboveGap) {
        chosenSide = 'below';
      }
    }

    const clusterGraphics = chosenSide === 'above' ? aboveGraphics : belowGraphics;
    const clusterImages: readonly PdfA11yImageInput[] = chosenSide === 'above' ? aboveImages : belowImages;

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

    if (hasOrthogonalAxes && bars.length >= 2) {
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

    const spanIds = Array.from(new Set([...cap.spanIds, ...extraSpanIds]));
    const hadImageAlt = clusterImages.some((img) => img.alt !== undefined && cleanLabel(img.alt) !== null);
    const altMissing = !hadImageAlt && figureKind === 'figure';

    results.push({
      kind: 'figure',
      id: `fig-p${page.pageNumber}-${idx + 1}`,
      figureKind,
      alt,
      caption: capText,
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

