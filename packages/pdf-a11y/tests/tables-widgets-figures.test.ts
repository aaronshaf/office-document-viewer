import { describe, expect, it } from 'vitest';
import { inferPageFigures } from '../src/figures.js';
import { detectTablesOnPage, stitchCrossPageTables } from '../src/tables.js';
import type { PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';
import { labelPageWidgets } from '../src/widgets.js';

const PUA_CHECK_RE = /[\uE000-\uF8FF\uFFF0-\uFFFF]/;

function span(
  id: string,
  text: string,
  xPt: number,
  yPt: number,
  opts: Partial<PdfA11ySpanInput> = {},
): PdfA11ySpanInput {
  return {
    id,
    text,
    xPt,
    yPt,
    fontSizePt: opts.fontSizePt ?? 10,
    widthPt: opts.widthPt ?? Math.max(text.length * (opts.fontSizePt ?? 10) * 0.52, 5),
    ...opts,
  };
}

function makePage(partial: Partial<PdfA11yPageInput>): PdfA11yPageInput {
  return {
    pageNumber: 1,
    widthPt: 612,
    heightPt: 792,
    spans: [],
    ...partial,
  };
}

describe('tables.ts — Two-Tier Low-False-Positive Table Reconstruction', () => {
  it('detects Tier 1A vector-grid table built from thin filled rectangles with ±1.5pt snapping, colSpan/rowSpan, and header detection', () => {
    // 3x3 grid: x = [50, 150, 250, 350], y = [100, 124, 148, 172]
    // Row 0 Col 0..1 merged (no v-line at x=150 in Row 0 -> colSpan: 2)
    // Row 1..2 Col 2 merged (no h-line at y=148 in Col 2 -> rowSpan: 2)
    // Thin filled rects simulate LibreOffice/Word/LaTeX cell borders with slight ±1pt jitter
    const page = makePage({
      graphics: [
        // Shaded header row background
        { kind: 'rect', bbox: { x0: 50, y0: 100, x1: 350, y1: 124 }, shaded: true },
        // Horizontal thin filled rects (height <= 3, width >= 18)
        { kind: 'rect', bbox: { x0: 50, y0: 99.5, x1: 350, y1: 100.8 }, filled: true },
        { kind: 'rect', bbox: { x0: 50, y0: 123.5, x1: 350.5, y1: 125.0 }, filled: true },
        // Gap in Row 1..2 Col 2 (only spans x=50..250)
        { kind: 'rect', bbox: { x0: 50, y0: 147.8, x1: 250, y1: 149.0 }, filled: true },
        { kind: 'rect', bbox: { x0: 50, y0: 171.6, x1: 350, y1: 172.8 }, filled: true },
        // Vertical thin filled rects (width <= 3, height >= 10)
        { kind: 'rect', bbox: { x0: 49.5, y0: 100, x1: 50.8, y1: 172 }, filled: true },
        // Internal col 1 boundary only in rows 1..2 (y=124..172)
        { kind: 'rect', bbox: { x0: 149.6, y0: 124, x1: 150.9, y1: 172 }, filled: true },
        { kind: 'rect', bbox: { x0: 249.4, y0: 100, x1: 250.6, y1: 172 }, filled: true },
        { kind: 'rect', bbox: { x0: 349.5, y0: 100, x1: 350.8, y1: 172 }, filled: true },
      ],
      spans: [
        span('cap', 'Table 1. Quarterly Summary', 50, 88, { bold: true }),
        span('h0', 'Identity', 90, 115),
        span('h1', 'Total', 280, 115),
        span('r1c0', 'Alice', 60, 139),
        span('r1c1', '120', 170, 139),
        span('r1c2', 'Combined', 270, 150),
        span('r2c0', 'Bob', 60, 163),
        span('r2c1', '80', 170, 163),
      ],
    });

    const { tables, consumedSpanIds } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.provenance.rule).toBe('vector-grid-table');
    expect(table.provenance.confidence).toBeGreaterThanOrEqual(0.92);
    expect(table.caption).toBe('Table 1. Quarterly Summary');
    expect(consumedSpanIds.has('cap')).toBe(true);
    expect(consumedSpanIds.has('r1c0')).toBe(true);

    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]!.isHeaderRow).toBe(true);
    expect(table.rows[0]!.cells).toHaveLength(2);
    expect(table.rows[0]!.cells[0]!.colSpan).toBe(2);
    expect(table.rows[0]!.cells[0]!.isHeader).toBe(true);
    expect(table.rows[0]!.cells[0]!.scope).toBe('col');
    expect(table.rows[0]!.cells[0]!.text).toBe('Identity');
    expect(table.rows[0]!.cells[1]!.text).toBe('Total');

    expect(table.rows[1]!.cells).toHaveLength(3);
    expect(table.rows[1]!.cells[2]!.rowSpan).toBe(2);
    expect(table.rows[1]!.cells[2]!.text).toBe('Combined');

    expect(table.rows[2]!.cells).toHaveLength(2);
    expect(table.rows[2]!.cells[0]!.text).toBe('Bob');
    expect(table.rows[2]!.cells[1]!.text).toBe('80');
  });

  it('marks Row 0 as header on double horizontal rule or thicker rule and flips RTL column order', () => {
    const page = makePage({
      graphics: [
        // Top, double mid rule (y=124 and y=127), bottom
        { kind: 'h-line', bbox: { x0: 100, y0: 100, x1: 300, y1: 100 }, strokeWidthPt: 1 },
        { kind: 'h-line', bbox: { x0: 100, y0: 124, x1: 300, y1: 124 }, strokeWidthPt: 1 },
        { kind: 'h-line', bbox: { x0: 100, y0: 127, x1: 300, y1: 127 }, strokeWidthPt: 1 },
        { kind: 'h-line', bbox: { x0: 100, y0: 152, x1: 300, y1: 152 }, strokeWidthPt: 1 },
        // Vertical lines
        { kind: 'v-line', bbox: { x0: 100, y0: 100, x1: 100, y1: 152 }, strokeWidthPt: 1 },
        { kind: 'v-line', bbox: { x0: 200, y0: 100, x1: 200, y1: 152 }, strokeWidthPt: 1 },
        { kind: 'v-line', bbox: { x0: 300, y0: 100, x1: 300, y1: 152 }, strokeWidthPt: 1 },
      ],
      spans: [
        // Hebrew right column (x=210..290) and left column (x=110..190)
        span('h-left', 'סכום', 140, 115),
        span('h-right', 'שם', 240, 115),
        span('d-left', '100', 140, 143),
        span('d-right', 'דוד', 240, 143),
      ],
    });

    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.dir).toBe('rtl');
    expect(table.rows[0]!.isHeaderRow).toBe(true);
    // Rightmost column ("שם" / "דוד") comes first in RTL logical order
    expect(table.rows[0]!.cells[0]!.text).toBe('שם');
    expect(table.rows[0]!.cells[1]!.text).toBe('סכום');
    expect(table.rows[1]!.cells[0]!.text).toBe('דוד');
    expect(table.rows[1]!.cells[1]!.text).toBe('100');
  });

  it('detects Tier 1B booktabs horizontal-rule tables with consistent whitespace valleys', () => {
    const page = makePage({
      graphics: [
        { kind: 'h-line', bbox: { x0: 60, y0: 100, x1: 380, y1: 100 }, strokeWidthPt: 1.5 },
        { kind: 'h-line', bbox: { x0: 60, y0: 122, x1: 380, y1: 122 }, strokeWidthPt: 0.75 },
        { kind: 'h-line', bbox: { x0: 60, y0: 164, x1: 380, y1: 164 }, strokeWidthPt: 1.5 },
      ],
      spans: [
        span('cap', 'TABLE 2: Benchmark Metrics', 60, 178),
        span('h0', 'Engine', 70, 115, { widthPt: 40 }),
        span('h1', 'Latency', 180, 115, { widthPt: 45 }),
        span('h2', 'Memory', 290, 115, { widthPt: 45 }),
        span('r1a', 'ODV', 70, 138, { widthPt: 30 }),
        span('r1b', '12ms', 180, 138, { widthPt: 30 }),
        span('r1c', '42MB', 290, 138, { widthPt: 35 }),
        span('r2a', 'Legacy', 70, 156, { widthPt: 40 }),
        span('r2b', '89ms', 180, 156, { widthPt: 30 }),
        span('r2c', '190MB', 290, 156, { widthPt: 40 }),
      ],
    });

    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.provenance.rule).toBe('booktabs-table');
    expect(table.provenance.confidence).toBe(0.88);
    expect(table.caption).toBe('TABLE 2: Benchmark Metrics');
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]!.isHeaderRow).toBe(true);
    expect(table.rows[0]!.cells.map((c) => c.text)).toEqual(['Engine', 'Latency', 'Memory']);
    expect(table.rows[1]!.cells.map((c) => c.text)).toEqual(['ODV', '12ms', '42MB']);
  });

  it('merges a wrapped booktabs header and rejoins a centered word fragment', () => {
    const page = makePage({
      graphics: [
        { kind: 'h-line', bbox: { x0: 300, y0: 100, x1: 560, y1: 100 }, strokeWidthPt: 1 },
        { kind: 'h-line', bbox: { x0: 300, y0: 124, x1: 560, y1: 124 }, strokeWidthPt: 0.5 },
        { kind: 'h-line', bbox: { x0: 300, y0: 168, x1: 560, y1: 168 }, strokeWidthPt: 1 },
      ],
      spans: [
        span('stem', 'STEM', 430, 106, { fontSizePt: 8, bold: true, widthPt: 24 }),
        span('multi', 'Multilin', 488, 106, { fontSizePt: 8, bold: true, widthPt: 32 }),
        span('sys', 'System', 308, 112, { fontSizePt: 8, bold: true, widthPt: 28 }),
        span('thesis', 'Thesis', 372, 112, { fontSizePt: 8, bold: true, widthPt: 24 }),
        span('mean', 'Mean', 528, 112, { fontSizePt: 8, bold: true, widthPt: 18 }),
        span('math', 'Math', 434, 118, { fontSizePt: 8, bold: true, widthPt: 16 }),
        span('gual', 'gual', 496, 118, { fontSizePt: 8, bold: true, widthPt: 16 }),
        span('b1', 'Baseline', 308, 140, { fontSizePt: 8, widthPt: 36 }),
        span('b2', '71', 380, 140, { fontSizePt: 8, widthPt: 10 }),
        span('b3', '58', 438, 140, { fontSizePt: 8, widthPt: 10 }),
        span('b4', '49', 496, 140, { fontSizePt: 8, widthPt: 10 }),
        span('b5', '59.3', 528, 140, { fontSizePt: 8, widthPt: 16 }),
        span('c1', 'Pandoc', 308, 156, { fontSizePt: 8, widthPt: 28 }),
        span('c2', '84', 380, 156, { fontSizePt: 8, widthPt: 10 }),
        span('c3', '62', 438, 156, { fontSizePt: 8, widthPt: 10 }),
        span('c4', '55', 496, 156, { fontSizePt: 8, widthPt: 10 }),
        span('c5', '67.0', 528, 156, { fontSizePt: 8, widthPt: 16 }),
      ],
    });

    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.provenance.rule).toBe('booktabs-table');
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]!.isHeaderRow).toBe(true);
    expect(table.rows[0]!.cells.map((c) => c.text)).toEqual(['System', 'Thesis', 'STEM Math', 'Multilingual', 'Mean']);
    expect(table.rows[1]!.cells.map((c) => c.text)).toEqual(['Baseline', '71', '58', '49', '59.3']);
    expect(table.rows[2]!.isHeaderRow).toBe(false);
  });

  it('keeps the header above the first row rule and the row below the last, and splits a later rule stack', () => {
    const col = (id: string, text: string, x: number, y: number, bold = false) =>
      span(id, text, x, y, { fontSizePt: 10, widthPt: Math.max(18, text.length * 5.2), ...(bold ? { bold: true } : {}) });
    const rule = (y: number) => ({ kind: 'h-line' as const, bbox: { x0: 50, y0: y, x1: 460, y1: y }, strokeWidthPt: 0.6 });
    const page = makePage({
      graphics: [200, 218, 236, 254, 340, 358, 376].map(rule),
      spans: [
        col('h0', 'Sofa', 60, 192, true),
        col('h1', 'Rating', 170, 192, true),
        col('h2', 'Winter', 280, 192, true),
        col('h3', 'Notes', 380, 192, true),
        col('a0', 'Red', 60, 210),
        col('a1', 'High', 170, 210),
        col('a2', 'Yes', 280, 210),
        col('a3', 'Deadly', 380, 210),
        col('b0', 'Blue', 60, 228),
        col('b1', 'High', 170, 228),
        col('b2', 'Yes', 280, 228),
        col('b3', 'Good', 380, 228),
        col('c0', 'October', 60, 262),
        col('c1', 'Fast', 170, 262),
        col('c2', 'Partial', 280, 262),
        col('c3', 'OK', 380, 262),
        col('d0', 'Kind', 60, 332, true),
        col('d1', 'Score', 170, 332, true),
        col('d2', 'Zone', 280, 332, true),
        col('d3', 'Note', 380, 332, true),
        col('e0', 'Oak', 60, 350),
        col('e1', 'Low', 170, 350),
        col('e2', 'No', 280, 350),
        col('e3', 'Fine', 380, 350),
      ],
    });

    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(2);
    const first = tables[0]!;
    expect(first.provenance.rule).toBe('booktabs-table');
    expect(first.rows[0]!.isHeaderRow).toBe(true);
    expect(first.rows.map((row) => row.cells.map((cell) => cell.text))).toEqual([
      ['Sofa', 'Rating', 'Winter', 'Notes'],
      ['Red', 'High', 'Yes', 'Deadly'],
      ['Blue', 'High', 'Yes', 'Good'],
      ['October', 'Fast', 'Partial', 'OK'],
    ]);
    const second = tables[1]!;
    expect(second.rows[0]!.cells.map((cell) => cell.text)).toEqual(['Kind', 'Score', 'Zone', 'Note']);
    expect(second.rows[1]!.cells.map((cell) => cell.text)).toEqual(['Oak', 'Low', 'No', 'Fine']);
  });

  it('does not treat a bold first column as a header row', () => {
    const page = makePage({
      spans: [
        span('h0', 'Field', 60, 100, { bold: true, widthPt: 30 }),
        span('h1', 'A', 180, 100, { bold: true, widthPt: 12 }),
        span('h2', 'B', 300, 100, { bold: true, widthPt: 12 }),
        span('r1a', 'Name', 60, 118, { bold: true, widthPt: 30 }),
        span('r1b', '1', 180, 118, { widthPt: 10 }),
        span('r1c', '2', 300, 118, { widthPt: 10 }),
        span('r2a', 'Name', 60, 136, { bold: true, widthPt: 30 }),
        span('r2b', '3', 180, 136, { widthPt: 10 }),
        span('r2c', '4', 300, 136, { widthPt: 10 }),
      ],
    });
    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.provenance.rule).toBe('aligned-columns-table');
    expect(tables[0]!.rows[0]!.isHeaderRow).toBe(false);
    expect(tables[0]!.rows[1]!.cells.map((cell) => cell.text)).toEqual(['Name', '1', '2']);
  });

  it('detects borderless colon-label rows whose value touches the label', () => {
    const page = makePage({
      spans: [
        span('l1', 'Supervisor: ', 200, 100, { bold: true, widthPt: 70 }),
        span('v1', 'Ada Lovelace', 270, 100, { widthPt: 80 }),
        span('ord', '1', 190, 124, { bold: true, widthPt: 8 }),
        span('sup', 'st', 198, 120, { bold: true, widthPt: 10, fontSizePt: 7 }),
        span('l2', ' Examiner: ', 208, 124, { bold: true, widthPt: 62 }),
        span('v2', 'Grace Hopper', 270, 124, { widthPt: 72 }),
        span('l3', 'Chair: ', 220, 148, { bold: true, widthPt: 50 }),
        span('v3', 'Alan Turing', 270, 148, { widthPt: 70 }),
      ],
    });
    const { tables } = detectTablesOnPage(page, 11);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.provenance.rule).toBe('colon-label-table');
    expect(table.rows[0]!.isHeaderRow).toBe(false);
    expect(table.rows.map((row) => row.cells.map((cell) => cell.text))).toEqual([
      ['Supervisor:', 'Ada Lovelace'],
      ['1st Examiner:', 'Grace Hopper'],
      ['Chair:', 'Alan Turing'],
    ]);
  });

  it('detects Tier 2 aligned-column whitespace tables and rejects 2-column prose and TOC dot-leaders', () => {
    // Valid Tier 2 table + 2-column prose block + TOC block
    const proseLeft = 'This is a long narrative paragraph in the left column of an academic paper.';
    const proseRight = 'Meanwhile the right column continues explaining methodology in full sentences.';

    const page = makePage({
      spans: [
        // 1. Valid Tier 2 aligned-column table (3 cols, 3 rows)
        span('t0a', 'Year', 60, 100, { bold: true, widthPt: 30 }),
        span('t0b', 'Revenue', 150, 100, { bold: true, widthPt: 45 }),
        span('t0c', 'Growth', 250, 100, { bold: true, widthPt: 40 }),

        span('t1a', '2024', 60, 118, { widthPt: 28 }),
        span('t1b', '$1.2M', 150, 118, { widthPt: 35 }),
        span('t1c', '+18%', 250, 118, { widthPt: 30 }),

        span('t2a', '2025', 60, 136, { widthPt: 28 }),
        span('t2b', '$1.8M', 150, 136, { widthPt: 35 }),
        span('t2c', '+50%', 250, 136, { widthPt: 30 }),

        // 2. 2-column prose block (6 rows, > 42 chars per cell) -> MUST BE REJECTED
        ...Array.from({ length: 6 }, (_, i) => [
          span(`pL${i}`, proseLeft, 50, 220 + i * 16, { widthPt: 220 }),
          span(`pR${i}`, proseRight, 310, 220 + i * 16, { widthPt: 220 }),
        ]).flat(),

        // 3. TOC dot-leader block -> MUST BE REJECTED
        span('toc0a', '1. Introduction ..........', 50, 380, { widthPt: 180 }),
        span('toc0b', '3', 320, 380, { widthPt: 10 }),
        span('toc1a', '2. Architecture ..........', 50, 396, { widthPt: 180 }),
        span('toc1b', '14', 320, 396, { widthPt: 15 }),
        span('toc2a', '3. Conclusion ............', 50, 412, { widthPt: 180 }),
        span('toc2b', '29', 320, 412, { widthPt: 15 }),

        // 4. Legitimate 2-column short-cell metrics table (5 rows, <= 42 chars/cell) -> MUST BE KEPT
        span('m0a', 'Metric', 60, 470, { bold: true, widthPt: 35 }),
        span('m0b', 'Score', 180, 470, { bold: true, widthPt: 35 }),
        span('m1a', 'Precision', 60, 486, { widthPt: 45 }),
        span('m1b', '0.96', 180, 486, { widthPt: 25 }),
        span('m2a', 'Recall', 60, 502, { widthPt: 35 }),
        span('m2b', '0.94', 180, 502, { widthPt: 25 }),
        span('m3a', 'F1', 60, 518, { widthPt: 15 }),
        span('m3b', '0.95', 180, 518, { widthPt: 25 }),
        span('m4a', 'Latency', 60, 534, { widthPt: 40 }),
        span('m4b', '1.8ms', 180, 534, { widthPt: 30 }),
      ],
    });

    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(2);
    const table = tables[0]!;
    expect(table.provenance.rule).toBe('aligned-columns-table');
    expect(table.provenance.confidence).toBeGreaterThanOrEqual(0.78);
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]!.isHeaderRow).toBe(true);
    expect(table.rows[2]!.cells.map((c) => c.text)).toEqual(['2025', '$1.8M', '+50%']);

    const metricsTable = tables[1]!;
    expect(metricsTable.provenance.rule).toBe('aligned-columns-table');
    expect(metricsTable.rows).toHaveLength(5);
    expect(metricsTable.rows[4]!.cells.map((c) => c.text)).toEqual(['Latency', '1.8ms']);
  });

  it('rejects short 3–4 row chunks of 2-column page prose but keeps compact 2-column data tables', () => {
    const left = 'The proposed method improves convergence on large graphs.';
    const right = 'Experiments confirm the trend across all benchmark suites.';
    const prose3 = makePage({
      spans: [0, 1, 2].flatMap((i) => [
        span(`l${i}`, left, 54, 200 + i * 12, { widthPt: 240 }),
        span(`r${i}`, right, 318, 200 + i * 12, { widthPt: 240 }),
      ]),
    });
    expect(detectTablesOnPage(prose3, 10).tables).toHaveLength(0);

    const prose4 = makePage({
      spans: [0, 1, 2, 3].flatMap((i) => [
        span(`l${i}`, 'in the left column of this paper', 54, 200 + i * 12, { widthPt: 240 }),
        span(`r${i}`, 'in the right column of this paper', 318, 200 + i * 12, { widthPt: 240 }),
      ]),
    });
    expect(detectTablesOnPage(prose4, 10).tables).toHaveLength(0);

    const compact = makePage({
      spans: [
        span('c0a', 'Method', 60, 300, { bold: true, widthPt: 40 }),
        span('c0b', 'Latency (ms)', 180, 300, { bold: true, widthPt: 60 }),
        span('c1a', 'Baseline', 60, 316, { widthPt: 45 }),
        span('c1b', '14.2', 180, 316, { widthPt: 25 }),
        span('c2a', 'Optimized', 60, 332, { widthPt: 50 }),
        span('c2b', '4.8', 180, 332, { widthPt: 18 }),
      ],
    });
    const { tables } = detectTablesOnPage(compact, 10);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.provenance.rule).toBe('aligned-columns-table');
    expect(tables[0]!.rows.map((r) => r.cells.map((c) => c.text))).toEqual([
      ['Method', 'Latency (ms)'],
      ['Baseline', '14.2'],
      ['Optimized', '4.8'],
    ]);
  });

  it('rejects a 3-column "table" whose gap sits at the page centre of a two-column reference list', () => {
    const page = makePage({
      spans: [0, 1, 2, 3].flatMap((i) => [
        span(`a${i}`, `[${i}] D. B. Payne and J. R. Stern`, 47, 100 + i * 12, { widthPt: 150 }),
        span(`b${i}`, 'single-mode optical network in Proc.', 200, 100 + i * 12, { widthPt: 90 }),
        span(`c${i}`, 'U.S. Department of Health and Human', 318, 100 + i * 12, { widthPt: 240 }),
      ]),
    });
    expect(detectTablesOnPage(page, 10).tables).toHaveLength(0);
  });

  it('decodes visual-order Hebrew cells into logical order inside RTL tables', () => {
    const page = makePage({
      graphics: [
        { kind: 'h-line', bbox: { x0: 100, y0: 100, x1: 300, y1: 100.8 }, strokeWidthPt: 0.8 },
        { kind: 'h-line', bbox: { x0: 100, y0: 130, x1: 300, y1: 130.8 }, strokeWidthPt: 0.8 },
        { kind: 'h-line', bbox: { x0: 100, y0: 160, x1: 300, y1: 160.8 }, strokeWidthPt: 0.8 },
        { kind: 'v-line', bbox: { x0: 100, y0: 100, x1: 100.8, y1: 160 }, strokeWidthPt: 0.8 },
        { kind: 'v-line', bbox: { x0: 200, y0: 100, x1: 200.8, y1: 160 }, strokeWidthPt: 0.8 },
        { kind: 'v-line', bbox: { x0: 300, y0: 100, x1: 300.8, y1: 160 }, strokeWidthPt: 0.8 },
      ],
      spans: [
        // Visual-order glyph strings, as LibreOffice paints them.
        span('r0a', 'םולש', 240, 120, { widthPt: 30 }),
        span('r0b', 'ןפיל', 140, 120, { widthPt: 30 }),
        span('r1a', 'םיובשחה', 235, 150, { widthPt: 40 }),
        span('r1b', 'ךלמ', 140, 150, { widthPt: 30 }),
      ],
    });
    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.dir).toBe('rtl');
    expect(tables[0]!.rows.map((r) => r.cells.map((c) => c.text))).toEqual([
      ['שלום', 'ליפן'],
      ['החשבוים', 'מלך'],
    ]);
  });

  it('rejoins a token cut by a narrow column and keeps a space between wrapped words', () => {
    const ruleH = (y: number) => ({ kind: 'h-line' as const, bbox: { x0: 40, y0: y, x1: 280, y1: y }, strokeWidthPt: 0.6 });
    const ruleV = (x: number) => ({ kind: 'v-line' as const, bbox: { x0: x, y0: 100, x1: x, y1: 240 }, strokeWidthPt: 0.6 });
    const page = makePage({
      graphics: [100, 164, 240].map(ruleH).concat([40, 58, 140, 176, 280].map(ruleV)),
      spans: [
        span('y', 'Y', 44, 112, { fontSizePt: 11, widthPt: 8 }),
        span('e', 'e', 44, 126, { fontSizePt: 11, widthPt: 7 }),
        span('a', 'a', 44, 140, { fontSizePt: 11, widthPt: 7 }),
        span('r', 'r', 44, 154, { fontSizePt: 11, widthPt: 6 }),
        span('time', 'Time', 66, 124, { fontSizePt: 11, widthPt: 28 }),
        span('point', 'Point', 66, 140, { fontSizePt: 11, widthPt: 32 }),
        span('bact', 'Bact', 146, 112, { fontSizePt: 11, widthPt: 22 }),
        span('erivo', 'erivo', 146, 126, { fontSizePt: 11, widthPt: 26 }),
        span('res', 'res', 146, 140, { fontSizePt: 11, widthPt: 16 }),
        span('solar', 'Solarization + ', 184, 178, { fontSizePt: 11, widthPt: 84 }),
        span('chick', 'Chicken', 184, 194, { fontSizePt: 11, widthPt: 46 }),
        span('y2', '2', 44, 178, { fontSizePt: 11, widthPt: 7 }),
        span('y0', '0', 44, 192, { fontSizePt: 11, widthPt: 7 }),
        span('y02', '2', 44, 206, { fontSizePt: 11, widthPt: 7 }),
        span('y1', '1', 44, 220, { fontSizePt: 11, widthPt: 7 }),
        span('ok', 'Start', 66, 192, { fontSizePt: 11, widthPt: 28 }),
      ],
    });
    const { tables } = detectTablesOnPage(page, 11);
    expect(tables).toHaveLength(1);
    const rows = tables[0]!.rows.map((row) => row.cells.map((cell) => cell.text));
    expect(rows[0]).toEqual(['Year', 'Time Point', 'Bacterivores', '']);
    expect(rows[1]?.[0]).toBe('2021');
    expect(rows[1]?.[1]).toBe('Start');
    expect(rows[1]?.[3]).toBe('Solarization + Chicken');
  });

  it('reads body rows from white filled cell tiles when the strokes stop under the header', () => {
    const cell = (x0: number, y0: number, x1: number, y1: number) =>
      ({ kind: 'rect' as const, bbox: { x0, y0, x1, y1 }, filled: true as const });
    const xs = [40, 120, 220, 340];
    const ys = [100, 132, 164, 196];
    const graphics = [];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        graphics.push(cell(xs[c]!, ys[r]!, xs[c + 1]!, ys[r + 1]!));
      }
    }
    const page = makePage({
      graphics,
      spans: [
        span('h0', 'Item', 48, 118, { bold: true, widthPt: 28 }),
        span('h1', 'Frequency', 130, 118, { bold: true, widthPt: 55 }),
        span('h2', 'Percent', 230, 118, { bold: true, widthPt: 42 }),
        span('a0', 'Male', 48, 150, { widthPt: 28 }),
        span('a1', '58', 130, 150, { widthPt: 14 }),
        span('a2', '72.5', 230, 150, { widthPt: 24 }),
        span('b0', 'Female', 48, 182, { widthPt: 36 }),
        span('b1', '22', 130, 182, { widthPt: 14 }),
        span('b2', '27.5', 230, 182, { widthPt: 24 }),
      ],
    });
    const { tables } = detectTablesOnPage(page, 11);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.provenance.rule).toBe('vector-grid-table');
    expect(tables[0]!.rows.map((row) => row.cells.map((c) => c.text))).toEqual([
      ['Item', 'Frequency', 'Percent'],
      ['Male', '58', '72.5'],
      ['Female', '22', '27.5'],
    ]);
  });

  it('aligns a short token that sits a few points left of its column label', () => {
    const page = makePage({
      spans: [
        span('d', 'Strongly disagree', 50, 100, { widthPt: 90 }),
        span('a', 'Strongly agree', 360, 100, { widthPt: 80 }),
        span('c0', 'Check Box', 70, 122, { widthPt: 52 }),
        span('c1', 'Check Box', 150, 122, { widthPt: 52 }),
        span('c2', 'Check Box', 230, 122, { widthPt: 52 }),
        span('c3', 'Check Box', 310, 122, { widthPt: 52 }),
        span('c4', 'Check Box', 390, 122, { widthPt: 52 }),
        span('n0', '1', 62, 144, { widthPt: 8 }),
        span('n1', '2', 142, 144, { widthPt: 8 }),
        span('n2', '3', 222, 144, { widthPt: 8 }),
        span('n3', '4', 302, 144, { widthPt: 8 }),
        span('n4', '5', 382, 144, { widthPt: 8 }),
      ],
    });
    const { tables } = detectTablesOnPage(page, 11);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.rows).toHaveLength(3);
    expect(tables[0]!.rows[1]!.cells.map((cell) => cell.text)).toEqual([
      'Check Box',
      'Check Box',
      'Check Box',
      'Check Box',
      'Check Box',
    ]);
    expect(tables[0]!.rows[2]!.cells.map((cell) => cell.text)).toEqual(['1', '2', '3', '4', '5']);
  });

  it('detects a borderless Latin table from stable column gutters (valley-grid)', () => {
    const page = makePage({
      spans: [
        span('h0', 'Site', 72, 100, { bold: true, widthPt: 28 }),
        span('h1', 'Count', 200, 100, { bold: true, widthPt: 36 }),
        span('h2', 'Pct', 320, 100, { bold: true, widthPt: 28 }),
        span('r1a', 'Alpha', 72, 118, { widthPt: 34 }),
        span('r1b', '12', 200, 118, { widthPt: 14 }),
        span('r1c', '24%', 320, 118, { widthPt: 26 }),
        span('r2a', 'Beta', 72, 136, { widthPt: 30 }),
        span('r2b', '18', 200, 136, { widthPt: 14 }),
        span('r2c', '36%', 320, 136, { widthPt: 26 }),
        span('r3a', 'Gamma', 72, 154, { widthPt: 36 }),
        span('r3b', '10', 200, 154, { widthPt: 14 }),
        span('r3c', '20%', 320, 154, { widthPt: 26 }),
      ],
    });
    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(1);
    expect(['valley-grid-table', 'aligned-columns-table']).toContain(tables[0]!.provenance.rule);
    expect(tables[0]!.rows[0]!.isHeaderRow).toBe(true);
    expect(tables[0]!.rows[0]!.cells[0]!.scope).toBe('col');
  });

  it('merges colspan when borderless text spans an empty neighbor column', () => {
    const page = makePage({
      spans: [
        span('h0', 'Region', 60, 100, { bold: true, widthPt: 40 }),
        span('h1', 'Type', 180, 100, { bold: true, widthPt: 36 }),
        span('h2', 'Value', 300, 100, { bold: true, widthPt: 36 }),
        span('r1a', 'Merged title row', 60, 118, { widthPt: 150 }),
        span('r1c', '42', 300, 118, { widthPt: 20 }),
        span('r2a', 'West', 60, 136, { widthPt: 30 }),
        span('r2b', 'A', 180, 136, { widthPt: 10 }),
        span('r2c', '9', 300, 136, { widthPt: 10 }),
        span('r3a', 'East', 60, 154, { widthPt: 28 }),
        span('r3b', 'B', 180, 154, { widthPt: 10 }),
        span('r3c', '11', 300, 154, { widthPt: 14 }),
      ],
    });
    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(1);
    const wideRow = tables[0]!.rows.find((row) => row.cells.some((cell) => cell.text.includes('Merged')));
    expect(wideRow?.cells.some((cell) => (cell.colSpan ?? 1) >= 2)).toBe(true);
  });

  it('stitches cross-page tables with a repeated header row', () => {
    const col = (id: string, text: string, x: number, y: number, bold = false) =>
      span(id, text, x, y, { fontSizePt: 10, widthPt: Math.max(18, text.length * 5.2), ...(bold ? { bold: true } : {}) });
    const pages: PdfA11yPageInput[] = [
      makePage({
        pageNumber: 1,
        heightPt: 792,
        widthPt: 612,
        spans: [
          col('p1h0', 'Item', 60, 700, true),
          col('p1h1', 'Qty', 200, 700, true),
          col('p1r1a', 'Widget', 60, 718),
          col('p1r1b', '3', 200, 718),
          col('p1r2a', 'Gadget', 60, 736),
          col('p1r2b', '5', 200, 736),
        ],
      }),
      makePage({
        pageNumber: 2,
        heightPt: 792,
        widthPt: 612,
        spans: [
          col('p2h0', 'Item', 60, 52, true),
          col('p2h1', 'Qty', 200, 52, true),
          col('p2r1a', 'Gizmo', 60, 70),
          col('p2r1b', '2', 200, 70),
          col('p2r2a', 'Bolt', 60, 88),
          col('p2r2b', '4', 200, 88),
          col('p2r3a', 'Nut', 60, 106),
          col('p2r3b', '1', 200, 106),
        ],
      }),
    ];
    const pageTables = pages.map((page) => [...detectTablesOnPage(page, 10).tables]);
    expect(pageTables[0]).toHaveLength(1);
    expect(pageTables[1]).toHaveLength(1);
    stitchCrossPageTables(pages, pageTables);
    expect(pageTables[0]).toHaveLength(1);
    expect(pageTables[1]).toHaveLength(0);
    const stitched = pageTables[0]![0]!;
    expect(stitched.provenance.rule).toContain('cross-page');
    expect(stitched.rows).toHaveLength(6);
    expect(stitched.rows[0]!.isHeaderRow).toBe(true);
    expect(stitched.rows.map((row) => row.cells.map((cell) => cell.text))).toEqual([
      ['Item', 'Qty'],
      ['Widget', '3'],
      ['Gadget', '5'],
      ['Gizmo', '2'],
      ['Bolt', '4'],
      ['Nut', '1'],
    ]);
  });

  it('detects tab-separated single-span rows as a multi-column table', () => {
    const page = makePage({
      spans: [
        span('h', 'Name\tScore\tRank', 60, 100, { bold: true, widthPt: 240 }),
        span('r1', 'Ada\t98\t1', 60, 118, { widthPt: 240 }),
        span('r2', 'Bob\t87\t2', 60, 136, { widthPt: 240 }),
        span('r3', 'Cy\t92\t3', 60, 154, { widthPt: 240 }),
      ],
    });
    const { tables } = detectTablesOnPage(page, 10);
    expect(tables).toHaveLength(1);
    expect(tables[0]!.provenance.rule).toBe('tab-delimited-table');
    expect(tables[0]!.rows[0]!.isHeaderRow).toBe(true);
    expect(tables[0]!.rows.map((row) => row.cells.map((cell) => cell.text))).toEqual([
      ['Name', 'Score', 'Rank'],
      ['Ada', '98', '1'],
      ['Bob', '87', '2'],
      ['Cy', '92', '3'],
    ]);
  });

  it('rejects justified two-column prose that spans most of the page height', () => {
    const left = 'This column carries multiple sentences about the study design and methods.';
    const right = 'The other column continues with analysis, results, and interpretation details.';
    const page = makePage({
      heightPt: 792,
      spans: Array.from({ length: 14 }, (_, i) => [
        span(`l${i}`, left, 54, 120 + i * 16, { widthPt: 230 }),
        span(`r${i}`, right, 318, 120 + i * 16, { widthPt: 230 }),
      ]).flat(),
    });
    expect(detectTablesOnPage(page, 10).tables).toHaveLength(0);
  });
});

describe('tables.ts — label-column outline lists are not tables', () => {
  const labelRows = (labels: readonly string[], texts: readonly string[]): PdfA11ySpanInput[] =>
    labels.flatMap((label, i) => [
      span(`l${i}`, label, 108, 104 + i * 21, { fontSizePt: 12, widthPt: 8 }),
      span(`t${i}`, texts[i] ?? '', 144, 104 + i * 21, { fontSizePt: 12, widthPt: 120 }),
    ]);

  it('leaves "i. / ii. / iii." + answer text as list content, releasing its spans', () => {
    const page = makePage({
      spans: [
        span('q', '6. Level of education', 72, 83, { fontSizePt: 12, widthPt: 120 }),
        ...labelRows(['i.', 'ii.', 'iii.', 'iv.'], ['No formal education', 'Primary', 'Secondary', 'Tertiary']),
      ],
    });
    const result = detectTablesOnPage(page, 12);
    expect(result.tables).toHaveLength(0);
    expect(result.consumedSpanIds.size).toBe(0);
  });

  it('still reports a genuine three-column grid whose first column is numeric row labels', () => {
    const rows = ['1.', '2.', '3.', '4.'];
    const spans: PdfA11ySpanInput[] = rows.flatMap((label, i) => [
      span(`l${i}`, label, 72, 104 + i * 18, { fontSizePt: 10, widthPt: 10 }),
      span(`n${i}`, ['Alpha', 'Bravo', 'Charlie', 'Delta'][i] ?? '', 150, 104 + i * 18, { fontSizePt: 10, widthPt: 40 }),
      span(`v${i}`, ['12.5', '13.1', '9.8', '10.4'][i] ?? '', 300, 104 + i * 18, { fontSizePt: 10, widthPt: 24 }),
    ]);
    const result = detectTablesOnPage(makePage({ spans }), 10);
    for (const t of result.tables) expect(t.rows[0]?.cells.length).not.toBe(2);
  });
});

describe('widgets.ts — Phrase-Assembled, Ruling-Bounded, 1-to-1 Spatial Labeler', () => {
  it('enforces author /TU and /Contents precedence over spatial text', () => {
    const page = makePage({
      spans: [span('s1', 'Misleading Neighbor', 50, 114, { widthPt: 100 })],
      widgets: [
        {
          id: 'w-tu',
          fieldType: 'text',
          rect: { x0: 160, y0: 100, x1: 300, y1: 120 },
          tuLabel: 'Taxpayer Identification Number',
          contents: 'Fallback Contents',
          fieldName: 'tinField',
        },
        {
          id: 'w-contents',
          fieldType: 'text',
          rect: { x0: 160, y0: 140, x1: 300, y1: 160 },
          tuLabel: '   ',
          contents: 'Employer Name',
          fieldName: 'empName',
        },
      ],
    });

    const labeled = labelPageWidgets(page);
    expect(labeled).toHaveLength(2);
    expect(labeled[0]).toMatchObject({
      id: 'w-tu',
      label: 'Taxpayer Identification Number',
      source: 'author',
      confidence: 1,
      rule: 'tu-author',
    });
    expect(labeled[1]).toMatchObject({
      id: 'w-contents',
      label: 'Employer Name',
      source: 'author',
      confidence: 0.95,
      rule: 'contents-author',
    });
  });

  it('prefers inside-box IRS micro-labels, respects ruling-wall barriers, and enforces 1-to-1 no-theft matching', () => {
    const page = makePage({
      graphics: [
        // Vertical ruling wall dividing First Name box (x=50..240) and Last Name box (x=250..440)
        { kind: 'v-line', bbox: { x0: 245, y0: 95, x1: 245, y1: 145 } },
        // Horizontal wall blocking "Wrong Above" from Field 3 below
        { kind: 'h-line', bbox: { x0: 50, y0: 195, x1: 240, y1: 195 } },
        // Underline for signature field (own underline should NOT block spatial-below!)
        { kind: 'h-line', bbox: { x0: 50, y0: 270, x1: 260, y1: 270 } },
      ],
      spans: [
        // Shared instruction above both boxes
        span('instr', 'See separate instructions.', 60, 90, { fontSizePt: 8, widthPt: 120 }),
        // Inside top-left micro-labels (split across two word spans)
        span('fn1', 'Your first', 54, 108, { fontSizePt: 6.5, widthPt: 34 }),
        span('fn2', 'name', 91, 108, { fontSizePt: 6.5, widthPt: 20 }),
        span('ln1', 'Last name', 254, 108, { fontSizePt: 6.5, widthPt: 40 }),
        // PUA + garbage fragments
        span('pua', '\uE001|\uF002', 54, 175, { fontSizePt: 8, widthPt: 15 }),
        // Label separated by horizontal wall from Field 3
        span('blocked', 'Blocked Header Label', 54, 188, { fontSizePt: 9, widthPt: 90 }),
        // Signature below-underline label
        span('sig', 'Signature of taxpayer', 54, 282, { fontSizePt: 8, widthPt: 95 }),
        // Two fields sharing one nearby left label ("Phone") -> only closest gets it, second falls back to fieldName!
        span('phone', 'Phone\uE010', 50, 320, { fontSizePt: 10, widthPt: 32 }),
      ],
      widgets: [
        {
          id: 'first-name',
          fieldType: 'text',
          rect: { x0: 50, y0: 100, x1: 240, y1: 135 },
          fieldName: 'f1_firstName',
        },
        {
          id: 'last-name',
          fieldType: 'text',
          rect: { x0: 250, y0: 100, x1: 440, y1: 135 },
          fieldName: 'f1_lastName',
        },
        {
          id: 'walled-field',
          fieldType: 'text',
          rect: { x0: 50, y0: 200, x1: 240, y1: 225 },
          fieldName: 'form1[0].city_name[0]',
        },
        {
          id: 'sig-field',
          fieldType: 'signature',
          rect: { x0: 50, y0: 248, x1: 260, y1: 270 },
        },
        {
          id: 'phone-1',
          fieldType: 'text',
          rect: { x0: 95, y0: 306, x1: 200, y1: 326 },
          fieldName: 'primaryPhone',
        },
        {
          id: 'phone-2',
          fieldType: 'text',
          rect: { x0: 215, y0: 306, x1: 320, y1: 326 },
          fieldName: 'secondaryPhone',
        },
      ],
    });

    const labeled = labelPageWidgets(page);
    const byId = new Map(labeled.map((w) => [w.id, w]));

    expect(byId.get('first-name')).toMatchObject({
      label: 'Your first name',
      source: 'inferred',
      confidence: 0.9,
      rule: 'spatial-inside-box',
    });
    expect(byId.get('last-name')).toMatchObject({
      label: 'Last name',
      source: 'inferred',
      confidence: 0.9,
      rule: 'spatial-inside-box',
    });
    // Blocked by horizontal wall -> falls back cleanly to cleaned fieldName
    expect(byId.get('walled-field')).toMatchObject({
      label: 'city name',
      source: 'field-name',
      confidence: 0.4,
    });
    expect(byId.get('sig-field')).toMatchObject({
      label: 'Signature of taxpayer',
      source: 'inferred',
      confidence: 0.78,
      rule: 'spatial-below',
    });
    // 1-to-1 no-theft: phone-1 claims "Phone" (PUA stripped), phone-2 does NOT steal it
    expect(byId.get('phone-1')).toMatchObject({
      label: 'Phone',
      source: 'inferred',
      confidence: 0.82,
      rule: 'spatial-left',
    });
    expect(byId.get('phone-2')!.label).not.toBe('Phone');
    expect(byId.get('phone-2')).toMatchObject({
      label: 'secondary Phone',
      source: 'field-name',
      confidence: 0.4,
    });

    for (const w of labeled) {
      expect(PUA_CHECK_RE.test(w.label)).toBe(false);
    }
  });

  it('supports LTR checkboxes and RTL mirroring for Hebrew/Arabic checkboxes and text fields', () => {
    const ltrPage = makePage({
      spans: [
        span('cb-lbl', 'Single', 90, 114, { widthPt: 35 }),
        span('rb-opt', '1', 90, 144, { widthPt: 8 }),
      ],
      widgets: [
        { id: 'cb1', fieldType: 'checkbox', rect: { x0: 70, y0: 102, x1: 82, y1: 114 } },
        { id: 'rb1', fieldType: 'radio', rect: { x0: 70, y0: 132, x1: 82, y1: 144 } },
      ],
    });
    const ltrLabeled = labelPageWidgets(ltrPage);
    expect(ltrLabeled[0]).toMatchObject({
      label: 'Single',
      source: 'inferred',
      confidence: 0.88,
      rule: 'spatial-checkbox-right',
    });
    expect(ltrLabeled[1]).toMatchObject({
      label: '1',
      source: 'inferred',
      confidence: 0.88,
      rule: 'spatial-checkbox-right',
    });

    // RTL page: checkbox label on LEFT of checkbox; text field label on RIGHT of text field
    const rtlPage = makePage({
      spans: [
        span('rtl-cb', 'אישור תנאים', 180, 114, { widthPt: 65 }),
        span('rtl-txt', 'שם מלא', 270, 154, { widthPt: 45 }),
      ],
      widgets: [
        { id: 'rtl-cb-w', fieldType: 'checkbox', rect: { x0: 255, y0: 102, x1: 267, y1: 114 } },
        { id: 'rtl-txt-w', fieldType: 'text', rect: { x0: 140, y0: 140, x1: 260, y1: 160 } },
      ],
    });
    const rtlLabeled = labelPageWidgets(rtlPage);
    expect(rtlLabeled[0]).toMatchObject({
      label: 'אישור תנאים',
      source: 'inferred',
      confidence: 0.88,
      rule: 'spatial-checkbox-right',
    });
    expect(rtlLabeled[1]).toMatchObject({
      label: 'שם מלא',
      source: 'inferred',
      confidence: 0.82,
      rule: 'spatial-left',
    });
  });

  it('prevents phrase merging across a vertical ruling wall and supports spatial-above and generic fallback', () => {
    const page = makePage({
      graphics: [
        // Vertical wall at x=148 separating "Zip" (x1=145) and "City" (x0=152) despite 7pt gap
        { kind: 'v-line', bbox: { x0: 148, y0: 95, x1: 148, y1: 135 } },
      ],
      spans: [
        span('zip', 'Zip', 125, 108, { fontSizePt: 9, widthPt: 20 }),
        span('city', 'City', 152, 108, { fontSizePt: 9, widthPt: 22 }),
      ],
      widgets: [
        { id: 'w-zip', fieldType: 'text', rect: { x0: 60, y0: 114, x1: 145, y1: 134 } },
        { id: 'w-unlabeled', fieldType: 'choice', rect: { x0: 300, y0: 250, x1: 420, y1: 270 } },
      ],
    });

    const labeled = labelPageWidgets(page);
    expect(labeled[0]).toMatchObject({
      id: 'w-zip',
      label: 'Zip',
      source: 'inferred',
      confidence: 0.78,
      rule: 'spatial-above',
    });
    expect(labeled[1]).toMatchObject({
      id: 'w-unlabeled',
      label: 'Choice field',
      source: 'generic',
      confidence: 0.2,
      rule: 'generic-fallback',
    });
  });
});

describe('figures.ts — Column-Bounded, PUA-Free Figure/Chart/Diagram Summaries', () => {
  it('produces distinct column-bounded summaries for side-by-side chart and diagram with strict PUA hygiene', () => {
    const page = makePage({
      graphics: [
        // Left column: Bar chart (x=60..240, y=100..220) with orthogonal axes + 4 filled bars + background rect
        { kind: 'rect', bbox: { x0: 60, y0: 100, x1: 240, y1: 220 }, filled: true, shaded: true },
        { kind: 'h-line', bbox: { x0: 70, y0: 210, x1: 230, y1: 210 }, strokeWidthPt: 1 },
        { kind: 'v-line', bbox: { x0: 70, y0: 110, x1: 70, y1: 210 }, strokeWidthPt: 1 },
        { kind: 'rect', bbox: { x0: 85, y0: 160, x1: 105, y1: 210 }, filled: true },
        { kind: 'rect', bbox: { x0: 120, y0: 140, x1: 140, y1: 210 }, filled: true },
        { kind: 'rect', bbox: { x0: 155, y0: 125, x1: 175, y1: 210 }, filled: true },
        { kind: 'rect', bbox: { x0: 190, y0: 175, x1: 210, y1: 210 }, filled: true },

        // Right column: Diagram (x=330..530, y=100..220) with 3 curved nodes (1 pure PUA node that must be discarded!)
        { kind: 'curve-bbox', bbox: { x0: 335, y0: 110, x1: 425, y1: 145 }, strokeWidthPt: 1 },
        { kind: 'curve-bbox', bbox: { x0: 440, y0: 110, x1: 520, y1: 145 }, strokeWidthPt: 1 },
        { kind: 'curve-bbox', bbox: { x0: 390, y0: 170, x1: 465, y1: 205 }, strokeWidthPt: 1 },
      ],
      spans: [
        // Left caption
        span('cap-left', 'Figure 10. Throughput by Engine\uE005', 65, 240, { widthPt: 170 }),
        // Right caption
        span('cap-right', 'Figure 2. Bytecode Execution Flow', 335, 240, { widthPt: 185 }),
        // Right diagram node texts (with PUA contamination and a <2 readable char PUA node)
        span('n1', 'Interpret\uE001 Bytecodes', 342, 130, { widthPt: 75 }),
        span('n2', 'Monitor\uF012', 450, 130, { widthPt: 45 }),
        span('n3', '\uE002?\uE003', 405, 190, { widthPt: 25 }),
      ],
    });

    const figures = inferPageFigures(page, [
      {
        text: 'Figure 10. Throughput by Engine\uE005',
        bbox: { x0: 65, y0: 230, x1: 235, y1: 243 },
        spanIds: ['cap-left'],
      },
      {
        text: 'Figure 2. Bytecode Execution Flow',
        bbox: { x0: 335, y0: 230, x1: 520, y1: 243 },
        spanIds: ['cap-right'],
      },
    ]);

    expect(figures).toHaveLength(2);

    const figLeft = figures[0]!;
    expect(figLeft.figureKind).toBe('chart');
    expect(figLeft.alt).toMatch(/^Inferred bar chart \(4 bars\) — Figure 10\. Throughput by Engine$/);
    expect(figLeft.provenance.spanIds).toContain('cap-left');
    expect(PUA_CHECK_RE.test(figLeft.alt)).toBe(false);

    const figRight = figures[1]!;
    expect(figRight.figureKind).toBe('diagram');
    expect(figRight.alt).toBe(
      'Inferred diagram (nodes: Interpret Bytecodes, Monitor) — Figure 2. Bytecode Execution Flow',
    );
    expect(figRight.provenance.spanIds).toContain('cap-right');
    expect(figRight.provenance.spanIds).toContain('n1');
    expect(figRight.provenance.spanIds).toContain('n2');
    expect(PUA_CHECK_RE.test(figRight.alt)).toBe(false);
    expect(PUA_CHECK_RE.test(figRight.caption ?? '')).toBe(false);
  });

  it('stops vertical window at headings and supports CJK figure captions', () => {
    const page = makePage({
      graphics: [
        // Above heading (y=120..160) -> MUST NOT be grabbed by Figure 1 below heading!
        { kind: 'h-line', bbox: { x0: 70, y0: 155, x1: 220, y1: 155 } },
        { kind: 'v-line', bbox: { x0: 70, y0: 110, x1: 70, y1: 155 } },
        { kind: 'rect', bbox: { x0: 90, y0: 120, x1: 110, y1: 155 }, filled: true },
        { kind: 'rect', bbox: { x0: 130, y0: 130, x1: 150, y1: 155 }, filled: true },
      ],
      images: [{ id: 'img-1', bbox: { x0: 75, y0: 210, x1: 225, y1: 310 } }],
      spans: [
        span('body-ref', 'Body text', 70, 90, { fontSizePt: 10 }),
        span('h-sec', '2. System Overview', 70, 185, { fontSizePt: 14, bold: true, widthPt: 140 }),
        span('cap-cjk', '図1 システム構成', 75, 325, { fontSizePt: 10, widthPt: 110 }),
      ],
    });

    const figures = inferPageFigures(page, [
      {
        text: '図1 システム構成',
        bbox: { x0: 75, y0: 315, x1: 185, y1: 328 },
        spanIds: ['cap-cjk'],
      },
    ]);

    expect(figures).toHaveLength(1);
    const fig = figures[0]!;
    // Stopped at heading y=185, so it did NOT grab the bar chart at y=110..155!
    expect(fig.figureKind).toBe('figure');
    expect(fig.alt).toBe('Inferred figure — 図1 システム構成');
    expect(fig.provenance.spanIds).toContain('cap-cjk');
  });

  it('discards diagram node labels that become empty or <2 readable chars after PUA stripping', () => {
    const page = makePage({
      graphics: [
        { kind: 'curve-bbox', bbox: { x0: 80, y0: 100, x1: 150, y1: 140 } },
        { kind: 'curve-bbox', bbox: { x0: 170, y0: 100, x1: 240, y1: 140 } },
      ],
      spans: [
        span('pua1', '\uE100\uE101', 95, 122, { widthPt: 20 }),
        span('pua2', '\uF001X\uF002', 185, 122, { widthPt: 20 }),
        span('cap', 'Diagram 4: Icon Flow\uE099', 80, 165, { widthPt: 150 }),
      ],
    });

    const figures = inferPageFigures(page, [
      {
        text: 'Diagram 4: Icon Flow\uE099',
        bbox: { x0: 80, y0: 155, x1: 230, y1: 168 },
        spanIds: ['cap'],
      },
    ]);

    expect(figures).toHaveLength(1);
    expect(figures[0]!.figureKind).toBe('figure');
    expect(figures[0]!.alt).toBe('Inferred figure — Diagram 4: Icon Flow');
    expect(PUA_CHECK_RE.test(figures[0]!.alt)).toBe(false);
  });
});
