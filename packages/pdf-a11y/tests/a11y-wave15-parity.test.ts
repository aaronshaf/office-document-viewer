import { describe, expect, it } from 'vitest';

import { inferPdfAccessibility } from '../src/index.js';
import { extractOrderedLines } from '../src/layout.js';
import { detectTablesOnPage } from '../src/tables.js';
import type { PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';

function span(
  id: string,
  text: string,
  x: number,
  y: number,
  extra: Partial<PdfA11ySpanInput> = {},
): PdfA11ySpanInput {
  return {
    id,
    text,
    xPt: x,
    yPt: y,
    fontSizePt: extra.fontSizePt ?? 12,
    widthPt: extra.widthPt ?? Math.max(8, [...text].length * 6),
    ...extra,
  };
}

function page(spans: PdfA11ySpanInput[], extra: Partial<PdfA11yPageInput> = {}): PdfA11yPageInput {
  return { pageNumber: 1, widthPt: 612, heightPt: 792, spans, ...extra };
}

describe('wave 15 RTL tables, TOC rows, and drop caps', () => {
  it('reads a bordered RTL grid right-to-left and splices punctuation inside multi-line cells', () => {
    const ruled = page(
      [
        // Repeated stub in the visual-left column, on both rows. Not a column header.
        span('s0', 'בר םולש', 140, 118, { widthPt: 46, bold: true }),
        span('s0c', ',', 134, 118, { widthPt: 5, bold: true }),
        span('s1', 'בר םולש', 140, 158, { widthPt: 46, bold: true }),
        span('s1c', ',', 134, 158, { widthPt: 5, bold: true }),
        // Visual-right cell, row 0: the same greeting (logical column 0).
        span('r0', 'בר םולש', 320, 118, { widthPt: 46, bold: true }),
        span('r0c', ',', 314, 118, { widthPt: 5, bold: true }),
        // Visual-right cell, row 1. Line 1: comma painted inside a wide visual run.
        // Line 2: a word that only touches the next run; the space lives in that run.
        span('host', 'וניבת לודגה', 300, 152, { widthPt: 88 }),
        span('comma', ',', 348, 152, { widthPt: 4 }),
        span('edge', 'תרבוגו', 258, 168, { widthPt: 40 }),
        span('tail', ' תכלוה', 298, 168, { widthPt: 50 }),
      ],
      {
        graphics: [
          { kind: 'h-line', bbox: { x0: 100, y0: 100, x1: 420, y1: 101 } },
          { kind: 'h-line', bbox: { x0: 100, y0: 140, x1: 420, y1: 141 } },
          { kind: 'h-line', bbox: { x0: 100, y0: 180, x1: 420, y1: 181 } },
          { kind: 'v-line', bbox: { x0: 100, y0: 100, x1: 101, y1: 180 } },
          { kind: 'v-line', bbox: { x0: 250, y0: 100, x1: 251, y1: 180 } },
          { kind: 'v-line', bbox: { x0: 420, y0: 100, x1: 421, y1: 180 } },
        ],
      },
    );
    const { tables } = detectTablesOnPage(ruled, 12);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.dir).toBe('rtl');
    expect(table.rows[0]?.isHeaderRow).toBe(false);
    // Logical column 0 is the visual-right cell.
    expect(table.rows[0]?.cells[0]?.text).toBe('שלום רב,');
    expect(table.rows[0]?.cells[1]?.text).toBe('שלום רב,');
    const prose = table.rows[1]?.cells[0]?.text ?? '';
    expect(prose).toContain('הגדול, תבינו');
    expect(prose).toContain('וגוברת');
    expect(prose).not.toContain('הולכתוגוברת');
    expect(prose.startsWith(',')).toBe(false);
  });

  it('keeps a drop cap from pulling later body lines and the facing column into one row', () => {
    const spans: PdfA11ySpanInput[] = [
      span('drop', 'T', 72, 128, { fontSizePt: 28, widthPt: 22 }),
    ];
    for (let i = 0; i < 4; i++) {
      spans.push(span(`L${i}`, `Alpha line ${i} stays here`, 100, 100 + i * 14, { fontSizePt: 10, widthPt: 150 }));
      spans.push(span(`R${i}`, `Beta line ${i} stays here`, 340, 100 + i * 14, { fontSizePt: 10, widthPt: 150 }));
    }
    const { lines } = extractOrderedLines(page(spans));
    const texts = lines.map((l) => l.text);
    expect(texts.some((t) => t.includes('Alpha') && t.includes('Beta'))).toBe(false);
    expect(texts.some((t) => t.includes('Alpha line 0') && t.includes('Alpha line 1'))).toBe(false);
    expect(texts.some((t) => t.includes('Alpha line 0'))).toBe(true);
    expect(texts.some((t) => t.includes('Beta line 3'))).toBe(true);
    const withCap = texts.filter((t) => t.includes('T'));
    expect(withCap.length).toBe(1);
    expect(withCap[0]).not.toMatch(/line 0.*line 1|line 1.*line 0/);
  });

  it('keeps TOC leader-gap rows and glossary tab rows as separate blocks', () => {
    const spans: PdfA11ySpanInput[] = [
      span('a', 'Abstract', 72, 100, { widthPt: 62 }),
      span('ai', 'i', 520, 100, { widthPt: 6 }),
      span('b', 'Acknowledgement (optional)', 72, 118, { widthPt: 180 }),
      span('bi', 'ii', 508, 118, { widthPt: 12 }),
      span('c', '2.1 xxx', 90, 146, { widthPt: 48 }),
      span('d', '2.2 xxx', 90, 164, { widthPt: 48 }),
      span('g0', '2G', 72, 210, { widthPt: 18 }),
      span('g0d', 'Second Generation', 180, 210, { widthPt: 120 }),
      span('g1', '3G', 72, 228, { widthPt: 18 }),
      span('g1d', 'Third Generation', 180, 228, { widthPt: 110 }),
      span('g2', 'AP', 72, 246, { widthPt: 18 }),
      span('g2d', 'Access Point', 180, 246, { widthPt: 80 }),
      span('g3', 'BS', 72, 264, { widthPt: 18 }),
      span('g3d', 'Base Station', 180, 264, { widthPt: 80 }),
    ];
    const doc = inferPdfAccessibility({ pages: [page(spans)] });
    const blocks = doc.pages[0]?.blocks ?? [];
    const texts = blocks.map((block) => {
      if (block.kind === 'table') return block.rows.map((r) => r.cells.map((c) => c.text).join(' | ')).join(' / ');
      if (block.kind === 'list') return block.items.map((item) => item.text).join(' ');
      return block.text;
    });
    expect(texts.some((t) => t.includes('2G') && t.includes('3G'))).toBe(false);
    expect(texts.some((t) => /abstract i/i.test(t) && /acknowledgement/i.test(t))).toBe(false);
    expect(texts.some((t) => /abstract i$/i.test(t.trim()) || t.trim() === 'Abstract i')).toBe(true);
    expect(texts.some((t) => t.includes('2.1 xxx') && t.includes('2.2 xxx'))).toBe(false);
    expect(texts.some((t) => t.includes('2.1 xxx'))).toBe(true);
    expect(texts.some((t) => /2G Second Generation/i.test(t))).toBe(true);
    expect(blocks.some((b) => b.kind === 'table')).toBe(false);
  });
});
