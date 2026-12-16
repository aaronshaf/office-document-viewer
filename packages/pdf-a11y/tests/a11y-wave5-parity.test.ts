import { describe, expect, it } from 'vitest';

import { extractOrderedLines } from '../src/layout.js';
import { partitionArtifactsAndFootnotes } from '../src/footnotesAndArtifacts.js';
import { detectTablesOnPage } from '../src/tables.js';
import { computeDocumentBodySize } from '../src/layout.js';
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
    fontSizePt: extra.fontSizePt ?? 10,
    ...(extra.widthPt !== undefined ? { widthPt: extra.widthPt } : {}),
    ...extra,
  };
}

function page(spans: PdfA11ySpanInput[], extra: Partial<PdfA11yPageInput> = {}): PdfA11yPageInput {
  return {
    pageNumber: 1,
    widthPt: 612,
    heightPt: 792,
    spans,
    ...extra,
  };
}

describe('wave 5 parity helpers', () => {
  it('keeps TOC dot-leader rows as single lines (layout)', () => {
    const p = page([
      span('t', 'Chapter 1 Introduction', 72, 200, { widthPt: 160 }),
      span('d', '....................', 235, 200, { widthPt: 200 }),
      span('n', '3', 445, 200, { widthPt: 12 }),
    ]);
    const { lines } = extractOrderedLines(p);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).toMatch(/Introduction/);
    expect(lines[0]?.text).toMatch(/\.{4,}/);
    expect(lines[0]?.text).toMatch(/3/);
  });

  it('detects borderless RTL-aligned column tables', () => {
    const body = 11;
    const p = page([
      span('h1', 'שם', 420, 100, { widthPt: 40, fontSizePt: body, bold: true }),
      span('h2', 'גיל', 340, 100, { widthPt: 35, fontSizePt: body, bold: true }),
      span('h3', 'עיר', 260, 100, { widthPt: 35, fontSizePt: body, bold: true }),
      span('r1a', 'דוד', 420, 120, { widthPt: 35, fontSizePt: body }),
      span('r1b', '34', 340, 120, { widthPt: 20, fontSizePt: body }),
      span('r1c', 'תל אביב', 260, 120, { widthPt: 55, fontSizePt: body }),
      span('r2a', 'שרה', 420, 135, { widthPt: 35, fontSizePt: body }),
      span('r2b', '28', 340, 135, { widthPt: 20, fontSizePt: body }),
      span('r2c', 'חיפה', 260, 135, { widthPt: 40, fontSizePt: body }),
      span('r3a', 'יוסי', 420, 150, { widthPt: 35, fontSizePt: body }),
      span('r3b', '41', 340, 150, { widthPt: 20, fontSizePt: body }),
      span('r3c', 'ירושלים', 260, 150, { widthPt: 50, fontSizePt: body }),
    ]);
    const { tables } = detectTablesOnPage(p, body);
    expect(tables.length).toBeGreaterThanOrEqual(1);
    const t = tables[0];
    expect(t?.dir).toBe('rtl');
    expect(t?.rows.length).toBeGreaterThanOrEqual(3);
  });

  it('separates footnotes by colon markers and step-down without full-width rules', () => {
    const body = 11;
    const pages = [
      page(
        [
          span('b', 'Body text with reference', 72, 200, { widthPt: 200, fontSizePt: body }),
          span('r', '1', 273, 196.5, { fontSizePt: 7, widthPt: 4 }),
          span('fn', 'footnote 1: explanatory zone text for the torture layout.', 72, 680, {
            fontSizePt: 8,
            widthPt: 280,
          }),
        ],
        { pageNumber: 1 },
      ),
    ];
    const pageLines = pages.map((p) => extractOrderedLines(p).lines);
    const bodySize = computeDocumentBodySize(pages);
    const parts = partitionArtifactsAndFootnotes(pages, pageLines, bodySize);
    expect(parts[0]?.footnotes).toHaveLength(1);
    expect(parts[0]?.footnotes[0]?.text).toContain('explanatory zone text');
    expect(parts[0]?.contentLines.some((l) => l.text.includes('Body text'))).toBe(true);
  });
});