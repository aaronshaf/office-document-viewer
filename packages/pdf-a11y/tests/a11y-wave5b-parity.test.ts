import { describe, expect, it } from 'vitest';

import { extractOrderedLines, computeDocumentBodySize } from '../src/layout.js';
import { partitionArtifactsAndFootnotes } from '../src/footnotesAndArtifacts.js';
import { buildDocumentSemanticBlocks } from '../src/headingsAndLists.js';
import { detectTablesOnPage } from '../src/tables.js';
import { restoreEmbeddedLtrRuns } from '../src/scripts.js';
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
    widthPt: extra.widthPt ?? Math.max(8, text.length * 6),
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

describe('wave 5b parity', () => {
  it('merges double-spaced body lines and still splits on a blank line', () => {
    const lead = 24.5;
    const lines = [
      'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do',
      'eiusmod tempor incididunt ut labore et dolore magna aliqua ut enim',
      'ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut',
      'aliquip ex ea commodo consequat duis aute irure dolor in reprehenderit',
      'pariatur excepteur sint occaecat cupidatat non proident sunt in culpa.',
    ];
    const spans = lines.map((text, i) => span(`l${i}`, text, 72, 200 + i * lead, { widthPt: 420 }));
    spans.push(
      span('n', 'Second paragraph starts after the blank line in this template.', 72, 200 + 4 * lead + 46, {
        widthPt: 420,
      }),
    );
    const p = page(spans);
    const ordered = extractOrderedLines(p);
    const sem = buildDocumentSemanticBlocks([p], [ordered.lines], computeDocumentBodySize([p]));
    const paras = (sem.blocksByPage[0] ?? []).filter((b) => b.kind === 'paragraph');
    expect(paras.length).toBeGreaterThanOrEqual(2);
    const joined = paras.map((b) => (b.kind === 'paragraph' ? b.text : '')).join('\n');
    expect(joined).toMatch(/consectetur adipiscing elit, sed do eiusmod tempor/);
    expect(joined).toMatch(/ullamco laboris nisi ut aliquip/);
    const second = paras.find((b) => b.kind === 'paragraph' && b.text.includes('Second paragraph'));
    expect(second?.kind === 'paragraph' && second.text.includes('consectetur')).toBe(false);
  });

  it('keeps embedded LTR numbers in logical order inside an RTL line', () => {
    expect(restoreEmbeddedLtrRuns(['$', '1', '=', '3', '.', '102'].map((text) => ({ text }))).map((t) => t.text)).toEqual([
      '$',
      '1',
      '=',
      '102',
      '.',
      '3',
    ]);
    const p = page([
      span('end', 'ןפיל', 72, 200, { widthPt: 36 }),
      span('d1', '16', 116, 200, { widthPt: 14 }),
      span('s1', '/', 132, 200, { widthPt: 6 }),
      span('d2', '4', 140, 200, { widthPt: 8 }),
      span('s2', '/', 150, 200, { widthPt: 6 }),
      span('d3', '2014', 158, 200, { widthPt: 28 }),
      span('start', 'םולש', 196, 200, { widthPt: 36 }),
      span('yen', 'ןיי', 72, 230, { widthPt: 24 }),
      span('n102', '102', 100, 230, { widthPt: 22 }),
      span('dot', '.', 124, 230, { widthPt: 4 }),
      span('n3', '3', 130, 230, { widthPt: 8 }),
      span('eq', '=', 142, 230, { widthPt: 8 }),
      span('n1', '1', 154, 230, { widthPt: 8 }),
      span('dol', '$', 166, 230, { widthPt: 8 }),
      span('start2', 'םולש', 184, 230, { widthPt: 36 }),
    ]);
    const { lines } = extractOrderedLines(p);
    const date = lines.find((l) => l.text.includes('2014'));
    const money = lines.find((l) => l.text.includes('102'));
    expect(date?.text).toMatch(/שלום/);
    expect(date?.text).toMatch(/16\s*\/\s*4\s*\/\s*2014/);
    expect(date?.text).not.toMatch(/2014\s*\/\s*4\s*\/\s*16/);
    expect(date && date.text.indexOf('שלום')).toBeLessThan(date ? date.text.indexOf('16') : 0);
    expect(money?.text).toMatch(/102\.3/);
    expect(money?.text).not.toMatch(/3\.102/);
    expect(money?.text).toMatch(/\$1=/);
  });

  it('does not promote a long RTL sentence whose period sits at the start', () => {
    const sentence = '.עלינו לזכור שהצלחת הטיול תלויה בכל אחד מאתנו אחד הכללים החשובים הוא עמידה בלוח';
    const body = 'מקווה שדף מידע זה יהיה לכם לעזר אם לאחר מפגש הקבוצה תתעוררנה שאלות נוספות כאן היום.';
    const spans = [
      span('b0', body, 72, 120, { widthPt: 460 }),
      span('b1', body, 72, 144, { widthPt: 460 }),
      span('b2', body, 72, 168, { widthPt: 460 }),
      span('b3', body, 72, 192, { widthPt: 460 }),
      span('h', sentence, 72, 240, { fontSizePt: 16, bold: true, widthPt: 480 }),
      span('b4', body, 72, 280, { widthPt: 460 }),
      span('b5', body, 72, 304, { widthPt: 460 }),
      span('b6', body, 72, 328, { widthPt: 460 }),
    ];
    const p = page(spans);
    const ordered = extractOrderedLines(p);
    const sem = buildDocumentSemanticBlocks([p], [ordered.lines], 12);
    const headings = (sem.blocksByPage[0] ?? []).filter((b) => b.kind === 'heading');
    expect(headings.some((h) => h.kind === 'heading' && h.text.includes('לזכור'))).toBe(false);
  });

  it('reads a same-size keyword footnote and ignores a boxed rule around a list item', () => {
    const p = page(
      [
        span('b', 'Portrait section with a note in the body of the page.', 72, 200, { widthPt: 280 }),
        span('ref', '3', 354, 196, { fontSizePt: 7, widthPt: 6 }),
        span('item', '1. Top-level decimal item', 90, 714, { widthPt: 140 }),
        span('m', '3', 72, 740, { widthPt: 8 }),
        span('fn', 'Footnote 3: explanatory text for the multi-page torture test.', 82, 740, { widthPt: 320 }),
      ],
      {
        graphics: [
          { kind: 'h-line', bbox: { x0: 72, y0: 601, x1: 230, y1: 601 } },
          { kind: 'h-line', bbox: { x0: 72, y0: 619, x1: 230, y1: 619 } },
          { kind: 'v-line', bbox: { x0: 72, y0: 601, x1: 73, y1: 619 } },
          { kind: 'v-line', bbox: { x0: 229, y0: 601, x1: 230, y1: 619 } },
        ],
      },
    );
    const lines = extractOrderedLines(p).lines;
    const parts = partitionArtifactsAndFootnotes([p], [lines], computeDocumentBodySize([p]));
    expect(parts[0]?.footnotes.map((f) => f.text).join(' ')).toContain('explanatory text');
    expect(parts[0]?.footnotes.some((f) => /decimal item/i.test(f.text))).toBe(false);
    expect(parts[0]?.contentLines.some((l) => l.text.includes('decimal item'))).toBe(true);
  });

  it('does not treat a running footer under a real footnote rule as another note', () => {
    const p = page(
      [
        span('b', 'Body of the column discusses the verifier and the layout engine here.', 54, 200, {
          widthPt: 240,
          fontSizePt: 9,
        }),
        span('ref', '1', 300, 196, { fontSizePt: 6, widthPt: 4 }),
        span('fn', 'Figures in Table I and Fig. 1 are illustrative values chosen to exercise the', 54, 727, {
          fontSizePt: 8,
          widthPt: 200,
        }),
        span('foot', 'Odv verification report — IEEE two-column showcase', 54, 763, { fontSizePt: 8, widthPt: 240 }),
      ],
      {
        graphics: [{ kind: 'h-line', bbox: { x0: 54, y0: 716, x1: 115, y1: 716.6 } }],
      },
    );
    const lines = extractOrderedLines(p).lines;
    const parts = partitionArtifactsAndFootnotes([p], [lines], 11);
    const notes = parts[0]?.footnotes.map((f) => f.text) ?? [];
    expect(notes.some((t) => t.includes('illustrative values'))).toBe(true);
    expect(notes.some((t) => /verification report/i.test(t))).toBe(false);
  });

  it('reconstructs a signature underline pair as a table with an empty middle column', () => {
    const p = page(
      [
        span('date', '15 December 2026', 124, 592, { widthPt: 91 }),
        span('sign', 'Sign here', 385, 555, { widthPt: 50 }),
        span('lbl', 'Date', 158, 613, { widthPt: 24 }),
        span('name', 'Your name', 381, 613, { widthPt: 55 }),
      ],
      {
        graphics: [
          { kind: 'h-line', bbox: { x0: 110, y0: 598, x1: 229, y1: 598.4 } },
          { kind: 'h-line', bbox: { x0: 315, y0: 598, x1: 500, y1: 598.4 } },
        ],
      },
    );
    const { tables } = detectTablesOnPage(p, 12);
    expect(tables).toHaveLength(1);
    expect(tables[0]?.provenance.rule).toBe('underline-pair-table');
    expect(tables[0]?.rows.map((r) => r.cells.map((c) => c.text))).toEqual([
      ['15 December 2026', '', 'Sign here'],
      ['Date', '', 'Your name'],
    ]);
    expect(tables[0]?.rows[0]?.isHeaderRow).toBe(false);
  });

  it('does not cut a column gutter through spans that nearly touch', () => {
    const spans: PdfA11ySpanInput[] = [];
    for (let i = 0; i < 6; i++) {
      spans.push(span(`l${i}`, `Left column sentence ${i} here`, 72, 120 + i * 16, { widthPt: 150 }));
      spans.push(span(`r${i}`, `Right column sentence ${i} here`, 340, 120 + i * 16, { widthPt: 160 }));
    }
    spans.push(span('a', 'ELEGANT AND E', 90, 230, { widthPt: 180 }));
    spans.push(span('b', 'LOQUENT TITLE', 271, 230, { widthPt: 140 }));
    const { lines } = extractOrderedLines(page(spans));
    const title = lines.find((l) => l.text.includes('LOQUENT'));
    expect(title?.text).toMatch(/ELEGANT AND ELOQUENT TITLE/);
  });

  it('does not treat a repeated margin label beside captions as a second column', () => {
    const spans: PdfA11ySpanInput[] = [];
    for (let i = 0; i < 6; i++) {
      spans.push(span(`h${i}`, 'List of Figures', 72, 140 + i * 18, { widthPt: 78 }));
      spans.push(
        span(`c${i}`, `Illustration of scheme number ${i} in the review`, 168, 140 + i * 18, { widthPt: 250 }),
      );
    }
    const { lines } = extractOrderedLines(page(spans));
    expect(lines.some((l) => l.text.includes('List of Figures') && l.text.includes('Illustration'))).toBe(true);
  });

  it('joins a hanging-indent wrap onto the paragraph instead of starting a new one', () => {
    const spans = [
      span('a', 'Padgett, C. G. Gunther, and T. Hattori, "Overview of wireless', 72, 200, { widthPt: 430 }),
      span('b', 'personal communications," IEEE Communications Magazine, vol. 33.', 108, 216, { widthPt: 390 }),
      span('c', 'A following reference starts back at the left margin here.', 72, 270, { widthPt: 400 }),
      span('d', 'Body filler line to establish the leading of this page one.', 72, 320, { widthPt: 420 }),
      span('e', 'Body filler line to establish the leading of this page two.', 72, 344, { widthPt: 420 }),
      span('f', 'Body filler line to establish the leading of this page three.', 72, 368, { widthPt: 420 }),
    ];
    const p = page(spans);
    const ordered = extractOrderedLines(p);
    const sem = buildDocumentSemanticBlocks([p], [ordered.lines], 12);
    const paras = (sem.blocksByPage[0] ?? []).filter((b) => b.kind === 'paragraph');
    const bib = paras.find((b) => b.kind === 'paragraph' && b.text.includes('Padgett'));
    expect(bib?.kind === 'paragraph' && bib.text.includes('Communications Magazine')).toBe(true);
    expect(bib?.kind === 'paragraph' && bib.text.includes('following reference')).toBe(false);
  });

  it('keeps a right-margin page number on the table-of-contents line', () => {
    const p = page([
      span('t', '1.1.3 Another subheader', 72, 200, { widthPt: 160 }),
      span('n', '3', 520, 200, { widthPt: 10 }),
    ]);
    const { lines } = extractOrderedLines(p);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).toMatch(/Another subheader/);
    expect(lines[0]?.text).toMatch(/3$/);
  });

  it('does not treat a right-margin page-number column as a table', () => {
    const rows = [
      ['Abstract', 'i'],
      ['Acknowledgement (optional)', 'ii'],
      ['Acronyms (optional)', 'iii'],
      ['List of Figures', 'v'],
    ];
    const p = page(
      rows.flatMap(([title, num], i) => [
        span(`t${i}`, title ?? '', 72, 100 + i * 16, { widthPt: Math.max(40, (title ?? '').length * 5) }),
        span(`n${i}`, num ?? '', 540, 100 + i * 16, { widthPt: 16 }),
      ]),
    );
    expect(detectTablesOnPage(p, 12).tables).toHaveLength(0);
  });
});
