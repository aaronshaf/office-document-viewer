import { describe, expect, it } from 'vitest';

import { buildDocumentSemanticBlocks } from '../src/headingsAndLists.js';
import { inferPdfAccessibility } from '../src/index.js';
import { computeDocumentBodySize, extractOrderedLines } from '../src/layout.js';
import type { PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';

const BODY = 11;
const LINE =
  'The committee reviewed the proposal carefully and recommended several changes to the original plan.';

function span(
  id: string,
  text: string,
  y: number,
  extra: Partial<PdfA11ySpanInput> = {},
): PdfA11ySpanInput {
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

/** A page of body-sized prose lines (1.45 leading) with `extra` spans at fixed baselines. */
function pageOf(
  n: number,
  body: { readonly from: number; readonly count: number },
  extra: readonly PdfA11ySpanInput[],
  more: Partial<PdfA11yPageInput> = {},
): PdfA11yPageInput {
  const spans: PdfA11ySpanInput[] = [];
  for (let i = 0; i < body.count; i++) {
    spans.push(span(`b${n}-${i}`, LINE, body.from + i * 16));
  }
  return { pageNumber: n, widthPt: 612, heightPt: 792, spans: [...spans, ...extra], ...more };
}

function headingsOf(pages: readonly PdfA11yPageInput[]): string[] {
  const out = inferPdfAccessibility({ pages });
  return out.pages.flatMap((p) => p.blocks.filter((b) => b.kind === 'heading').map((b) => b.text));
}

describe('heading detection: prose / math / metadata rejection', () => {
  it('keeps a short large-print heading but rejects large-print multi-sentence prose', () => {
    const pages = [1, 2, 3].map((n) =>
      pageOf(
        n,
        { from: 200, count: 12 },
        [
          span(`h${n}`, 'Results and Discussion', 100, { fontSizePt: 20, bold: true }),
          // Full prose set in a large face and wrapped over two lines (a callout): not a heading.
          span(`p${n}`, 'When you click Online Video, you can paste in the embed', 140, { fontSizePt: 20 }),
          span(`q${n}`, 'code for the video you want to add.', 164, { fontSizePt: 20 }),
        ],
      ),
    );
    const heads = headingsOf(pages);
    expect(heads).toContain('Results and Discussion');
    expect(heads.some((h) => /embed code/.test(h))).toBe(false);
  });

  it('rejects two-sentence runs and wrapped bold sentences', () => {
    const pages = [1, 2].map((n) =>
      pageOf(
        n,
        { from: 220, count: 12 },
        [
          span(`a${n}`, 'Overview', 100, { bold: true }),
          // Two sentences glued in one bold line, no terminal punctuation.
          span(`b${n}`, 'Video provides a powerful way to help. Then you can add more text', 130, { bold: true }),
          // A bold sentence wrapped over two lines whose last line ends with a period.
          span(`c${n}`, 'This bold sentence has plenty of words and keeps going on and on', 160, { bold: true }),
          span(`d${n}`, 'until it finally ends here.', 175, { bold: true }),
        ],
      ),
    );
    const heads = headingsOf(pages);
    expect(heads).toContain('Overview');
    expect(heads.some((h) => /powerful way/.test(h))).toBe(false);
    expect(heads.some((h) => /plenty of words/.test(h))).toBe(false);
  });

  it('rejects equations and Greek / variable labels even at heading size', () => {
    const pages = [
      pageOf(1, { from: 200, count: 12 }, [
        span('h', 'Introduction', 100, { fontSizePt: 18, bold: true }),
        span('m1', '(x+a) = ∑()x a', 140, { fontSizePt: 18 }),
        span('m2', '2π', 170, { fontSizePt: 18 }),
        span('m3', 'Itot –(Ia+Ib)', 185, { fontSizePt: 18 }),
      ]),
    ];
    const heads = headingsOf(pages);
    expect(heads).toEqual(['Introduction']);
  });

  it('rejects text sitting inside a picture (figure / circuit labels)', () => {
    const pages = [
      pageOf(
        1,
        { from: 340, count: 10 },
        [
          span('h', 'Methods', 100, { fontSizePt: 18, bold: true }),
          span('l1', 'Fluorescent Tube', 200, { fontSizePt: 16, xPt: 150, widthPt: 90 }),
        ],
        { images: [{ id: 'i1', bbox: { x0: 100, y0: 150, x1: 400, y1: 300 } }] },
      ),
    ];
    const heads = headingsOf(pages);
    expect(heads).toContain('Methods');
    expect(heads).not.toContain('Fluorescent Tube');
  });

  it('rejects metadata key-value rows and verbatim-repeated template labels', () => {
    const pages: PdfA11yPageInput[] = [];
    for (let n = 1; n <= 6; n++) {
      pages.push(
        pageOf(n, { from: 240, count: 10 }, [
          span(`f${n}`, `From: Prime Minister's Office ${n}`, 100, { bold: true }),
          span(`o${n}`, 'Opening', 130, { bold: true }),
          ...(n === 1 ? [span('real', 'Corpus Description', 70, { fontSizePt: 18, bold: true })] : []),
        ]),
      );
    }
    const heads = headingsOf(pages);
    expect(heads).toContain('Corpus Description');
    expect(heads.some((h) => /^From:/.test(h))).toBe(false);
    expect(heads).not.toContain('Opening');
  });
});

describe('heading detection: recall of same-size styled standalone headings', () => {
  it('recalls short bold labels slightly smaller than body text (10 pt bold over 11 pt)', () => {
    const pages = [1, 2].map((n) =>
      pageOf(n, { from: 240, count: 12 }, [
        span(`h${n}a`, n === 1 ? 'Austria' : 'Bermuda', 100, { fontSizePt: 10, bold: true }),
        span(`h${n}b`, n === 1 ? 'Czech Republic' : 'England & Wales', 150, { fontSizePt: 10, bold: true }),
      ]),
    );
    expect(headingsOf(pages)).toEqual(['Austria', 'Czech Republic', 'Bermuda', 'England & Wales']);
  });

  it('recalls standalone ALL-CAPS body-size lines but not caps inside running text', () => {
    const pages = [
      pageOf(1, { from: 240, count: 12 }, [
        span('c1', 'HEADING 2', 100),
        span('c2', LINE, 118),
        span('c3', 'NOTE', 800 - 20, { xPt: 400 }),
      ]),
    ];
    const heads = headingsOf(pages);
    expect(heads).toContain('HEADING 2');
  });
});

describe('code-block classification', () => {
  it('never classifies CJK natural-language prose in a fixed-pitch CJK face as code', () => {
    const cjk = (id: string, text: string, y: number) =>
      span(id, text, y, { isMono: true, fontFamily: 'MS-Mincho', widthPt: text.length * 12, fontSizePt: 12 });
    const pages = [
      pageOf(1, { from: 400, count: 4 }, [
        cjk('j1', '修士論文執筆要領', 100),
        cjk('j2', '東京大学 大学院教育学研究科', 118),
        cjk('j3', '総合教育科学専攻', 136),
        cjk('j4', '生涯学習基盤経営コース', 154),
      ]),
    ];
    const out = inferPdfAccessibility({ pages });
    const kinds = out.pages.flatMap((p) => p.blocks.map((b) => b.kind));
    expect(kinds).not.toContain('code-block');
  });

  it('still classifies real monospace source code as a code block', () => {
    const mono = (id: string, text: string, y: number) =>
      span(id, text, y, { isMono: true, fontFamily: 'Courier', widthPt: text.length * 6, fontSizePt: 10 });
    const pages = [
      pageOf(1, { from: 400, count: 4 }, [
        mono('c1', 'function add(a, b) {', 100),
        mono('c2', '  return a + b;', 112),
        mono('c3', '}', 124),
      ]),
    ];
    const out = inferPdfAccessibility({ pages });
    const kinds = out.pages.flatMap((p) => p.blocks.map((b) => b.kind));
    expect(kinds).toContain('code-block');
  });
});

describe('paragraph boundaries under zero paragraph spacing', () => {
  function geo(id: string, text: string, x: number, y: number, width: number): PdfA11ySpanInput {
    return { id, text, xPt: x, yPt: y, widthPt: width, fontSizePt: 12 };
  }

  function paragraphs(spans: readonly PdfA11ySpanInput[]): string[] {
    const p: PdfA11yPageInput = { pageNumber: 1, widthPt: 612, heightPt: 792, spans: [...spans] };
    const ordered = extractOrderedLines(p);
    const sem = buildDocumentSemanticBlocks([p], [ordered.lines], computeDocumentBodySize([p]));
    return (sem.blocksByPage[0] ?? []).flatMap((b) => (b.kind === 'paragraph' ? [b.text] : []));
  }

  it('splits Latin first-line indents and keeps the flush continuation line', () => {
    const paras = paragraphs([
      geo('a', 'The first paragraph opens with an indented line across the column.', 96, 100, 400),
      geo('b', 'It continues flush with the left margin until that paragraph ends.', 72, 116, 420),
      geo('c', 'Short final sentence.', 72, 132, 140),
      geo('d', 'A second paragraph starts with its own first-line indent here.', 96, 148, 400),
      geo('e', 'And it too continues on the following flush line of the column.', 72, 164, 420),
    ]);
    expect(paras).toHaveLength(2);
    expect(paras[0]).toMatch(/first paragraph/);
    expect(paras[0]).toMatch(/flush with the left margin/);
    expect(paras[0]).toMatch(/Short final/);
    expect(paras[0]).not.toMatch(/second paragraph/);
    expect(paras[1]).toMatch(/second paragraph/);
    expect(paras[1]).toMatch(/following flush/);
  });

  it('splits CJK paragraphs on a leading ideographic space even when x0 is flush', () => {
    const paras = paragraphs([
      geo('a', '\u3000これは最初の段落であり、本文がこの行で折り返します。', 72, 100, 420),
      geo('b', '続きの行は字下げなしで左端から最後まで続いています。', 72, 116, 420),
      geo('c', '\u3000次の段落は全角スペースで再び字下げされます。', 72, 132, 420),
      geo('d', 'その続きも左端から始まり同じ段落となります。', 72, 148, 420),
    ]);
    expect(paras).toHaveLength(2);
    expect(paras[0]).toMatch(/最初の段落/);
    expect(paras[0]).toMatch(/字下げなし/);
    expect(paras[0]).not.toMatch(/次の段落/);
    expect(paras[1]).toMatch(/全角スペース/);
    expect(paras[1]).toMatch(/その続き/);
  });

  it('splits when the next word would have fit, and keeps a wrap whose first word does not', () => {
    const hard = paragraphs([
      geo('a', 'This sentence fills the whole measure of the text column completely.', 72, 100, 420),
      geo('b', 'It stops early.', 72, 116, 110),
      geo('c', 'Next starts with a small word and continues across the column.', 72, 132, 420),
    ]);
    expect(hard).toHaveLength(2);
    expect(hard[0]).toMatch(/stops early/);
    expect(hard[0]).not.toMatch(/Next starts/);
    expect(hard[1]).toMatch(/Next starts/);

    const wrapped = paragraphs([
      geo('a', 'This sentence fills the whole measure of the text column completely.', 72, 100, 420),
      geo('b', 'The line breaks before an enormous token', 72, 116, 280),
      geo('c', 'Supercalifragilisticexpialidocious continues this same paragraph afterwards.', 72, 132, 420),
    ]);
    expect(wrapped).toHaveLength(1);
    expect(wrapped[0]).toMatch(/enormous token Supercalifragilisticexpialidocious/);
  });

  it('keeps a hanging-indent wrap and starts a new paragraph at the next outdent', () => {
    const paras = paragraphs([
      geo('a', 'Padgett, C. G. Gunther, and T. Hattori, Overview of wireless personal', 72, 100, 430),
      geo('b', 'communications, IEEE Communications Magazine, vol. 33, pages 1-10.', 108, 116, 390),
      geo('c', 'Smith, J. A following reference starts back at the left margin here.', 72, 132, 430),
      geo('d', 'Journal of Examples, vol. 2, pages 4-8, with an extra closing note.', 108, 148, 370),
    ]);
    expect(paras).toHaveLength(2);
    expect(paras[0]).toMatch(/Padgett/);
    expect(paras[0]).toMatch(/Communications Magazine/);
    expect(paras[0]).not.toMatch(/following reference/);
    expect(paras[1]).toMatch(/Smith/);
    expect(paras[1]).toMatch(/Journal of Examples/);
  });
});
