import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseDocument, type FlowDocumentIR, type PageSetup, type ParagraphBlock } from '@office-document-viewer/core';
import {
  createHeuristicMeasureAdapter,
  paginateDocument,
  planParagraphSplit,
} from '../src/index.js';

const setup = (heightPt = 172, extra: Partial<PageSetup> = {}): PageSetup => ({
  widthPt: 612,
  heightPt,
  orientation: 'portrait',
  marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
  headerDistancePt: 18,
  footerDistancePt: 18,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
  ...extra,
});

const para = (
  text: string,
  opts: {
    style?: ParagraphBlock['style'];
    pagination?: ParagraphBlock['pagination'];
    styleId?: string;
    fontFamily?: string;
    fontSizePt?: number;
  } = {},
): ParagraphBlock => ({
  kind: 'paragraph',
  ...(opts.styleId !== undefined ? { styleId: opts.styleId } : {}),
  style: opts.style ?? {},
  pagination: opts.pagination ?? {},
  children:
    text.length === 0
      ? []
      : [
          {
            kind: 'text',
            text,
            style: {
              ...(opts.fontFamily !== undefined ? { fontFamily: opts.fontFamily } : {}),
              ...(opts.fontSizePt !== undefined ? { fontSizePt: opts.fontSizePt } : {}),
            },
          },
        ],
});

const makeDoc = (blocks: ParagraphBlock[], heightPt = 172): FlowDocumentIR => ({
  kind: 'flow',
  format: 'docx',
  metadata: {},
  fonts: [],
  detectedScripts: [],
  assets: {},
  diagnostics: [],
  footnotes: {},
  sections: [{ id: 's1', pageSetup: setup(heightPt), blocks }],
});

const ACADEMIC = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../tools/validation/corpus/academic',
);

describe('adjacent vertical spacing collapse', () => {
  const m = createHeuristicMeasureAdapter();

  it('collapses adjacent spaceAfter/spaceBefore via max, not the sum', () => {
    // Content height = 172 - 72 = 100pt.
    // Each paragraph is 20pt of text (exact) plus 40pt of spacing.
    // Summed gap would be 80pt → 20+40+40+20 = 120pt (two pages).
    // Collapsed gap is max(40, 40) = 40pt → 80pt (one page).
    const a = para('AAAA', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceAfterPt: 40 },
    });
    const b = para('BBBB', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 40 },
    });
    const res = paginateDocument(makeDoc([a, b]), m);
    expect(res.pages).toHaveLength(1);
    expect(res.pages[0]!.blocks).toHaveLength(2);
  });

  it('collapses unequal adjacent margins to the larger of the two', () => {
    const a = para('AAAA', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceAfterPt: 10 },
    });
    const b = para('BBBB', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 50 },
    });
    // 20 + max(10, 50) + 20 = 90pt <= 100pt.
    const res = paginateDocument(makeDoc([a, b]), m);
    expect(res.pages).toHaveLength(1);
  });
});

describe('top-of-page spaceBefore suppression', () => {
  const m = createHeuristicMeasureAdapter();

  it('suppresses spaceBefore after a soft overflow unless pageBreakBefore is set', () => {
    // 4 × 20pt fillers leave 20pt; next paragraph is 30pt before + 20pt line = 50pt.
    const fillers = Array.from({ length: 4 }, (_, i) =>
      para(`F${i}`, { style: { lineHeightRule: 'exact', lineHeightPt: 20 } }),
    );
    const tall = para('NEXT', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30, spaceAfterPt: 0 },
    });
    const extra = para('MORE', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    const res = paginateDocument(makeDoc([...fillers, tall, extra]), m);
    expect(res.pages).toHaveLength(2);
    // After overflow, 30pt spaceBefore is dropped so NEXT (20) + MORE (20) share page 2.
    expect(res.pages[1]!.blocks).toHaveLength(2);
  });

  it('keeps spaceBefore after an explicit pageBreakBefore', () => {
    const fillers = Array.from({ length: 4 }, (_, i) =>
      para(`F${i}`, { style: { lineHeightRule: 'exact', lineHeightPt: 20 } }),
    );
    const tall = para('NEXT', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30, spaceAfterPt: 0 },
      pagination: { pageBreakBefore: true },
    });
    const extra = para('MORE', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    const bulky = para('BULK', {
      style: { lineHeightRule: 'exact', lineHeightPt: 50, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    // Kept 30pt before: 50 + 20 + 50 = 120pt > 100pt → BULK moves to page 3.
    const res = paginateDocument(makeDoc([...fillers, tall, extra, bulky]), m);
    expect(res.pages).toHaveLength(3);
    expect(res.pages[1]!.blocks).toHaveLength(2);

    const soft = paginateDocument(
      makeDoc([
        ...fillers,
        para('NEXT', {
          style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30, spaceAfterPt: 0 },
        }),
        extra,
        bulky,
      ]),
      m,
    );
    // Soft overflow drops 30pt before: 20 + 20 + 50 = 90pt → all three share page 2.
    expect(soft.pages).toHaveLength(2);
    expect(soft.pages[1]!.blocks).toHaveLength(3);
  });
});

describe('contextualSpacing between same-style paragraphs', () => {
  const m = createHeuristicMeasureAdapter();

  it('drops both spaceAfter and spaceBefore between consecutive same-style paragraphs', () => {
    const a = para('AAAA', {
      styleId: 'Body',
      style: {
        lineHeightRule: 'exact',
        lineHeightPt: 20,
        spaceAfterPt: 40,
        contextualSpacing: true,
      },
    });
    const b = para('BBBB', {
      styleId: 'Body',
      style: {
        lineHeightRule: 'exact',
        lineHeightPt: 20,
        spaceBeforePt: 40,
        spaceAfterPt: 40,
        contextualSpacing: true,
      },
    });
    const c = para('CCCC', {
      styleId: 'Body',
      style: {
        lineHeightRule: 'exact',
        lineHeightPt: 20,
        spaceBeforePt: 40,
        contextualSpacing: true,
      },
    });
    // Without contextual: 20+max(40,40)+20+max(40,40)+20 = 140pt → 2 pages.
    // With contextual: 20+20+20 = 60pt → 1 page.
    const res = paginateDocument(makeDoc([a, b, c]), m);
    expect(res.pages).toHaveLength(1);
    expect(res.pages[0]!.blocks).toHaveLength(3);
  });

  it('does not apply contextualSpacing across different styleIds', () => {
    const a = para('AAAA', {
      styleId: 'Body',
      style: {
        lineHeightRule: 'exact',
        lineHeightPt: 20,
        spaceAfterPt: 40,
        contextualSpacing: true,
      },
    });
    const b = para('BBBB', {
      styleId: 'Quote',
      style: {
        lineHeightRule: 'exact',
        lineHeightPt: 20,
        spaceBeforePt: 40,
        contextualSpacing: true,
      },
    });
    const extra = para('CCCC', {
      style: { lineHeightRule: 'exact', lineHeightPt: 40 },
    });
    // Collapsed (not contextual): 20+40+20+40 = 120pt → extra overflows.
    const res = paginateDocument(makeDoc([a, b, extra]), m);
    expect(res.pages).toHaveLength(2);
  });
});

describe('numeric orphans / widows pagination hints', () => {
  it('honors orphans=3 and widows=3 when present', () => {
    const lines = [10, 10, 10, 10, 10, 10];
    expect(planParagraphSplit(lines, 25, { orphans: 3, widows: 3 })).toBe(0);
    expect(planParagraphSplit(lines, 35, { orphans: 3, widows: 3 })).toBe(3);
    expect(planParagraphSplit(lines, 55, { orphans: 3, widows: 3 })).toBe(3);
    expect(planParagraphSplit([10, 10, 10, 10], 25, { orphans: 3, widows: 3 })).toBe(0);
  });

  it('keeps the default widowControl contract when numeric counts are absent', () => {
    const lines = [10, 10, 10, 10, 10, 10];
    expect(planParagraphSplit(lines, 35, {})).toBe(3);
    expect(planParagraphSplit(lines, 55, {})).toBe(4);
    expect(planParagraphSplit(lines, 35, { widowControl: false })).toBe(3);
  });
});

describe('first-line indent wrapping', () => {
  const m = createHeuristicMeasureAdapter();

  it('shortens the first line for a positive first-line indent', () => {
    const sample = 'The quick brown fox jumps.';
    const plain = para(sample, { fontSizePt: 12, fontFamily: 'Times New Roman' });
    const indented = para(sample, {
      fontSizePt: 12,
      fontFamily: 'Times New Roman',
      style: { firstLineIndentPt: 80 },
    });
    expect(m.measureParagraphLineHeightsPt(plain, 160)).toHaveLength(1);
    expect(m.measureParagraphLineHeightsPt(indented, 160).length).toBeGreaterThan(1);
  });
});

describe('academic corpus pagination calibration', () => {
  const m = createHeuristicMeasureAdapter();
  const files = [
    'ucl-thesis-template.docx',
    'libreoffice-thesis.odt',
    'bme-engineering-thesis.docx',
    'ieee-transactions-two-column.docx',
    'plos-one-template.docx',
  ] as const;

  it('paginates present academic corpus files with calibrated page counts', () => {
    const counts: Record<string, { pages: number; content: number }> = {};
    for (const name of files) {
      const path = resolve(ACADEMIC, name);
      if (!existsSync(path)) continue;
      const ir = parseDocument(new Uint8Array(readFileSync(path)));
      if (ir.kind !== 'flow') continue;
      const res = paginateDocument(ir, m);
      counts[name] = { pages: res.pages.length, content: res.contentPageCount ?? res.pages.length };
    }

    if (counts['ucl-thesis-template.docx'] !== undefined) {
      const ucl = counts['ucl-thesis-template.docx']!;
      // Before Round 2B: 56 physical / 39 content. Odd-page section blanks remain
      // spec-faithful; collapsed spacing + top-of-page spaceBefore suppression
      // pull the physical count toward LibreOffice's ~38.
      expect(ucl.pages).toBe(43);
      expect(ucl.content).toBe(32);
    }
    if (counts['ieee-transactions-two-column.docx'] !== undefined) {
      expect(counts['ieee-transactions-two-column.docx']!.pages).toBeLessThanOrEqual(10);
    }
    if (counts['plos-one-template.docx'] !== undefined) {
      expect(counts['plos-one-template.docx']!.pages).toBeLessThanOrEqual(6);
    }
  });
});
