import { describe, expect, it } from 'vitest';

import { inferPdfAccessibility } from '../src/index.js';
import { extractOrderedLines } from '../src/layout.js';
import { inferMathExpression } from '../src/math.js';
import { appendScriptProjection, expandFusedRtlDate, restoreEmbeddedLtrRuns } from '../src/scripts.js';
import { detectTablesOnPage } from '../src/tables.js';
import type { PdfA11yPageInput, PdfA11yRuleOrRect, PdfA11ySpanInput } from '../src/types.js';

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
    widthPt: extra.widthPt ?? Math.max(8, [...text].length * 7),
    ...extra,
  };
}

function page(spans: PdfA11ySpanInput[], extra: Partial<PdfA11yPageInput> = {}): PdfA11yPageInput {
  return { pageNumber: 1, widthPt: 612, heightPt: 792, spans, ...extra };
}

function hrule(x0: number, x1: number, y: number): PdfA11yRuleOrRect {
  return { kind: 'h-line', bbox: { x0, y0: y, x1, y1: y + 0.6 } };
}

describe('wave 11 RTL digit recovery', () => {
  it('expands an unambiguous fused RTL date and leaves phones and years alone', () => {
    expect(expandFusedRtlDate('942014')).toBe('9/4/2014');
    expect(expandFusedRtlDate('31122014')).toBe('31/12/2014');
    expect(expandFusedRtlDate('1112014')).toBe('1112014');
    expect(expandFusedRtlDate('2231525')).toBe('2231525');
    expect(expandFusedRtlDate('2014')).toBe('2014');
    expect(appendScriptProjection('published 已 in 发表 peer reviewed journals')).toBe(
      'published 已 in 发表 peer reviewed journals published in peer reviewed journals',
    );
    expect(appendScriptProjection('日本語のテキスト')).toBe('日本語のテキスト');
    expect(restoreEmbeddedLtrRuns(['7425733', '-', '09'].map((text) => ({ text }))).map((t) => t.text)).toEqual([
      '09',
      '-',
      '7425733',
    ]);
    expect(expandFusedRtlDate('09:30')).toBe('09:30');
  });

  it('keeps Type3 unicode digits that do not sit on visible ink', () => {
    const p = page([
      span('visHeb', 'םולש', 200, 160, { widthPt: 36 }),
      span('label', ' תיב', 400, 200, { widthPt: 28 }),
      span('vis', '09-', 280, 200, { widthPt: 22 }),
      span('hid', '7425733', 310, 200, { widthPt: 70, opacity: 0, fontFamily: 'Noto Color Emoji' }),
      span('dup', '09-', 280, 200, { widthPt: 22, opacity: 0 }),
      span('yen', 'ןיי', 72, 240, { widthPt: 24 }),
      span('n102', '102', 100, 240, { widthPt: 22 }),
      span('dot', '.', 124, 240, { widthPt: 4 }),
      span('n3', '3', 130, 240, { widthPt: 8, opacity: 0, fontFamily: 'Noto Color Emoji' }),
      span('eq', '=', 142, 240, { widthPt: 8 }),
      span('one', '1', 154, 240, { widthPt: 8, opacity: 0, fontFamily: 'Noto Color Emoji' }),
      span('dol', '$', 166, 240, { widthPt: 8 }),
      span('date', '942014', 80, 280, { widthPt: 48, opacity: 0, fontFamily: 'Noto Color Emoji' }),
      span('he', 'ןפיל', 140, 280, { widthPt: 36 }),
    ]);
    const text = extractOrderedLines(p).lines.map((l) => l.text).join('\n');
    expect(text).toContain('7425733');
    expect(text).not.toMatch(/09-09-/);
    expect(text).toContain('102.3');
    expect(text).toMatch(/\$1=/);
    expect(text).toContain('9/4/2014');
  });

  it('does not treat a bordered prose frame as a table', () => {
    const graphics: PdfA11yRuleOrRect[] = [
      { kind: 'rect', bbox: { x0: 40, y0: 100, x1: 42, y1: 280 }, filled: true },
      { kind: 'rect', bbox: { x0: 400, y0: 100, x1: 402, y1: 280 }, filled: true },
      { kind: 'rect', bbox: { x0: 220, y0: 100, x1: 222, y1: 280 }, filled: true },
      { kind: 'rect', bbox: { x0: 40, y0: 100, x1: 402, y1: 102 }, filled: true },
      { kind: 'rect', bbox: { x0: 40, y0: 160, x1: 402, y1: 162 }, filled: true },
      { kind: 'rect', bbox: { x0: 40, y0: 220, x1: 402, y1: 222 }, filled: true },
      { kind: 'rect', bbox: { x0: 40, y0: 278, x1: 402, y1: 280 }, filled: true },
    ];
    const sentence = 'בחרתם לצאת ולתור את ארץ השמש העולה הלא היא יפן וההתרגשות הולכת וגוברת';
    const spans = [0, 1, 2].flatMap((row) => [
      span(`a${row}`, 'שלום רב,', 230, 130 + row * 60, { widthPt: 50 }),
      span(`b${row}`, sentence, 50, 130 + row * 60, { widthPt: 160 }),
    ]);
    const { tables } = detectTablesOnPage(page(spans, { graphics }), 12);
    expect(tables.filter((t) => t.provenance.rule === 'vector-grid-table')).toHaveLength(0);
  });
});

describe('wave 11 math clusters', () => {
  it('speaks a Pythagorean identity with superscripts', () => {
    const spans = [
      span('x', 'x', 72, 200, { italic: true, widthPt: 8 }),
      span('x2', '2', 82, 194, { fontSizePt: 7, widthPt: 5 }),
      span('p', '+', 96, 200, { widthPt: 8 }),
      span('y', 'y', 112, 200, { italic: true, widthPt: 8 }),
      span('y2', '2', 122, 194, { fontSizePt: 7, widthPt: 5 }),
      span('e', '=', 138, 200, { widthPt: 8 }),
      span('z', 'z', 154, 200, { italic: true, widthPt: 8 }),
      span('z2', '2', 164, 194, { fontSizePt: 7, widthPt: 5 }),
    ];
    const [expr] = inferMathExpression(spans, []);
    expect(expr).toBeDefined();
    expect(expr?.ariaLabel).toBe('x squared plus y squared equals z squared');
    expect(expr?.mathml).toContain('xmlns="http://www.w3.org/1998/Math/MathML"');
    expect(expr?.mathml).toContain('<msup><mi>x</mi><mn>2</mn></msup>');
    expect(expr?.mathml).toContain('<mo>+</mo>');
    expect(expr?.mathml).toContain('<mo>=</mo>');
    expect(expr?.spanIds).toContain('x');
  });

  it('reads a fraction bar as numerator over denominator', () => {
    const spans = [
      span('a', 'a', 100, 180, { italic: true, widthPt: 8 }),
      span('b', 'b', 100, 206, { italic: true, widthPt: 8 }),
    ];
    const [expr] = inferMathExpression(spans, [hrule(90, 120, 194)]);
    expect(expr?.display).toBe('block');
    expect(expr?.ariaLabel).toBe('fraction a over b');
    expect(expr?.mathml).toContain('<mfrac><mrow><mi>a</mi></mrow><mrow><mi>b</mi></mrow></mfrac>');
  });

  it('reads a sum and a relation with Greek letters', () => {
    const sum = inferMathExpression(
      [
        span('s', '∑', 72, 200, { widthPt: 12, fontSizePt: 16 }),
        span('i', 'i', 90, 206, { italic: true, fontSizePt: 8, widthPt: 5 }),
        span('n', 'n', 90, 190, { italic: true, fontSizePt: 8, widthPt: 6 }),
      ],
      [],
    );
    expect(sum[0]?.ariaLabel).toMatch(/sum/);
    const rel = inferMathExpression(
      [
        span('a', 'α', 72, 240, { italic: true, widthPt: 8 }),
        span('in', '∈', 88, 240, { widthPt: 8 }),
        span('b', 'β', 104, 240, { italic: true, widthPt: 8 }),
      ],
      [],
    );
    expect(rel[0]?.ariaLabel).toBe('alpha element of beta');
    expect(rel[0]?.mathml).toContain('<mi>α</mi>');
  });

  it('keeps an inline equation inside a longer page without touching prose', () => {
    const prose = 'The committee approved the layout after reading every section of the report.';
    const spans = [
      span('p', prose, 72, 120, { widthPt: 460 }),
      span('x', 'x', 72, 180, { italic: true, widthPt: 8 }),
      span('eq', '=', 86, 180, { widthPt: 8 }),
      span('y', 'y', 100, 180, { italic: true, widthPt: 8 }),
      span('plus', '+', 114, 180, { widthPt: 8 }),
      span('one', '1', 128, 180, { widthPt: 8 }),
    ];
    const math = inferMathExpression(spans, []);
    expect(math).toHaveLength(1);
    expect(math[0]?.ariaLabel).toBe('x equals y plus 1');
    const doc = inferPdfAccessibility({ pages: [page(spans)] });
    const body = doc.pages[0]?.blocks.find((b) => b.kind === 'paragraph');
    expect(body?.kind === 'paragraph' && body.text.includes('committee approved')).toBe(true);
    expect(doc.pages[0]?.math?.[0]?.ariaLabel).toBe('x equals y plus 1');
  });

  it('does not invent math from prose, citations, dates, or plain totals', () => {
    const cases: PdfA11ySpanInput[][] = [
      [span('a', 'The quick brown fox jumps over the lazy dog near the river.', 72, 100, { widthPt: 400 })],
      [span('b', 'See Eq. (1) and Section 2.1 for the citation [12].', 72, 100, { widthPt: 360 })],
      [span('c', 'Approved on 12 March 2024 by the full committee.', 72, 100, { widthPt: 320 })],
      [span('d', 'Total cost is 12 + 7 for the two items listed.', 72, 100, { widthPt: 300 })],
      [
        span('e1', 'Figure', 72, 100, { widthPt: 40 }),
        span('e2', '1.', 116, 100, { widthPt: 14 }),
        span('e3', 'Token recall by system.', 134, 100, { widthPt: 140 }),
      ],
      [span('f', 'status: approved', 72, 100, { widthPt: 90 })],
    ];
    for (const spans of cases) {
      expect(inferMathExpression(spans, [])).toEqual([]);
    }
  });

  it('does not turn an underlined sentence into a fraction', () => {
    const spans = [
      span('h', 'Guidelines for manuscript preparation', 72, 80, { widthPt: 260, bold: true }),
    ];
    expect(inferMathExpression(spans, [hrule(72, 340, 92)])).toEqual([]);
  });

  it('escapes markup that appears inside an identifier', () => {
    const [expr] = inferMathExpression(
      [
        span('x', 'x', 72, 100, { italic: true, widthPt: 8 }),
        span('e', '=', 86, 100, { widthPt: 8 }),
        span('a', 'a<b', 100, 100, { italic: true, widthPt: 16 }),
      ],
      [],
    );
    expect(expr?.mathml).toContain('<mi>a&lt;b</mi>');
    expect(expr?.mathml).not.toContain('<mi>a<b</mi>');
  });
});
