import { describe, expect, it } from 'vitest';
import type { PdfPage } from '@office-document-viewer/core';
import {
  PX_PER_PT,
  computeFigureRegion,
  figureDisplaySize,
  neededRasterPixels,
  pathBBox,
} from '../src/pdfFigureRegion.js';

const span = (text: string, x: number, y: number) => ({ text, xPt: x, yPt: y, fontSizePt: 9, fontFamily: 'x', widthPt: 20 });

function page(): PdfPage {
  return {
    pageNumber: 1,
    widthPt: 612,
    heightPt: 792,
    images: [{ assetId: 'a', xPt: 100, yPt: 100, widthPt: 10, heightPt: 50, pixelWidth: 40, pixelHeight: 200 }],
    paths: [
      { d: 'M100 160L300 160', stroke: '#000' },
      { d: 'M0 0L612 0L612 792L0 792Z', fill: '#fff' }, // page backdrop: ignored
      { d: 'M100 500L200 500', stroke: '#000' }, // far away: ignored
    ],
    textSpans: [span('0.5x', 80, 150), span('Figure 1. A chart caption', 100, 200), span('Body text far away', 100, 400)],
  } as unknown as PdfPage;
}

describe('pathBBox', () => {
  it('spans all coordinate pairs and honours clipRect', () => {
    expect(pathBBox('M10 20L30 5')).toEqual({ x0: 10, y0: 5, x1: 30, y1: 20 });
    expect(pathBBox('M0 0L100 100', [10, 10, 50, 50])).toEqual({ x0: 10, y0: 10, x1: 50, y1: 50 });
    expect(pathBBox('M0 0L1 1', [10, 10, 50, 50])).toBeUndefined();
  });
});

describe('computeFigureRegion', () => {
  const rect = { x0: 70, y0: 90, x1: 320, y1: 210 };
  it('collects images, paths and labels in the rect and crops the caption away', () => {
    const r = computeFigureRegion(page(), rect, 'Figure 1. A chart caption')!;
    expect(r.imageIdx).toEqual([0]);
    expect(r.pathIdx).toEqual([0]);
    expect(r.spanIdx).toEqual([0]); // label kept, caption + far body text excluded
    expect(r.crop.y1).toBeLessThan(200 - 9); // caption top
    expect(r.crop.y0).toBe(90);
  });
  it('returns undefined when the rect holds no graphics', () => {
    expect(computeFigureRegion(page(), { x0: 0, y0: 600, x1: 50, y1: 650 }, undefined)).toBeUndefined();
  });
  it('crops the top when the caption is above the figure', () => {
    const p = page();
    (p.textSpans as unknown as Array<ReturnType<typeof span>>)[1] = span('Figure 1. A chart caption', 100, 100);
    const r = computeFigureRegion(p, { x0: 70, y0: 85, x1: 320, y1: 210 }, 'Figure 1. A chart caption')!;
    expect(r.crop.y0).toBeGreaterThan(100);
  });
});

describe('figureDisplaySize / neededRasterPixels', () => {
  it('keeps natural size when it fits and preserves aspect ratio when shrinking', () => {
    const fit = figureDisplaySize(300, 100, 1000, 1000);
    expect(fit.scale).toBe(1);
    expect(fit.widthPx).toBeCloseTo(300 * PX_PER_PT);
    const s = figureDisplaySize(600, 300, 400, 1000);
    expect(s.widthPx).toBeCloseTo(400);
    expect(s.heightPx / s.widthPx).toBeCloseTo(0.5);
    const tall = figureDisplaySize(100, 1000, 1000, 500);
    expect(tall.heightPx).toBeCloseTo(500);
  });
  it('scales bitmap pixels by DPR with a cap', () => {
    expect(neededRasterPixels(500, 2)).toBe(1000);
    expect(neededRasterPixels(3000, 3)).toBe(4096);
    expect(neededRasterPixels(500, 0.5)).toBe(500);
  });
});
