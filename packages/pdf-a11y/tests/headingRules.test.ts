import { describe, expect, it } from 'vitest';

import {
  findContentsRows,
  headingNumberDepth,
  isPageNumberText,
  numberedHeadingInfo,
} from '../src/headingsAndLists.js';
import { inferPdfAccessibility } from '../src/index.js';
import { matchOutlineToLines, normalizeOutlineText } from '../src/outline.js';
import type { VisualLine } from '../src/layout.js';
import type { PdfA11yBlockNode, PdfA11yOutlineEntry, PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';

const BODY = 11;
const LINE =
  'The committee reviewed the proposal carefully and recommended several changes to the original plan.';

function span(id: string, text: string, y: number, extra: Partial<PdfA11ySpanInput> = {}): PdfA11ySpanInput {
  return {
    id,
    text,
    xPt: 72,
    yPt: y,
    widthPt: Math.min(460, text.length * 5.2),
    fontSizePt: BODY,
    ...extra,
  };
}

/** A page of body-sized prose lines (16 pt leading) with `extra` spans at fixed baselines. */
function pageOf(
  n: number,
  body: { readonly from: number; readonly count: number },
  extra: readonly PdfA11ySpanInput[],
): PdfA11yPageInput {
  const spans: PdfA11ySpanInput[] = [];
  for (let i = 0; i < body.count; i++) spans.push(span(`b${n}-${i}`, LINE, body.from + i * 16));
  return { pageNumber: n, widthPt: 612, heightPt: 792, spans: [...spans, ...extra] };
}

function headingBlocks(
  pages: readonly PdfA11yPageInput[],
  outline?: readonly PdfA11yOutlineEntry[],
): Array<Extract<PdfA11yBlockNode, { readonly kind: 'heading' }>> {
  const out = inferPdfAccessibility({ pages, ...(outline !== undefined ? { outline } : {}) });
  return out.pages.flatMap((p) =>
    p.blocks.filter((b): b is Extract<PdfA11yBlockNode, { readonly kind: 'heading' }> => b.kind === 'heading'),
  );
}

function headingsOf(pages: readonly PdfA11yPageInput[], outline?: readonly PdfA11yOutlineEntry[]): string[] {
  return headingBlocks(pages, outline).map((b) => b.text);
}

function fakeLine(text: string, y: number, extra: Partial<VisualLine> = {}): VisualLine {
  return {
    y,
    x0: 72,
    x1: 72 + text.length * 5,
    size: BODY,
    spans: [],
    text,
    dir: 'ltr',
    rotated: false,
    isMono: false,
    isArtifact: false,
    ...extra,
  };
}

describe('rule 1: heading size is clustered relative to the document body size', () => {
  const pages = (headSize: number): PdfA11yPageInput[] =>
    [1, 2, 3].map((n) => pageOf(n, { from: 200, count: 12 }, [span(`h${n}`, 'Study design and setting', 120, { fontSizePt: headSize })]));

  it('recalls a heading set one step above the body size (12 pt over 11 pt) without bold', () => {
    expect(headingsOf(pages(12.2))).toContain('Study design and setting');
  });

  it('does not promote lines that are only a hair larger than the body text', () => {
    expect(headingsOf(pages(11.3))).not.toContain('Study design and setting');
  });

  it('keeps a mid-step line out of the headings when it reads like a sentence', () => {
    const sentencePages = [1, 2, 3].map((n) =>
      pageOf(n, { from: 200, count: 12 }, [
        span(`s${n}`, 'This slightly larger line is plainly a full sentence of prose.', 120, { fontSizePt: 12.2 }),
      ]),
    );
    expect(headingsOf(sentencePages).some((h) => /full sentence/.test(h))).toBe(false);
  });

  it('keeps long or run-in "Label:" mid-step lines out of the headings', () => {
    const mk = (text: string) =>
      [1, 2, 3].map((n) => pageOf(n, { from: 200, count: 12 }, [span(`l${n}`, text, 120, { fontSizePt: 12.2 })]));
    const long = 'Participants were recruited through community organisations over a period of eighteen months';
    expect(headingsOf(mk(long))).not.toContain(long);
    expect(headingsOf(mk('Inclusion criteria:'))).not.toContain('Inclusion criteria:');
  });

  it('accepts many headings of one style in a short document (dense tier) but not body-weight text', () => {
    const dense = [1, 2, 3, 4].map((n) =>
      pageOf(
        n,
        { from: 330, count: 20 },
        [0, 1, 2, 3, 4].map((k) => span(`h${n}-${k}`, `Section ${n * 10 + k} overview`, 80 + k * 50, { fontSizePt: 22, bold: true })),
      ),
    );
    const heads = headingsOf(dense);
    expect(heads.length).toBe(20);
    // The same count of body-sized lines is not a heading tier.
    const bodyOnly = [1, 2, 3, 4].map((n) => pageOf(n, { from: 100, count: 40 }, []));
    expect(headingsOf(bodyOnly)).toEqual([]);
  });
});

describe('rule 2: numbering patterns drive heading level and promotion', () => {
  it('reads section-number depth', () => {
    expect(headingNumberDepth('1 Introduction')).toBe(1);
    expect(headingNumberDepth('2.1 Data')).toBe(2);
    expect(headingNumberDepth('2.1.3. Scope')).toBe(3);
    expect(headingNumberDepth('Introduction')).toBeUndefined();
    expect(headingNumberDepth('3.14159')).toBeUndefined();
  });

  it('spreads headings of ONE font tier over levels by numbering depth', () => {
    const heads: Array<[string, number]> = [
      ['1 Introduction', 90],
      ['1.1 Background', 130],
      ['1.1.1 Scope', 170],
      ['2 Method', 210],
    ];
    const pages = [
      pageOf(1, { from: 260, count: 20 }, heads.map(([t, y], i) => span(`h${i}`, t, y, { fontSizePt: 14, bold: true }))),
    ];
    const blocks = headingBlocks(pages);
    const levelOf = (text: string): number | undefined => blocks.find((b) => b.text === text)?.level;
    expect(levelOf('1 Introduction')).toBe(1);
    expect(levelOf('1.1 Background')).toBe(2);
    expect(levelOf('1.1.1 Scope')).toBe(3);
    expect(levelOf('2 Method')).toBe(1);
  });

  it('promotes a bold numbered line only slightly above body size to a heading, not a list item', () => {
    const pages = [1, 2].map((n) =>
      pageOf(n, { from: 200, count: 12 }, [
        span(`h${n}`, '2. Abstract', 100, { fontSizePt: 12, bold: true }),
        // Body-size numbered line: still an ordered list item.
        span(`i${n}`, '3. a plain numbered item', 150),
      ]),
    );
    const heads = headingsOf(pages);
    expect(heads).toContain('2. Abstract');
    expect(heads.some((h) => /plain numbered item/.test(h))).toBe(false);
  });

  it('promotes standalone same-size chapter / appendix words and section keywords', () => {
    const lines = [fakeLine('Chapter 3', 300), fakeLine('Appendix A', 300), fakeLine('Abstract', 300), fakeLine('References', 300)];
    const prev = fakeLine('Last words of the previous paragraph.', 250);
    for (const l of lines) {
      expect(numberedHeadingInfo(l, prev, undefined, 1.2)?.depth).toBe(1);
    }
    expect(numberedHeadingInfo(fakeLine('Chapter 3 shows that results vary widely.', 300), prev, undefined, 1.2)).toBeUndefined();
    expect(
      numberedHeadingInfo(fakeLine('Chapter 3: Some experiments were performed on the samples again', 300), prev, undefined, 1.2),
    ).toBeUndefined();
  });

  it('requires vertical air above a same-size numbered / keyword line', () => {
    const tight = fakeLine('Abstract', 266); // 16 pt below the previous line = normal leading
    const prev = fakeLine('Last words of the previous paragraph.', 250);
    expect(numberedHeadingInfo(tight, prev, undefined, 1.45)).toBeUndefined();
  });
});

describe('rule 3: false-heading rejection', () => {
  it('recognises page numbers, folios and Roman numerals', () => {
    for (const t of ['3', 'Page 3', 'Page 3 of 10', '- 12 -', '7 / 20']) expect(isPageNumberText(t)).toBe(true);
    for (const t of ['iv', 'XII']) {
      expect(isPageNumberText(t, true)).toBe(true);
      // Away from the margin a Roman numeral is just text (`XXX` placeholder title).
      expect(isPageNumberText(t, false)).toBe(false);
    }
    for (const t of ['Introduction', 'Mix', 'Method 3', 'C', 'Table 4']) expect(isPageNumberText(t, true)).toBe(false);
  });

  it('never promotes a large bold page number or Roman numeral', () => {
    const pages = [1, 2, 3].map((n) =>
      pageOf(n, { from: 200, count: 12 }, [
        span(`p${n}`, `Page ${n} of 3`, 100, { fontSizePt: 16, bold: true }),
        span(`r${n}`, ['iii', 'iv', 'v'][n - 1] as string, 765, { fontSizePt: 16, bold: true }),
        span(`h${n}`, `Real heading ${n}`, 160, { fontSizePt: 16, bold: true }),
      ]),
    );
    const heads = headingsOf(pages);
    expect(heads.some((h) => /^Page \d/.test(h) || /^[ivx]+$/.test(h))).toBe(false);
    expect(heads).toContain('Real heading 2');
  });

  it('rejects a bold running header repeated at the same height on many pages', () => {
    const pages = [1, 2, 3, 4, 5].map((n) =>
      pageOf(n, { from: 200, count: 12 }, [
        span(`rh${n}`, 'Annual Report on Coastal Erosion', 300, { fontSizePt: 16, bold: true }),
        span(`h${n}`, ['Tidal findings', 'Wind findings', 'Sediment findings', 'Storm findings', 'Policy findings'][n - 1] as string, 140, { fontSizePt: 16, bold: true }),
      ]),
    );
    const heads = headingsOf(pages);
    expect(heads.some((h) => /Annual Report/.test(h))).toBe(false);
    expect(heads).toContain('Sediment findings');
  });

  it('rejects a chapter-titled running header in the top margin that spans only two pages', () => {
    const pages = [1, 2, 3, 4].map((n) =>
      pageOf(n, { from: 200, count: 12 }, [
        span(`rh${n}`, n <= 2 ? 'Chapter One Overview' : 'Chapter Two Methods', 40, { fontSizePt: 10, bold: true }),
        span(`h${n}`, ['First topic', 'Second topic', 'Third topic', 'Fourth topic'][n - 1] as string, 140, { fontSizePt: 16, bold: true }),
      ]),
    );
    const heads = headingsOf(pages);
    expect(heads.some((h) => /^Chapter (One|Two)/.test(h))).toBe(false);
    expect(heads).toContain('Third topic');
  });

  it('keeps numbered headings that differ only by their section number', () => {
    const pages = [1, 2, 3, 4].map((n) =>
      pageOf(n, { from: 200, count: 12 }, [span(`h${n}`, `${n}.1 Method notes`, 100, { fontSizePt: 16, bold: true })]),
    );
    expect(headingsOf(pages)).toEqual(['1.1 Method notes', '2.1 Method notes', '3.1 Method notes', '4.1 Method notes']);
  });

  it('rejects table-of-contents rows (a run of rows ending in a page number) even at heading size', () => {
    const rows = ['Introduction 1', 'Related Work 4', 'Method 9', 'Results 15'];
    const toc = pageOf(
      1,
      { from: 330, count: 12 },
      rows.map((t, i) => span(`t${i}`, t, 100 + i * 30, { fontSizePt: 16, bold: true })),
    );
    const body = [2, 3].map((n) => pageOf(n, { from: 200, count: 12 }, [span(`h${n}`, `Chapter heading ${n}`, 100, { fontSizePt: 16, bold: true })]));
    const heads = headingsOf([toc, ...body]);
    expect(heads.some((h) => /\d$/.test(h) && /^(Introduction|Related Work|Method|Results) /.test(h))).toBe(false);
    expect(heads).toContain('Chapter heading 2');
  });

  it('finds contents rows only in runs of three or more', () => {
    const run = [fakeLine('Methods 4', 100), fakeLine('Results 9', 130), fakeLine('Discussion 12', 160)];
    expect([...findContentsRows(run)]).toEqual([0, 1, 2]);
    expect(findContentsRows([fakeLine('Methods 4', 100), fakeLine('Results 9', 130)]).size).toBe(0);
    expect(findContentsRows([fakeLine('Appendix 1', 100), fakeLine('plain text', 130), fakeLine('Table 5', 160)]).size).toBe(0);
  });
});

describe('rule 4: PDF outline (bookmarks) as a heading signal', () => {
  const outline: PdfA11yOutlineEntry[] = [
    { title: 'Site Selection', level: 1, pageNumber: 1 },
    { title: 'Prior Work', level: 2, pageNumber: 1 },
    { title: 'A very long section title that wraps over two lines', level: 1, pageNumber: 2 },
  ];
  const pages = (): PdfA11yPageInput[] => [
    pageOf(1, { from: 330, count: 12 }, [
      // Body-size, body-weight lines that only the bookmarks can identify.
      span('a', 'Site Selection', 100),
      span('b', 'Prior Work', 200),
    ]),
    pageOf(2, { from: 330, count: 12 }, [
      span('c', 'A very long section title that', 100),
      span('d', 'wraps over two lines', 116),
    ]),
  ];

  it('makes bookmarked lines headings at the bookmark depth, whatever their styling', () => {
    const blocks = headingBlocks(pages(), outline);
    expect(blocks.map((b) => [b.text, b.level])).toEqual([
      ['Site Selection', 1],
      ['Prior Work', 2],
      ['A very long section title that wraps over two lines', 1],
    ]);
    expect(blocks.every((b) => b.provenance.rule === 'pdf-outline' && b.provenance.source === 'hybrid')).toBe(true);
  });

  it('finds nothing without the outline', () => {
    expect(headingsOf(pages())).toEqual([]);
  });

  it('matches a bookmark title only to a whole line / wrapped run, never to a TOC row or sentence', () => {
    const ps: PdfA11yPageInput[] = [
      pageOf(1, { from: 330, count: 10 }, [
        span('toc', 'Site Selection ........................ 3', 100),
        span('sent', 'Site Selection is described below.', 140),
      ]),
    ];
    expect(headingsOf(ps, [{ title: 'Site Selection', level: 1, pageNumber: 1 }])).toEqual([]);
  });

  it('ignores a bookmark whose text is not on its page', () => {
    expect(headingsOf(pages(), [{ title: 'Nowhere', level: 1, pageNumber: 1 }])).toEqual([]);
  });

  it('lets bookmark levels set the level of an unbookmarked heading in the same font tier', () => {
    const ps = [1, 2].map((n) =>
      pageOf(n, { from: 330, count: 12 }, [
        span(`h${n}a`, `Alpha ${n}`, 100, { fontSizePt: 16, bold: true }),
        span(`h${n}b`, `Beta ${n}`, 200, { fontSizePt: 16, bold: true }),
      ]),
    );
    const blocks = headingBlocks(ps, [
      { title: 'Alpha 1', level: 2, pageNumber: 1 },
      { title: 'Alpha 2', level: 2, pageNumber: 2 },
      { title: 'Beta 1', level: 2, pageNumber: 1 },
    ]);
    // Beta 2 is not bookmarked but shares the tier whose bookmarked members are level 2.
    expect(blocks.find((b) => b.text === 'Beta 2')?.level).toBe(2);
  });

  it('normalises titles to letters and digits', () => {
    expect(normalizeOutlineText('2.1  Wireless Networks')).toBe('21wirelessnetworks');
    const lines = [fakeLine('2.1 Wireless Networks', 100), fakeLine('2.1 Wireless Networks 14', 140)];
    const m = matchOutlineToLines([{ title: 'Wireless Networks', level: 2, pageNumber: 1 }], [1], [lines]);
    expect([...m.keys()]).toEqual(['0:0']);
  });
});
