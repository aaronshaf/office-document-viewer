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

describe('footnotesAndArtifacts — butted markers, plain-number endnotes, symbol remarks', () => {
  const refSpans = (marks: readonly string[]): PdfA11ySpanInput[] =>
    marks.flatMap((m, i) => {
      const y = 120 + i * 20;
      return [
        span(`b${m}`, `Body sentence number ${m} makes a cited claim in the text`, 72, y, { fontSizePt: 11, widthPt: 400 }),
        span(`r${m}`, m, 474, y - 5, { fontSizePt: 6.4, widthPt: 4 }),
      ];
    });

  it('detects a same-size bare-number marker butted against smaller note text ("1(Goldberg 2009)")', () => {
    const notes = ['(Goldberg 2009, 2)', '(Coinage Act 1971)', '(Chitty 2023, §21-084)'];
    const spans: PdfA11ySpanInput[] = [
      ...refSpans(['1', '2', '3']),
      ...notes.flatMap((n, i) => [
        span(`m${i}`, String(i + 1), 72, 652 + i * 15, { fontSizePt: 11, widthPt: 6 }),
        span(`t${i}`, n, 78, 652 + i * 15, { fontSizePt: 10, widthPt: 140 }),
      ]),
    ];
    const [part] = runPartition([page(3, spans)]);
    expect(part?.footnotes.map((f) => f.marker)).toEqual(['1', '2', '3']);
    expect(part?.footnotes[1]?.text).toBe('(Coinage Act 1971)');
    expect(part?.noteRefs.size).toBe(3);
  });

  it('does not treat a body line that starts with a number in the body face as a note', () => {
    const spans: PdfA11ySpanInput[] = [
      ...refSpans(['1']),
      span('x1', '34', 72, 652, { fontSizePt: 11, widthPt: 12 }),
      span('x2', 'cm of rainfall fell in the valley during the season', 84, 652, { fontSizePt: 11, widthPt: 300 }),
    ];
    const [part] = runPartition([page(3, spans)]);
    expect(part?.footnotes).toHaveLength(0);
  });

  const endnotePage = (n: number, first: number, count: number, withHeading?: string): PdfA11yPageInput => {
    const spans: PdfA11ySpanInput[] = [];
    let y = 72;
    if (withHeading !== undefined) {
      spans.push(span(`h${n}`, withHeading, 72, y, { fontSizePt: 14, widthPt: 120 }));
      y += 30;
    }
    for (let i = 0; i < count; i++) {
      spans.push(span(`e${n}-${i}a`, String(first + i), 72, y, { fontSizePt: 10, widthPt: 8 }));
      spans.push(
        span(`e${n}-${i}b`, i % 2 === 0 ? 'Ibid.' : `Author, Some Work ${first + i} (Place: Press, 2001), 12.`, 82, y, {
          fontSizePt: 10,
          widthPt: i % 2 === 0 ? 24 : 260,
        }),
      );
      y += 14;
    }
    return page(n, spans);
  };

  it('links a plain-number endnote chain (1, 2, 3, …) to earlier superscript references', () => {
    const body = page(1, refSpans(['1', '2', '3', '4']));
    const parts = runPartition([body, endnotePage(2, 1, 4)]);
    expect(parts[1]?.footnotes.map((f) => f.marker)).toEqual(['1', '2', '3', '4']);
    expect(parts[1]?.footnotes[0]?.text).toBe('Ibid.');
    expect(parts[0]?.noteRefs.size).toBe(4);
  });

  it('continues a plain endnote chain across a page break', () => {
    const body = page(1, refSpans(['1', '2', '3', '4', '5']));
    const parts = runPartition([body, endnotePage(2, 1, 3), endnotePage(3, 4, 2)]);
    expect(parts[1]?.footnotes.map((f) => f.marker)).toEqual(['1', '2', '3']);
    expect(parts[2]?.footnotes.map((f) => f.marker)).toEqual(['4', '5']);
  });

  it('rejects a numbered chain under a References heading (bibliography, not notes)', () => {
    const body = page(1, refSpans(['1', '2', '3', '4']));
    const parts = runPartition([body, endnotePage(2, 1, 4, 'References')]);
    expect(parts[1]?.footnotes).toHaveLength(0);
  });

  it('rejects numbered-list chains ("1." / "2.") and non-"References" literature headings', () => {
    const body = page(1, refSpans(['1', '2', '3', '4']));
    const dotted = (n: number, heading?: string): PdfA11yPageInput => {
      const spans: PdfA11ySpanInput[] = [];
      let y = 72;
      if (heading !== undefined) {
        spans.push(span(`h${n}`, heading, 72, y, { fontSizePt: 14, widthPt: 200 }));
        y += 30;
      }
      for (let i = 1; i <= 4; i++, y += 14) {
        spans.push(span(`d${n}-${i}`, `${i}. Author, Some Work ${i} (Place: Press, 2001), 12.`, 72, y, { fontSizePt: 10, widthPt: 300 }));
      }
      return page(n, spans);
    };
    expect(runPartition([body, dotted(2)])[1]?.footnotes).toHaveLength(0);
    // Bare numbers under a literature-style heading are bibliography too.
    const bare = endnotePage(2, 1, 4, 'THE LIST OF USED LITERATURE');
    expect(runPartition([body, bare])[1]?.footnotes).toHaveLength(0);
  });

  it('rejects line-numbered code listings and axis labels that merely look like a numbered chain', () => {
    const body = page(1, refSpans(['1', '2', '3', '4']));
    const listing = page(2, [
      ...['int foo(int base, int exp) {', 'while (i < exp) {', 'result = result * base;', '}'].flatMap((t, i) => [
        span(`n${i}`, String(i + 1), 72, 100 + i * 12, { fontSizePt: 10, widthPt: 6 }),
        span(`c${i}`, t, 84, 100 + i * 12, { fontSizePt: 10, widthPt: 200 }),
      ]),
    ]);
    expect(runPartition([body, listing])[1]?.footnotes).toHaveLength(0);
    const axis = page(2, [
      ...['–10–1', '–21–2', '–32–3', '–43–4'].map((t, i) => span(`a${i}`, `${i + 1}${t}`, 72, 100 + i * 12, { fontSizePt: 10, widthPt: 40 })),
    ]);
    expect(runPartition([body, axis])[1]?.footnotes).toHaveLength(0);
  });

  it('does not accept an isolated plain-number line as an endnote', () => {
    const body = page(1, refSpans(['1', '2', '3']));
    const parts = runPartition([body, endnotePage(2, 2, 1)]);
    expect(parts[1]?.footnotes).toHaveLength(0);
  });

  it('keeps an unreferenced "*Corresponding author" line inside the preceding numbered note', () => {
    const spans: PdfA11ySpanInput[] = [
      ...refSpans(['1', '2']),
      span('n1m', '1', 72, 672, { fontSizePt: 10, widthPt: 6 }),
      span('n1t', ' - PhD Scholar, Faculty of Islamic Studies, International Islamic University', 78, 672, {
        fontSizePt: 9,
        widthPt: 440,
      }),
      span('n1c', 'Islamabad', 72, 686, { fontSizePt: 9, widthPt: 44 }),
      span('star', '*Corresponding author email address: someone@example.org', 72, 701, { fontSizePt: 10, widthPt: 330 }),
      span('n2m', '2', 72, 717, { fontSizePt: 10, widthPt: 6 }),
      span('n2t', ' - Assistant Professor, Faculty of Islamic Studies, International Islamic', 78, 717, {
        fontSizePt: 10,
        widthPt: 425,
      }),
    ];
    const [part] = runPartition([page(1, spans, { widthPt: 595, heightPt: 842 })]);
    expect(part?.footnotes.map((f) => f.marker)).toEqual(['1', '2']);
    expect(part?.footnotes[0]?.text).toContain('*Corresponding author email address');
  });
});
