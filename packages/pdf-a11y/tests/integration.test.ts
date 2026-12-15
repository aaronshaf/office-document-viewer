import { describe, expect, it } from 'vitest';
import { inferPdfAccessibility, renderAccessibleHtml } from '../src/index.js';
import { detectTablesOnPage } from '../src/tables.js';
import { labelPageWidgets } from '../src/widgets.js';
import type { PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';

const PUA_CHECK_RE = /[\uE000-\uF8FF\uFFF0-\uFFFF]/;

function span(
  id: string,
  text: string,
  xPt: number,
  yPt: number,
  extra: Partial<PdfA11ySpanInput> = {},
): PdfA11ySpanInput {
  const size = extra.fontSizePt ?? 10;
  return {
    id,
    text,
    xPt,
    yPt,
    fontSizePt: size,
    widthPt: extra.widthPt ?? Math.max(text.length * size * 0.52, 5),
    ...extra,
  };
}

function page(partial: Partial<PdfA11yPageInput>): PdfA11yPageInput {
  return {
    pageNumber: 1,
    widthPt: 612,
    heightPt: 792,
    spans: [],
    ...partial,
  };
}

describe('inferPdfAccessibility end-to-end', () => {
  it('produces semantic blocks, widgets, summary, and accessible HTML without PUA in inferred strings', () => {
    const doc = inferPdfAccessibility({
      lang: 'en',
      pages: [
        page({
          spans: [
            span('l1', '• First list item body', 72, 200, { fontSizePt: 11 }),
            span('l2', '• Second list item body', 72, 216, { fontSizePt: 11 }),
            span('zip-lbl', 'Zip code', 210, 488, { fontSizePt: 9 }),
          ],
          widgets: [
            {
              id: 'w1',
              fieldType: 'text',
              rect: { x0: 200, y0: 500, x1: 360, y1: 520 },
            },
          ],
        }),
      ],
    });

    expect(doc.pages[0]!.blocks.length).toBeGreaterThan(0);
    expect(doc.summary.listsInferred).toBeGreaterThan(0);
    expect(doc.pages[0]!.widgets[0]?.label).toBe('Zip code');
    expect(doc.pages[0]!.spanOrder.length).toBe(3);

    const html = renderAccessibleHtml(doc);
    expect(html).toContain('<section');
    expect(html).not.toMatch(PUA_CHECK_RE);
  });

  it('aligns table detection counts with detectTablesOnPage', () => {
    const tablePage = page({
      spans: [
        span('h0', 'Name', 60, 115),
        span('h1', 'Qty', 170, 115),
        span('r1', 'Apple', 60, 139),
        span('r2', '3', 170, 139),
      ],
      graphics: [
        { kind: 'rect', bbox: { x0: 50, y0: 100, x1: 250, y1: 124 }, shaded: true },
        { kind: 'rect', bbox: { x0: 50, y0: 99, x1: 250, y1: 100.5 }, filled: true },
        { kind: 'rect', bbox: { x0: 50, y0: 123, x1: 250, y1: 124.5 }, filled: true },
        { kind: 'rect', bbox: { x0: 50, y0: 147, x1: 250, y1: 148.5 }, filled: true },
        { kind: 'rect', bbox: { x0: 49, y0: 100, x1: 50.5, y1: 148 }, filled: true },
        { kind: 'rect', bbox: { x0: 149, y0: 100, x1: 150.5, y1: 148 }, filled: true },
        { kind: 'rect', bbox: { x0: 249, y0: 100, x1: 250.5, y1: 148 }, filled: true },
      ],
    });
    const { tables } = detectTablesOnPage(tablePage, 10);
    const merged = inferPdfAccessibility({ pages: [tablePage] });
    expect(merged.summary.tablesInferred).toBe(tables.length);
    expect(merged.pages[0]!.spanOrder.length).toBe(4);
    expect(
      labelPageWidgets(
        page({
          spans: [span('lbl', 'Email', 200, 108)],
          widgets: [{ id: 'e', fieldType: 'text', rect: { x0: 60, y0: 114, x1: 190, y1: 134 } }],
        }),
      )[0]?.label.length,
    ).toBeGreaterThan(0);
  });
});