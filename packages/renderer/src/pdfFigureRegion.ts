import type { PdfPage, PdfRect } from '@office-document-viewer/core';

/** CSS px per PDF point (CSS `pt` = 4/3 px). */
export const PX_PER_PT = 96 / 72;

export interface PdfFigureRegion {
  /** Page-point rectangle the figure is cropped to (graphics + their labels, caption excluded). */
  readonly crop: PdfRect;
  readonly imageIdx: readonly number[];
  readonly pathIdx: readonly number[];
  readonly spanIdx: readonly number[];
}

const NUM_RE = /-?\d*\.?\d+(?:e[-+]?\d+)?/gi;

/** Approximate bounding box of an SVG path `d` (all coordinate pairs; clipped by `clipRect` when present). */
export function pathBBox(d: string, clipRect?: readonly number[]): PdfRect | undefined {
  const nums = d.match(NUM_RE);
  if (nums === null || nums.length < 2) return undefined;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const x = Number(nums[i]);
    const y = Number(nums[i + 1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (!(x1 >= x0) || !(y1 >= y0)) return undefined;
  if (clipRect !== undefined && clipRect.length >= 4) {
    x0 = Math.max(x0, clipRect[0]!);
    y0 = Math.max(y0, clipRect[1]!);
    x1 = Math.min(x1, clipRect[2]!);
    y1 = Math.min(y1, clipRect[3]!);
    if (!(x1 >= x0) || !(y1 >= y0)) return undefined;
  }
  return { x0, y0, x1, y1 };
}

function intersects(a: PdfRect, b: PdfRect): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

const CAPTION_LABEL_RE = /^(?:Figure|Fig\.?|FIGURE|FIG\.?)\s*\d+/;

/** A text span that is part of the caption (long enough to be unambiguous, or the "Figure N." label itself). */
function isCaptionSpan(text: string, cap: string): boolean {
  if (cap === '') return false;
  const t = norm(text);
  if (t.length >= 12 && cap.includes(t)) return true;
  return CAPTION_LABEL_RE.test(t) && cap.startsWith(t.replace(/\s+$/, ''));
}

function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Which page content belongs to a graphical figure and the crop rectangle to show.
 * Returns `undefined` when the figure rect holds no images or vector paths (text-only figures stay as before).
 * Caption text is excluded from the crop (it renders as the HTML `<figcaption>`).
 */
export function computeFigureRegion(
  page: PdfPage,
  rect: PdfRect,
  caption: string | undefined,
  isVisible: (ocgId: string | undefined) => boolean = () => true,
): PdfFigureRegion | undefined {
  const pageArea = Math.max(1, page.widthPt * page.heightPt);
  const imageIdx: number[] = [];
  const owned: PdfRect[] = [];
  page.images.forEach((img, i) => {
    if (!isVisible(img.ocgId)) return;
    const r = { x0: img.xPt, y0: img.yPt, x1: img.xPt + img.widthPt, y1: img.yPt + img.heightPt };
    if (intersects(r, rect)) {
      imageIdx.push(i);
      owned.push(r);
    }
  });
  const pathIdx: number[] = [];
  page.paths.forEach((p, i) => {
    if (!isVisible(p.ocgId)) return;
    const b = pathBBox(p.d, p.clipRect as readonly number[] | undefined);
    if (b === undefined || !intersects(b, rect)) return;
    // Page-sized backdrops (white fills, frames) are not part of a figure.
    if ((b.x1 - b.x0) * (b.y1 - b.y0) > pageArea * 0.8) return;
    pathIdx.push(i);
    owned.push(b);
  });
  if (imageIdx.length === 0 && pathIdx.length === 0) return undefined;

  const cap = caption !== undefined ? norm(caption) : '';
  const capSpans = new Set<number>();
  page.textSpans.forEach((s, i) => {
    if (!isVisible(s.ocgId)) return;
    const cy = s.yPt - s.fontSizePt * 0.3;
    const cx = s.xPt + (s.widthPt ?? 0) / 2;
    if (cx < rect.x0 - 2 || cx > rect.x1 + 2 || cy < rect.y0 - 2 || cy > rect.y1 + 2) return;
    if (isCaptionSpan(s.text, cap)) capSpans.add(i);
  });

  // Crop away the caption side so the figure shows only its graphics + labels.
  // The inferred rect can be tighter than the graphics it owns: grow it to cover them (within the page).
  let { x0, y0, x1, y1 } = rect;
  for (const b of owned) {
    x0 = Math.max(0, Math.min(x0, b.x0));
    y0 = Math.max(0, Math.min(y0, b.y0));
    x1 = Math.min(page.widthPt, Math.max(x1, b.x1));
    y1 = Math.min(page.heightPt, Math.max(y1, b.y1));
  }
  if (capSpans.size > 0) {
    const tops = [...capSpans].map((i) => page.textSpans[i]!.yPt - page.textSpans[i]!.fontSizePt);
    const bottoms = [...capSpans].map((i) => page.textSpans[i]!.yPt + page.textSpans[i]!.fontSizePt * 0.3);
    const capTop = Math.min(...tops);
    const capBottom = Math.max(...bottoms);
    if ((capTop + capBottom) / 2 > (rect.y0 + rect.y1) / 2) y1 = Math.min(y1, capTop - 1);
    else y0 = Math.max(y0, capBottom + 1);
  }
  if (!(y1 > y0) || !(x1 > x0)) return undefined;
  const crop = { x0, y0, x1, y1 };
  const spanIdx: number[] = [];
  page.textSpans.forEach((s, i) => {
    if (!isVisible(s.ocgId) || capSpans.has(i)) return;
    const cy = s.yPt - s.fontSizePt * 0.3;
    const cx = s.xPt + (s.widthPt ?? 0) / 2;
    if (cx < x0 - 2 || cx > x1 + 2 || cy < y0 - 2 || cy > y1 + 2) return;
    if (isCaptionSpan(s.text, cap)) return;
    spanIdx.push(i);
  });
  return { crop, imageIdx, pathIdx, spanIdx };
}

/** Display size (CSS px) of a figure crop: natural size, shrunk to the column width and a max height. */
export function figureDisplaySize(
  cropWidthPt: number,
  cropHeightPt: number,
  maxWidthPx: number,
  maxHeightPx: number,
): { readonly widthPx: number; readonly heightPx: number; readonly scale: number } {
  const w = cropWidthPt * PX_PER_PT;
  const h = cropHeightPt * PX_PER_PT;
  const scale = Math.min(1, maxWidthPx / w, maxHeightPx / h);
  return { widthPx: w * scale, heightPx: h * scale, scale };
}

/** Raster pixels needed to keep an embedded bitmap sharp at a displayed size (capped). */
export function neededRasterPixels(displayWidthPx: number, dpr: number, cap = 4096): number {
  return Math.min(cap, Math.ceil(displayWidthPx * Math.max(1, dpr)));
}
