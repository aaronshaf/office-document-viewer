import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseDocumentAsync } from '@office-document-viewer/core';
import { PX_PER_PT, computeFigureRegion, figureDisplaySize } from '../../../packages/renderer/src/pdfFigureRegion.js';

/** tracemonkey p.11: Figure 10 is 78 separate bar images + vector axes; Reader must treat them as ONE figure. */
const here = dirname(fileURLToPath(import.meta.url));
const pdfPath = join(here, '../../../apps/viewer/public/test-documents/pdfjs-tracemonkey.pdf');

describe('pdfjs-tracemonkey page 11 figure region', async () => {
  const doc: any = await parseDocumentAsync(new Uint8Array(readFileSync(pdfPath)));
  const page = doc.pages[10];
  const fig = page.inferredFigures.find((f: any) => f.caption?.startsWith('Figure 10.'));

  it('owns every bar image, the axes and the labels, and excludes the caption', () => {
    const r = computeFigureRegion(page, fig.rect, fig.caption)!;
    expect(r.imageIdx.length).toBe(page.images.length); // all 78 bars belong to the figure
    expect(r.pathIdx.length).toBeGreaterThan(50);
    expect(r.spanIdx.length).toBeGreaterThanOrEqual(9); // y-axis ticks + legend labels
    const captionTop = page.textSpans.find((s: any) => s.text === 'Figure 10.').yPt - 9;
    expect(r.crop.y1).toBeLessThanOrEqual(captionTop);
    expect(r.crop.x1 - r.crop.x0).toBeGreaterThan(450);
  });

  it('displays at column width and at most 70vh tall (sensible CSS size)', () => {
    const r = computeFigureRegion(page, fig.rect, fig.caption)!;
    const d = figureDisplaySize(r.crop.x1 - r.crop.x0, r.crop.y1 - r.crop.y0, 700, 0.7 * 900);
    expect(d.widthPx).toBeLessThanOrEqual(700);
    expect(d.heightPx).toBeLessThanOrEqual(0.7 * 900 + 0.01);
    expect(d.heightPx / d.widthPx).toBeCloseTo((r.crop.y1 - r.crop.y0) / (r.crop.x1 - r.crop.x0), 3);
    expect((r.crop.y1 - r.crop.y0) * PX_PER_PT).toBeLessThan(450);
  });

});
