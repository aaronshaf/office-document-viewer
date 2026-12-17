import { describe, expect, it } from 'vitest';
import { partitionArtifactsAndFootnotes } from '../src/footnotesAndArtifacts.js';
import { computeDocumentBodySize, extractOrderedLines } from '../src/layout.js';
import type { PdfA11yPageInput, PdfA11yRuleOrRect, PdfA11ySpanInput } from '../src/types.js';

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
    widthPt: extra.widthPt ?? Math.max(4, [...text].length * size * 0.5),
    ...extra,
  };
}

function page(
  pageNumber: number,
  spans: PdfA11ySpanInput[],
  extra: Partial<PdfA11yPageInput> = {},
): PdfA11yPageInput {
  return { pageNumber, widthPt: 595, heightPt: 842, spans, ...extra };
}

function hrule(x0: number, x1: number, y: number): PdfA11yRuleOrRect {
  return { kind: 'h-line', bbox: { x0, y0: y, x1, y1: y + 0.5 } };
}

function runPartition(pages: readonly PdfA11yPageInput[]) {
  const body = computeDocumentBodySize(pages);
  const pageLines = pages.map((p) => extractOrderedLines(p).lines);
  return partitionArtifactsAndFootnotes(pages, pageLines, body);
}

describe('footnotesAndArtifacts — splitting, CJK, two-column guards, endnotes, and artifacts', () => {
  it('splits consecutive footnotes with separate-line superscript markers and ignores plain-number continuations', () => {
    const p = page(
      2,
      [
        span('b1', 'Main body paragraph discusses prior work', 72, 120, { fontSizePt: 10, widthPt: 420 }),
        span('r1', '1', 494, 116, { fontSizePt: 5.8, widthPt: 3.5 }),
        span('b2', 'and another topic in detail', 72, 140, { fontSizePt: 10, widthPt: 420 }),
        span('r2', '2', 494, 136, { fontSizePt: 5.8, widthPt: 3.5 }),
        span('b3', 'with a third note reference', 72, 160, { fontSizePt: 10, widthPt: 420 }),
        span('r3', '3', 494, 156, { fontSizePt: 5.8, widthPt: 3.5 }),

        // Footnote 1: raised superscript "1" on its own baseline + wrapped line starting with "34 с."
        span('m1', '1', 71, 614.6, { fontSizePt: 5.8, widthPt: 3.3 }),
        span('f1a', 'Semenova A.L. First bibliographic reference line with title.', 76.3, 619.1, {
          fontSizePt: 8,
          widthPt: 420,
        }),
        span('f1b', '34 с.', 71, 629.6, { fontSizePt: 8, widthPt: 18 }),

        // Footnote 2: raised superscript "2" on its own baseline + continuation starting with "8. An expression..."
        span('m2', '2', 71, 642.5, { fontSizePt: 5.8, widthPt: 3.3 }),
        span('f2a', 'Nakagawa Y. Second bibliographic reference quoting Austin p.', 76.3, 647.0, {
          fontSizePt: 8,
          widthPt: 420,
        }),
        span('f2b', '8. An expression that continues the same footnote sentence.', 71, 657.5, {
          fontSizePt: 8,
          widthPt: 420,
        }),

        // Footnote 3: accidental duplicate stacked markers "3" + "3" before text
        span('m3a', '3', 71, 671.0, { fontSizePt: 5.8, widthPt: 3.3 }),
        span('m3b', '3', 157, 671.8, { fontSizePt: 4.6, widthPt: 3.3 }),
        span('f3', 'Geyser M.M. Third bibliographic reference entry.', 163, 675.5, {
          fontSizePt: 8,
          widthPt: 300,
        }),
      ],
      { graphics: [hrule(71, 191, 605)] },
    );

    const parts = runPartition([p]);
    const notes = parts[0]?.footnotes ?? [];
    expect(notes).toHaveLength(3);
    expect(notes.map((n) => n.marker)).toEqual(['1', '2', '3']);
    expect(notes[0]?.text).toContain('Semenova A.L.');
    expect(notes[0]?.text).toContain('34 с.');
    expect(notes[1]?.text).toContain('Nakagawa Y.');
    expect(notes[1]?.text).toContain('8. An expression');
    expect(notes[2]?.text).toBe('Geyser M.M. Third bibliographic reference entry.');
    expect(parts[0]?.contentLines.some((l) => l.text.trim() === '3')).toBe(false);
  });

  it('detects CJK footnotes without ASCII whitespace after markers', () => {
    const p = page(
      7,
      [
        span('b1', '本文ではスタイルを設定しています', 71, 200, { fontSizePt: 11, widthPt: 400 }),
        span('r1', '1', 473, 195.5, { fontSizePt: 6, widthPt: 4 }),
        span('b2', '別の段落でも同様に設定します', 71, 220, { fontSizePt: 11, widthPt: 400 }),
        span('r2', '2', 473, 215.5, { fontSizePt: 6, widthPt: 4 }),
        span('m1', '1', 71, 707.4, { fontSizePt: 5.8, widthPt: 3.5 }),
        span('f1', '互換性を確保するために残していますが使わないで下さい。', 77, 711.3, {
          fontSizePt: 10,
          widthPt: 400,
        }),
        span('f2', '2)マウスで文字列をドラッグするか方向キーを押して下さい。', 71, 728.0, {
          fontSizePt: 10,
          widthPt: 400,
        }),
        span('f3', '注3 ただし本文用のレイアウトを注に適応すると崩れます。', 71, 744.0, {
          fontSizePt: 10,
          widthPt: 400,
        }),
      ],
      { graphics: [hrule(71, 184, 696.5)] },
    );

    const parts = runPartition([p]);
    const notes = parts[0]?.footnotes ?? [];
    expect(notes).toHaveLength(3);
    expect(notes.map((n) => n.marker)).toEqual(['1', '2', '3']);
    expect(notes[0]?.text).toBe('互換性を確保するために残していますが使わないで下さい。');
    expect(notes[1]?.text).toBe('マウスで文字列をドラッグするか方向キーを押して下さい。');
    expect(notes[2]?.text).toBe('ただし本文用のレイアウトを注に適応すると崩れます。');
  });

  it('never misclassifies hyperlink underlines, table interior borders, or ALL-CAPS headings as footnotes', () => {
    const bodyCol = (prefix: string, x: number, y0: number, rows: number): PdfA11ySpanInput[] =>
      Array.from({ length: rows }, (_, i) =>
        span(`${prefix}${i}`, `${prefix} body column line number ${i} with normal prose text.`, x, y0 + i * 12, {
          fontSizePt: 10,
          widthPt: 245,
        }),
      );

    const p = page(
      5,
      [
        // Full-width running header at top must not inflate column width
        span('hdr', '> REPLACE THIS LINE WITH YOUR MANUSCRIPT ID <', 47, 42, { fontSizePt: 8, widthPt: 450 }),
        ...bodyCol('L', 47, 100, 12),
        ...bodyCol('R', 313, 100, 12),
        // Left column URL with underline right below baseline
        span('url', 'https://journals.example.org/policies/', 47, 560, { fontSizePt: 10, widthPt: 180 }),
        // ALL-CAPS small-caps heading below the underline
        span('h1', 'II. G', 60, 585, { fontSizePt: 10, widthPt: 25 }),
        span('h2', 'UIDELINES FOR PREPARATION', 85, 585, { fontSizePt: 8, widthPt: 130 }),
        span('bAfter', 'When submitting your manuscript select Page Layout from View menu.', 47, 602, {
          fontSizePt: 10,
          widthPt: 245,
        }),
        // Right column: small-font bibliography lines that must NOT merge with left column
        span('ref1', '[9] Author Name, Book Title, City, 2020, pp. 10-20.', 313, 588, {
          fontSizePt: 8,
          widthPt: 240,
        }),
      ],
      {
        graphics: [
          // Hyperlink underline ~1.2pt below URL baseline
          hrule(47, 145, 561.2),
        ],
      },
    );

    const parts = runPartition([p]);
    expect(parts[0]?.footnotes).toHaveLength(0);
    expect(parts[0]?.contentLines.some((l) => l.text.includes('GUIDELINES FOR PREPARATION'))).toBe(true);
  });

  it('detects bottom-of-page unruled superscript footnotes even when table text lowers document bodySize', () => {
    const tableSpans: PdfA11ySpanInput[] = [];
    for (let r = 0; r < 14; r++) {
      tableSpans.push(
        span(`t${r}`, `Row ${r} dense compact table cell contents here`, 72, 100 + r * 14, {
          fontSizePt: 7.5,
          widthPt: 400,
        }),
      );
    }
    const p = page(17, [
      ...tableSpans,
      span('m4', '4', 72, 706, { fontSizePt: 5.8, widthPt: 3.5 }),
      span('f4', 'TRANS is the short form for condition TRANSGRESSION.', 76, 710, {
        fontSizePt: 10,
        widthPt: 300,
      }),
      span('m5', '5', 72, 722, { fontSizePt: 5.8, widthPt: 3.5 }),
      span('f5', 'FIRST is the short form for condition FIRST_CASE.', 76, 726, {
        fontSizePt: 10,
        widthPt: 300,
      }),
    ]);

    const parts = runPartition([p]);
    const notes = parts[0]?.footnotes ?? [];
    expect(notes).toHaveLength(2);
    expect(notes.map((n) => n.marker)).toEqual(['4', '5']);
    expect(notes[0]?.text).toBe('TRANS is the short form for condition TRANSGRESSION.');
    expect(notes[1]?.text).toBe('FIRST is the short form for condition FIRST_CASE.');
  });

  it('detects document-level endnotes on trailing pages with numeric or lowercase Roman markers', () => {
    const p1 = page(1, [
      span('b1', 'First body line referencing an endnote', 72, 120, { fontSizePt: 11, widthPt: 220 }),
      span('r1', 'i', 293, 115.5, { fontSizePt: 6, widthPt: 3 }),
      span('b2', 'Second body line referencing another endnote', 72, 145, { fontSizePt: 11, widthPt: 240 }),
      span('r2', 'ii', 313, 140.5, { fontSizePt: 6, widthPt: 6 }),
      span('b3', 'Extra prose so body font size stays eleven points across page.', 72, 170, {
        fontSizePt: 11,
        widthPt: 400,
      }),
    ]);
    const p2 = page(2, [
      span('ei', 'i', 56.8, 68.2, { fontSizePt: 5.8, widthPt: 3 }),
      span('et1', 'Conroy RM, Pyörälä K. Ten-year risk of fatal cardiovascular disease.', 61, 72, {
        fontSizePt: 9,
        widthPt: 420,
      }),
      span('eii', 'ii', 56.8, 96.0, { fontSizePt: 5.8, widthPt: 5 }),
      span('et2', 'Boekel NB, Schaapveld M. Cardiovascular disease risk in a large cohort.', 63, 100, {
        fontSizePt: 9,
        widthPt: 420,
      }),
    ]);

    const parts = runPartition([p1, p2]);
    expect(parts[1]?.footnotes).toHaveLength(2);
    expect(parts[1]?.footnotes.map((f) => f.marker)).toEqual(['i', 'ii']);
    expect(parts[1]?.contentLines).toHaveLength(0);
    expect(parts[0]?.noteRefs.get('r1')).toEqual({ marker: 'i', targetFootnoteId: 'fn-p2-i' });
    expect(parts[0]?.noteRefs.get('r2')).toEqual({ marker: 'ii', targetFootnoteId: 'fn-p2-ii' });
  });

  it('stitches cross-page unmarked footnote overflow continuations onto the preceding footnote', () => {
    const p1 = page(
      9,
      [
        span('b1', 'Body text on page one with note reference', 72, 200, { fontSizePt: 12, widthPt: 300 }),
        span('r1', '32', 374, 195, { fontSizePt: 7, widthPt: 8 }),
        span('m32', '32', 72, 730, { fontSizePt: 7, widthPt: 8 }),
        span('f32', 'This long footnote begins on page one and continues into', 82, 735, {
          fontSizePt: 10,
          widthPt: 400,
        }),
      ],
      { graphics: [hrule(72, 180, 720)] },
    );
    const p2 = page(
      10,
      [
        span('b2', 'Body text continues at top of page two with normal column width.', 72, 200, {
          fontSizePt: 12,
          widthPt: 420,
        }),
        span('f32c', 'the next page without terminal punctuation at the break.', 72, 700, {
          fontSizePt: 10,
          widthPt: 400,
        }),
        span('m33', '33', 72, 720, { fontSizePt: 7, widthPt: 8 }),
        span('f33', 'Subsequent footnote on page two.', 82, 725, { fontSizePt: 10, widthPt: 300 }),
      ],
      { graphics: [hrule(72, 180, 685)] },
    );

    const parts = runPartition([p1, p2]);
    expect(parts[0]?.footnotes).toHaveLength(1);
    expect(parts[0]?.footnotes[0]?.text).toBe(
      'This long footnote begins on page one and continues into the next page without terminal punctuation at the break.',
    );
    expect(parts[1]?.footnotes).toHaveLength(1);
    expect(parts[1]?.footnotes[0]?.marker).toBe('33');
  });

  it('merges multi-line cross-page running footers into one artifact while keeping page numbers separate', () => {
    const mkPage = (n: number) =>
      page(n, [
        span(`b${n}`, `Body paragraph on page ${n} with plenty of prose text.`, 72, 200, {
          fontSizePt: 11,
          widthPt: 420,
        }),
        span(`ft1-${n}`, 'How to write a dissertation: long document management for BSc Biomedical', 72, 773, {
          fontSizePt: 11,
          widthPt: 440,
        }),
        span(`ft2-${n}`, 'students v5 060826', 72, 788, { fontSizePt: 11, widthPt: 120 }),
        span(`pn-${n}`, String(n), 500, 810, { fontSizePt: 11, widthPt: 10 }),
      ]);

    const parts = runPartition([mkPage(1), mkPage(2), mkPage(3), mkPage(4)]);
    for (const part of parts) {
      expect(part.artifacts.map((a) => a.kind)).toEqual(['running-footer', 'page-number']);
      expect(part.artifacts[0]?.text).toBe(
        'How to write a dissertation: long document management for BSc Biomedical students v5 060826',
      );
      expect(part.artifacts[0]?.provenance.spanIds).toHaveLength(2);
    }
  });
});
