import { describe, expect, it } from 'vitest';
import { buildDocumentSemanticBlocks } from '../src/headingsAndLists.js';
import { computeDocumentBodySize, extractOrderedLines, spanDisplayText } from '../src/layout.js';
import { partitionArtifactsAndFootnotes } from '../src/footnotesAndArtifacts.js';
import {
  dehyphenateProseJoin,
  detectDirection,
  isCjkChar,
  joinTextSmart,
  detectVisualRtlOrder,
  joinWrappedLines,
  normalizeRtlSpanForPage,
  normalizeVisualRtlSpan,
  sanitizeA11yText,
} from '../src/scripts.js';
import type { PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function span(
  id: string,
  text: string,
  xPt: number,
  yPt: number,
  extra: Partial<PdfA11ySpanInput> = {},
): PdfA11ySpanInput {
  const size = extra.fontSizePt ?? 10;
  const perChar = [...text].reduce((w, ch) => w + (isCjkChar(ch) ? size : size * 0.5), 0);
  return { id, text, xPt, yPt, fontSizePt: size, widthPt: perChar, ...extra };
}

function page(
  pageNumber: number,
  spans: PdfA11ySpanInput[],
  extra: Partial<PdfA11yPageInput> = {},
): PdfA11yPageInput {
  return { pageNumber, widthPt: 612, heightPt: 792, spans, ...extra };
}

function run(pages: readonly PdfA11yPageInput[]) {
  const body = computeDocumentBodySize(pages);
  const ordered = pages.map((p) => extractOrderedLines(p));
  const parts = partitionArtifactsAndFootnotes(
    pages,
    ordered.map((o) => o.lines),
    body,
  );
  const sem = buildDocumentSemanticBlocks(
    pages,
    parts.map((p) => p.contentLines),
    body,
    { noteRefs: parts.map((p) => p.noteRefs) },
  );
  return { body, ordered, parts, sem };
}

/** Rows of text tokens `${prefix}${row}` in one column. */
function column(
  prefix: string,
  x: number,
  y0: number,
  rows: number,
  width: number,
  lead = 12,
): PdfA11ySpanInput[] {
  const out: PdfA11ySpanInput[] = [];
  for (let r = 0; r < rows; r++) {
    const text = `${prefix}${r + 1} lorem ipsum dolor`;
    out.push({
      id: `${prefix}${r + 1}`,
      text,
      xPt: x,
      yPt: y0 + r * lead,
      widthPt: width,
      fontSizePt: 10,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// scripts.ts
// ---------------------------------------------------------------------------

describe('scripts', () => {
  it('maps symbol-font PUA bullets to • and strips every other PUA code point', () => {
    expect(sanitizeA11yText(' First')).toBe('• First');
    for (const cp of ['', '', '', '']) {
      expect(sanitizeA11yText(`${cp}x`)).toBe('•x');
    }
    expect(sanitizeA11yText('abc�d')).toBe('abcd');
  });

  it('detects RTL by Hebrew/Arabic dominance', () => {
    expect(detectDirection('שלום עולם')).toBe('rtl');
    expect(detectDirection('مرحبا بالعالم')).toBe('rtl');
    expect(detectDirection('Hello world')).toBe('ltr');
    expect(detectDirection('Hello שלום')).toBe('ltr');
    expect(detectDirection('12345')).toBe('ltr');
  });

  it('never inserts a space between adjacent CJK characters', () => {
    expect(isCjkChar('日')).toBe(true);
    expect(isCjkChar('a')).toBe(false);
    expect(joinTextSmart('日本語', 'のテキスト', 5, 10)).toBe('日本語のテキスト');
    expect(joinWrappedLines('日本語の', 'テキスト')).toBe('日本語のテキスト');
    expect(joinTextSmart('hello', 'world', 3, 10)).toBe('hello world');
    expect(joinTextSmart('hello', 'world', 0.4, 10)).toBe('helloworld');
    // Uniform tracking is not a word space.
    expect(joinTextSmart('T', 'I', 2, 10, 0.2)).toBe('TI');
  });

  it('dehyphenates prose but keeps compound prefixes', () => {
    expect(dehyphenateProseJoin('inter-', 'national')).toBe('international');
    expect(dehyphenateProseJoin('a self-', 'driving car')).toBe('a self-driving car');
    expect(dehyphenateProseJoin('the state-of-the-', 'art')).toBe('the state-of-the-art');
    expect(dehyphenateProseJoin('end.', 'Next')).toBeUndefined();
    expect(dehyphenateProseJoin('range 1-', '5')).toBeUndefined();
    expect(dehyphenateProseJoin('ab­', 'cd')).toBe('abcd');
  });
});

// ---------------------------------------------------------------------------
// layout.ts
// ---------------------------------------------------------------------------

describe('visual-order RTL recovery (ISO 32000-1 §14.8.2.3.2)', () => {
  it('reverses visual-order Hebrew into logical order, keeping LTR runs and mirroring brackets', () => {
    expect(normalizeVisualRtlSpan(' לירפא ןפיל לויט')).toBe('טיול ליפן אפריל ');
    expect(normalizeVisualRtlSpan('בר םולש')).toBe('שלום רב');
    expect(normalizeVisualRtlSpan('2014 לירפא')).toBe('אפריל 2014');
    expect(normalizeVisualRtlSpan('10:30 םולש 3.14')).toBe('3.14 שלום 10:30');
    expect(normalizeVisualRtlSpan('Word םולש')).toBe('שלום Word');
    // Logical "(אב)" paints left-to-right as the glyphs "(בא)" (brackets mirrored by the shaper).
    expect(normalizeVisualRtlSpan('(בא)')).toBe('(אב)');
  });

  it('leaves text without RTL characters untouched', () => {
    expect(normalizeVisualRtlSpan('Hello (world) 2014')).toBe('Hello (world) 2014');
    expect(normalizeVisualRtlSpan('')).toBe('');
  });

  it('keeps niqqud after its base letter', () => {
    // Logical "שָׁלוֹם" (shin, shin-dot, qamats, lamed, vav, holam, final mem), char-reversed visually.
    const logical = 'שָׁלוֹם';
    const visual = Array.from(logical).reverse().join('');
    const out = normalizeVisualRtlSpan(visual);
    expect(out.normalize('NFC')).toBe(logical.normalize('NFC'));
    expect(/^\p{M}/u.test(out)).toBe(false);
  });

  it('detects visual order from Hebrew final letters at word starts, never reversing logical text', () => {
    expect(detectVisualRtlOrder(['בר םולש'])).toBe(true);
    expect(detectVisualRtlOrder(['שלום רב', 'אישור תנאים', 'סכום', 'שם', 'דוד'])).toBe(false);
    expect(detectVisualRtlOrder(['שורה אבגדהוזחטי'])).toBe(false);
    expect(detectVisualRtlOrder(['Hello'])).toBe(false);
    // Arabic definite article "ال" closes words visually.
    expect(detectVisualRtlOrder(['ملعلا ابحرم', 'باتكلا'])).toBe(true);
    expect(detectVisualRtlOrder(['مرحبا بالعالم'])).toBe(false);
  });

  it('normalizeRtlSpanForPage follows the span evidence first, then the page verdict', () => {
    expect(normalizeRtlSpanForPage('םולש', false)).toBe('שלום');
    expect(normalizeRtlSpanForPage('שלום', true)).toBe('שלום');
    expect(normalizeRtlSpanForPage('הטויט', true)).toBe('טיוטה');
    expect(normalizeRtlSpanForPage('הטויט', false)).toBe('הטויט');
  });

  it('decodes visual-order spans on a Hebrew page and welds them right-to-left in logical order', () => {
    const p = page(1, [
      span('a', ' לירפא ןפיל לויט', 273, 286, { widthPt: 80 }),
      span('b', '2014', 248, 286, { widthPt: 22 }),
      span('c', 'בר םולש', 332, 315, { widthPt: 40 }),
      span('d', ',', 327, 315, { widthPt: 4 }),
    ]);
    expect(spanDisplayText(p.spans[0] as PdfA11ySpanInput, true)).toBe('טיול ליפן אפריל ');
    const lines = extractOrderedLines(p).lines;
    expect(lines.map((l) => l.text.trim())).toEqual(['טיול ליפן אפריל 2014', 'שלום רב,']);
    expect(lines[0]?.dir).toBe('rtl');
  });

  it('does not touch /ActualText', () => {
    const p = page(1, [span('a', 'בר םולש', 100, 100, { widthPt: 40, actualText: 'שלום רב' })]);
    expect(extractOrderedLines(p).lines[0]?.text).toBe('שלום רב');
  });
});

describe('extractOrderedLines', () => {
  it('separates baseline-aligned columns and keeps a mid-page spanning banner in Y order', () => {
    const spans: PdfA11ySpanInput[] = [
      span('title', 'A Great Paper About Columns', 190, 60, { fontSizePt: 18, widthPt: 232 }),
      ...column('LA', 72, 100, 7, 222),
      ...column('RA', 318, 100, 7, 222),
      span('banner', 'Fig. 1. A full width figure caption in the middle of the page', 72, 220, {
        widthPt: 468,
      }),
      ...column('LB', 72, 250, 7, 222),
      ...column('RB', 318, 250, 7, 222),
    ];
    const { lines, multiColumn, spanOrder } = extractOrderedLines(page(1, spans));
    expect(multiColumn).toBe(true);
    const texts = lines.map((l) => l.text);
    // Never welded across the gutter.
    expect(texts.every((t) => !(t.includes('LA1') && t.includes('RA1')))).toBe(true);
    expect(texts[0]).toContain('A Great Paper');
    const idx = (token: string) => texts.findIndex((t) => t.startsWith(token));
    expect(idx('LA1')).toBeLessThan(idx('LA7'));
    expect(idx('LA7')).toBeLessThan(idx('RA1'));
    expect(idx('RA7')).toBeLessThan(idx('Fig. 1.'));
    expect(idx('Fig. 1.')).toBeLessThan(idx('LB1'));
    expect(idx('LB7')).toBeLessThan(idx('RB1'));
    expect(spanOrder.indexOf('LA1')).toBeLessThan(spanOrder.indexOf('RA1'));
    expect(spanOrder.indexOf('banner')).toBeGreaterThan(spanOrder.indexOf('RA7'));
    expect(spanOrder.indexOf('banner')).toBeLessThan(spanOrder.indexOf('LB1'));
  });

  it('cuts a narrow IEEE-style gutter even though it is below the line-welding threshold', () => {
    const spans = [...column('L', 72, 100, 8, 228), ...column('R', 312, 100, 8, 228)];
    const { lines, multiColumn } = extractOrderedLines(page(1, spans));
    expect(multiColumn).toBe(true);
    expect(lines.map((l) => l.text.slice(0, 2))).toEqual([
      ...Array.from({ length: 8 }, (_, i) => `L${i + 1}`),
      ...Array.from({ length: 8 }, (_, i) => `R${i + 1}`),
    ]);
  });

  it('keeps a single column in plain top-to-bottom order', () => {
    const spans = column('P', 72, 100, 10, 468);
    const { lines, multiColumn } = extractOrderedLines(page(1, spans));
    expect(multiColumn).toBe(false);
    expect(lines).toHaveLength(10);
    expect(lines[0]?.text.startsWith('P1')).toBe(true);
  });

  it('does not treat a narrow left-margin line-number strip as a second column', () => {
    const mono = (id: string, lineNo: string, code: string, y: number): PdfA11ySpanInput[] => [
      span(id + 'n', lineNo, 48, y, { isMono: true, widthPt: 10, fontFamily: 'Courier' }),
      span(id + 'c', code, 72, y, { isMono: true, widthPt: 420, fontFamily: 'Courier' }),
    ];
    const spans: PdfA11ySpanInput[] = [];
    for (let r = 0; r < 12; r++) {
      spans.push(...mono(`r${r}`, String(r + 1), `code.body.line(${r + 1}); // comment here`, 100 + r * 11));
    }
    const { lines, multiColumn, spanOrder } = extractOrderedLines(page(1, spans));
    expect(multiColumn).toBe(false);
    expect(lines).toHaveLength(12);
    expect(lines[0]?.text).toMatch(/^1\s+code\.body\.line\(1\)/);
    expect(spanOrder.indexOf('r0n')).toBeLessThan(spanOrder.indexOf('r1n'));
    expect(spanOrder.indexOf('r11n')).toBeGreaterThan(spanOrder.indexOf('r10c'));
  });

  it('merges TOC dot-leader wraps onto one visual line', () => {
    const spans: PdfA11ySpanInput[] = [
      span(
        't',
        '3.2.1 Next entry..................................................Section title',
        156,
        112,
        { widthPt: 298 },
      ),
      span('d', '.....................................................................7', 191, 130, {
        widthPt: 263,
      }),
      span('n', '4 Chapter 2 9', 92, 159, { widthPt: 362 }),
    ];
    const { lines } = extractOrderedLines(page(1, spans));
    expect(lines).toHaveLength(2);
    expect(lines[0]?.text).toContain('Section title');
    expect(lines[0]?.text).toMatch(/7\s*$/);
    expect(lines[1]?.text).toContain('Chapter 2');
  });

  it('does not split single-column hanging-indent bullets into parallel columns', () => {
    const spans: PdfA11ySpanInput[] = [];
    let y = 100;
    for (let r = 0; r < 8; r++) {
      spans.push(span(`m${r}`, '•', 90, y, { widthPt: 5 }));
      spans.push(
        span(
          `t${r}`,
          `Part ${r + 1}: short bullet body line with enough words to read in order.`,
          112,
          y,
          { widthPt: 280 },
        ),
      );
      y += 14;
    }
    const { lines, multiColumn } = extractOrderedLines(page(1, spans));
    expect(multiColumn).toBe(false);
    const joined = lines.map((l) => l.text).join('\n');
    expect(joined.indexOf('Part 1:')).toBeLessThan(joined.indexOf('Part 8:'));
  });

  it('reads RTL columns right-to-left', () => {
    const heb = (n: number): string => `שורה ${'אבגדהוזחטי'.slice(0, (n % 5) + 3)}`;
    const mk = (prefix: string, x: number): PdfA11ySpanInput[] =>
      Array.from({ length: 6 }, (_, r) =>
        span(`${prefix}${r}`, heb(r), x, 100 + r * 12, { widthPt: 200 }),
      );
    const { lines, multiColumn } = extractOrderedLines(page(1, [...mk('left', 72), ...mk('right', 330)]));
    expect(multiColumn).toBe(true);
    expect(lines).toHaveLength(12);
    expect(lines[0]?.spans[0]?.id).toBe('right0');
    expect(lines[5]?.spans[0]?.id).toBe('right5');
    expect(lines[6]?.spans[0]?.id).toBe('left0');
    expect(lines[0]?.dir).toBe('rtl');
  });

  it('joins CJK spans on one line without ASCII spaces and honours /ActualText', () => {
    const spans: PdfA11ySpanInput[] = [
      span('a', '日本語', 72, 100, { widthPt: 30 }),
      span('b', 'のテキスト', 105, 100, { widthPt: 50 }),
      span('c', 'fi', 72, 130, { actualText: 'ﬁne', mcid: 7, widthPt: 20 }),
      span('c2', 'ne', 92, 130, { actualText: 'ﬁne', mcid: 7, widthPt: 20 }),
      span('hidden', 'SECRET', 72, 160, { hidden: true }),
      span('ghost', 'GHOST', 72, 175, { opacity: 0 }),
    ];
    const { lines, spanOrder } = extractOrderedLines(page(1, spans));
    expect(lines.map((l) => l.text)).toEqual(['日本語のテキスト', 'fine']);
    expect(spanOrder).toEqual(['a', 'b', 'c', 'c2']);
  });

  it('keeps superscripts on the baseline row and marks rotated stamps', () => {
    const spans: PdfA11ySpanInput[] = [
      span('w', 'as shown', 72, 100, { widthPt: 40 }),
      span('s', '3', 112, 96.5, { fontSizePt: 6.5, widthPt: 3.5 }),
      span('t', ' in prior work', 115.5, 100, { widthPt: 60 }),
      span('stamp', 'arXiv:2401.00001v1', 20, 400, { rotationDeg: 90, fontSizePt: 20, widthPt: 150 }),
    ];
    const { lines } = extractOrderedLines(page(1, spans));
    expect(lines).toHaveLength(2);
    expect(lines[0]?.text).toBe('as shown3 in prior work');
    expect(lines[1]?.rotated).toBe(true);
  });

  it('reattaches a drop cap onto the topmost wrapped line without corrupting row clustering', () => {
    const colX = 313.3;
    const wrapX = 343.8;
    const dcSize = 29;
    const bodySize = 10;
    const spans: PdfA11ySpanInput[] = [
      span('dc', 'T', colX, 212, { fontSizePt: dcSize, widthPt: 22 }),
      span(
        'l1',
        'HIS document is a template for Microsoft Word. If you',
        wrapX,
        186.2,
        { fontSizePt: bodySize, widthPt: 280 },
      ),
      span('l2', 'would prefer to use LaTeX, download IEEE’s LaTeX', wrapX, 198.3, {
        fontSizePt: bodySize,
        widthPt: 280,
      }),
      span('l3', 'style and sample files from https://template-', wrapX, 210.4, {
        fontSizePt: bodySize,
        widthPt: 280,
      }),
      span('l4', 'selector.ieee.org/secure/templateSelector/publicationType.', colX, 222.5, {
        fontSizePt: bodySize,
        widthPt: 280,
      }),
    ];
    const { lines } = extractOrderedLines(page(1, spans));
    const texts = lines.map((l) => l.text);
    expect(texts[0]).toMatch(/^THIS document is a template/);
    expect(texts[3]).toMatch(/^selector\.ieee\.org/);
    expect(texts).toEqual([
      expect.stringMatching(/^THIS document/),
      'would prefer to use LaTeX, download IEEE’s LaTeX',
      'style and sample files from https://template-',
      'selector.ieee.org/secure/templateSelector/publicationType.',
    ]);
    expect(lines[0]?.size).toBe(bodySize);
    expect(lines[0]?.spans[0]?.id).toBe('dc');
  });

  it('computes a character-weighted document body size', () => {
    const p = page(1, [
      span('h', 'Big Heading Here', 72, 60, { fontSizePt: 24 }),
      ...column('B', 72, 100, 10, 468),
    ]);
    expect(computeDocumentBodySize([p])).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// footnotesAndArtifacts.ts
// ---------------------------------------------------------------------------

function articlePage(n: number, withFootnote: boolean): PdfA11yPageInput {
  const spans: PdfA11ySpanInput[] = [
    span(`hdr${n}`, 'Journal of Tests 2024', 200, 40, { widthPt: 200 }),
    ...Array.from({ length: 8 }, (_, r) =>
      span(`b${n}-${r}`, `Body paragraph line ${r + 1} on page ${n} with prose.`, 72, 100 + r * 12, {
        widthPt: 468,
      }),
    ),
    span(`pn${n}`, String(n), 300, 760, { widthPt: 6 }),
  ];
  const graphics = [] as PdfA11yPageInput['graphics'] & unknown[];
  if (withFootnote) {
    // Body line carries a raised superscript reference mark.
    spans.push(span(`ref${n}`, '1', 400, 96.5 + 12 * 2, { fontSizePt: 6.5, widthPt: 3.5 }));
    graphics.push({ kind: 'h-line', bbox: { x0: 72, y0: 700, x1: 216, y1: 700.5 } });
    spans.push(
      span(`fnm${n}`, '1', 72, 714, { fontSizePt: 6, widthPt: 3 }),
      span(`fnt${n}`, 'Repeated footnote text appears on every page.', 78, 715, {
        fontSizePt: 8,
        widthPt: 250,
      }),
    );
  }
  return page(n, spans, { graphics });
}

describe('partitionArtifactsAndFootnotes', () => {
  it('filters running header/page numbers but VETOES footnotes that repeat on every page', () => {
    const pages = [articlePage(1, true), articlePage(2, true), articlePage(3, true), articlePage(4, true)];
    const { parts } = run(pages);
    for (const part of parts) {
      const kinds = part.artifacts.map((a) => a.kind).sort();
      expect(kinds).toEqual(['page-number', 'running-header']);
      expect(part.artifacts.every((a) => a.provenance.source === 'inferred')).toBe(true);
      expect(part.contentLines.some((l) => l.text.includes('Journal of Tests'))).toBe(false);
      expect(part.contentLines).toHaveLength(8);
      // Footnote survives, structured, and is linked from the in-text mark.
      expect(part.footnotes).toHaveLength(1);
      const fn = part.footnotes[0];
      expect(fn?.id).toBe(`fn-p${part.pageNumber}-1`);
      expect(fn?.marker).toBe('1');
      expect(fn?.text).toBe('Repeated footnote text appears on every page.');
      expect([...part.noteRefs.values()]).toEqual([
        { marker: '1', targetFootnoteId: `fn-p${part.pageNumber}-1` },
      ]);
      expect(part.artifacts.some((a) => a.text.includes('footnote'))).toBe(false);
    }
  });

  it('keeps every body line, and emits author /Artifact with full provenance', () => {
    const p = page(1, [
      span('stamp', 'CONFIDENTIAL DRAFT', 72, 30, { isArtifact: true }),
      ...column('B', 72, 100, 4, 468),
    ]);
    const { parts } = run([p]);
    expect(parts[0]?.contentLines).toHaveLength(4);
    expect(parts[0]?.artifacts).toHaveLength(1);
    const a = parts[0]?.artifacts[0];
    expect(a?.kind).toBe('author-artifact');
    expect(a?.provenance).toMatchObject({ source: 'author', confidence: 1, spanIds: ['stamp'] });
  });

  it('never deletes a lone year in the margin without page-number evidence', () => {
    const p = page(1, [...column('B', 72, 100, 4, 468), span('yr', '2024', 300, 760, { widthPt: 20 })]);
    const { parts } = run([p]);
    expect(parts[0]?.artifacts).toHaveLength(0);
    expect(parts[0]?.contentLines.map((l) => l.text)).toContain('2024');
  });

  it('recognises a lone page number that matches the page label', () => {
    const p = page(
      1,
      [...column('B', 72, 100, 4, 468), span('pn', 'iv', 300, 760, { widthPt: 8 })],
      { pageLabel: 'iv' },
    );
    const { parts } = run([p]);
    expect(parts[0]?.artifacts.map((a) => a.kind)).toEqual(['page-number']);
  });

  it('detects a step-down footnote zone without a rule when an in-page reference matches', () => {
    const p = page(1, [
      span('b1', 'Some body text with a note', 72, 100, { widthPt: 130 }),
      span('r', '2', 203, 96.5, { fontSizePt: 6.5, widthPt: 3.5 }),
      span('b2', ' and more.', 207, 100, { widthPt: 50 }),
      ...column('X', 72, 120, 3, 468),
      span('fm', '2', 72, 650, { fontSizePt: 6, widthPt: 3 }),
      span('ft', 'Second note text.', 78, 651, { fontSizePt: 8, widthPt: 90 }),
    ]);
    const { parts } = run([p]);
    expect(parts[0]?.footnotes.map((f) => f.id)).toEqual(['fn-p1-2']);
    expect(parts[0]?.footnotes[0]?.provenance.rule).toBe('footnote-zone:step-down');
    expect(parts[0]?.noteRefs.get('r')).toEqual({ marker: '2', targetFootnoteId: 'fn-p1-2' });
  });
});

// ---------------------------------------------------------------------------
// headingsAndLists.ts
// ---------------------------------------------------------------------------

describe('buildDocumentSemanticBlocks — headings', () => {
  it('merges multi-line headings, clamps levels monotonically and rejects rotated stamps', () => {
    const body = (id: string, y: number): PdfA11ySpanInput => span(id, `Body prose line ${id} continues here.`, 72, y, { widthPt: 468 });
    const spans: PdfA11ySpanInput[] = [
      span('t1', 'A Very Long Paper Title That', 72, 80, { fontSizePt: 24, bold: true, widthPt: 400 }),
      span('t2', 'Wraps Onto Two Lines', 72, 108, { fontSizePt: 24, bold: true, widthPt: 300 }),
      ...Array.from({ length: 6 }, (_, i) => body(`a${i}`, 150 + i * 12)),
      // Jumps straight to the smallest tier: must clamp H1 → H2, not H1 → H3.
      span('s1', 'Methods', 72, 250, { fontSizePt: 14, bold: true, widthPt: 60 }),
      ...Array.from({ length: 6 }, (_, i) => body(`b${i}`, 275 + i * 12)),
      span('s2', 'Background', 72, 370, { fontSizePt: 18, bold: true, widthPt: 90 }),
      ...Array.from({ length: 6 }, (_, i) => body(`c${i}`, 395 + i * 12)),
      span('s3', 'Details', 72, 490, { fontSizePt: 14, bold: true, widthPt: 60 }),
      ...Array.from({ length: 4 }, (_, i) => body(`d${i}`, 515 + i * 12)),
      span('stamp', 'arXiv:2401.00001v1 [cs.CL]', 20, 500, { rotationDeg: 90, fontSizePt: 20, widthPt: 200 }),
    ];
    const { sem } = run([page(1, spans)]);
    const headings = (sem.blocksByPage[0] ?? []).filter((b) => b.kind === 'heading');
    expect(headings.map((h) => [h.level, h.text])).toEqual([
      [1, 'A Very Long Paper Title That Wraps Onto Two Lines'],
      [2, 'Methods'],
      [2, 'Background'],
      [3, 'Details'],
    ]);
    expect(headings.every((h) => h.provenance.source === 'inferred')).toBe(true);
    expect(headings[0]?.provenance.rule).toBe('font-tier-cluster');
    expect(headings.some((h) => h.text.includes('arXiv'))).toBe(false);
    expect(sem.headingsInferred).toBe(4);
  });

  it('merges a two-tier document title split on a continuation word into one H1', () => {
    const body = (id: string, y: number): PdfA11ySpanInput => span(id, `Body prose line ${id} continues here.`, 72, y, { widthPt: 468 });
    const spans: PdfA11ySpanInput[] = [
      span('t1', 'Preparation of Articles for IEEE TRANSACTIONS and', 72, 80, { fontSizePt: 24, widthPt: 440 }),
      span('t2', 'JOURNALS (2022)', 72, 107, { fontSizePt: 20, widthPt: 200 }),
      ...Array.from({ length: 8 }, (_, i) => body(`a${i}`, 170 + i * 12)),
    ];
    const { sem } = run([page(1, spans)]);
    const headings = (sem.blocksByPage[0] ?? []).filter((b) => b.kind === 'heading');
    expect(headings.map((h) => [h.level, h.text])).toEqual([
      [1, 'Preparation of Articles for IEEE TRANSACTIONS and JOURNALS (2022)'],
    ]);
  });

  it('detects same-size Roman / letter academic headings and ranks I. above A.', () => {
    const body = (id: string, y: number): PdfA11ySpanInput => span(id, `Body prose line ${id} continues here.`, 72, y, { widthPt: 468 });
    const spans: PdfA11ySpanInput[] = [
      span('t', 'Paper Title Of Note', 72, 60, { fontSizePt: 24, widthPt: 300 }),
      span('r1', 'I. INTRODUCTION', 72, 150, { widthPt: 100 }),
      ...Array.from({ length: 6 }, (_, i) => body(`a${i}`, 170 + i * 12)),
      span('l1', 'A. Abbreviations and Acronyms', 72, 270, { italic: true, widthPt: 160 }),
      ...Array.from({ length: 6 }, (_, i) => body(`b${i}`, 290 + i * 12)),
      span('r2', 'II. GUIDELINES FOR MANUSCRIPT PREPARATION', 72, 390, { widthPt: 240 }),
      ...Array.from({ length: 6 }, (_, i) => body(`c${i}`, 410 + i * 12)),
      // Not headings: sentence-final, long, no emphasis, no gap.
      span('n1', 'A. Smith wrote that this line is just a prose sentence.', 72, 494, { widthPt: 300 }),
      ...Array.from({ length: 4 }, (_, i) => body(`d${i}`, 506 + i * 12)),
    ];
    const { sem } = run([page(1, spans)]);
    const headings = (sem.blocksByPage[0] ?? []).filter((b) => b.kind === 'heading');
    expect(headings.map((h) => [h.level, h.text])).toEqual([
      [1, 'Paper Title Of Note'],
      [2, 'I. INTRODUCTION'],
      [3, 'A. Abbreviations and Acronyms'],
      [2, 'II. GUIDELINES FOR MANUSCRIPT PREPARATION'],
    ]);
  });

  it('never promotes cover-page metadata (e-mail, IDs, dates, URLs, long lines) to headings', () => {
    const body = (id: string, y: number): PdfA11ySpanInput => span(id, `Body prose line ${id} continues here.`, 72, y, { widthPt: 468 });
    const big = (id: string, text: string, y: number): PdfA11ySpanInput =>
      span(id, text, 72, y, { fontSizePt: 16, bold: true, widthPt: 300 });
    const spans: PdfA11ySpanInput[] = [
      big('h', 'Bachelor Thesis', 60),
      big('m1', 'moritz.ulmer@posteo.de', 100),
      big('m2', 'Matriculation No. 1094792', 140),
      big('m3', 'August 2014', 180),
      big('m4', 'https://example.org/thesis', 220),
      big('m5', `${'Very long sentence that rambles on '.repeat(5)}end`, 260),
      ...Array.from({ length: 10 }, (_, i) => body(`a${i}`, 320 + i * 12)),
    ];
    const { sem } = run([page(1, spans)]);
    const headings = (sem.blocksByPage[0] ?? []).filter((b) => b.kind === 'heading');
    expect(headings.map((h) => h.text)).toEqual(['Bachelor Thesis']);
  });

  it('clusters heading tiers document-wide, not per page', () => {
    const bodyLines = (n: number, y0: number): PdfA11ySpanInput[] =>
      Array.from({ length: 6 }, (_, i) => span(`p${n}-${i}`, `Body prose ${n}.${i} text goes on.`, 72, y0 + i * 12, { widthPt: 468 }));
    const p1 = page(1, [
      span('h1', 'Document Title', 72, 80, { fontSizePt: 24, bold: true, widthPt: 200 }),
      ...bodyLines(1, 120),
      span('h2', 'First Section', 72, 220, { fontSizePt: 16, bold: true, widthPt: 120 }),
      ...bodyLines(2, 245),
    ]);
    // Page 2 has ONLY the 16pt tier: per-page clustering would call it H1.
    const p2 = page(2, [
      span('h3', 'Second Section', 72, 80, { fontSizePt: 16, bold: true, widthPt: 120 }),
      ...bodyLines(3, 120),
    ]);
    const { sem } = run([p1, p2]);
    const lv = (i: number) =>
      (sem.blocksByPage[i] ?? []).filter((b) => b.kind === 'heading').map((b) => b.level);
    expect(lv(0)).toEqual([1, 2]);
    expect(lv(1)).toEqual([2]);
  });

  it('author heading roles always win with confidence 1', () => {
    const roles = new Map<number, string>([
      [1, 'H3'],
      [2, 'P'],
    ]);
    const p = page(
      1,
      [
        span('h', 'Tagged Heading', 72, 80, { mcid: 1, widthPt: 90 }),
        span('t', 'Tagged paragraph text.', 72, 110, { mcid: 2, widthPt: 120 }),
      ],
      { structRoles: roles },
    );
    const { sem } = run([p]);
    const blocks = sem.blocksByPage[0] ?? [];
    expect(blocks[0]).toMatchObject({
      kind: 'heading',
      level: 3,
      provenance: { source: 'author', confidence: 1, rule: 'struct-tree:H3' },
    });
    expect(blocks[1]).toMatchObject({ kind: 'paragraph', provenance: { source: 'author' } });
    expect(sem.headingsInferred).toBe(0);
  });
});

describe('buildDocumentSemanticBlocks — lists', () => {
  it('starts a new item per marker line (even single-spaced), strips markers, one container', () => {
    const spans: PdfA11ySpanInput[] = [
      span('intro', 'Shopping list:', 72, 100, { widthPt: 70 }),
      // PUA bullet drawn as a separate span across a hanging indent; items single-spaced.
      span('m1', '', 90, 112, { widthPt: 5 }),
      span('i1', 'First item', 112, 112, { widthPt: 50 }),
      span('m2', '', 90, 124, { widthPt: 5 }),
      span('i2', 'Second item that wraps', 112, 124, { widthPt: 110 }),
      span('i2b', 'onto a second line', 112, 136, { widthPt: 90 }),
      span('m3', '', 90, 148, { widthPt: 5 }),
      span('i3', 'Third item', 112, 148, { widthPt: 50 }),
      span('m4', '', 108, 160, { widthPt: 5 }),
      span('i4', 'Nested item', 130, 160, { widthPt: 55 }),
    ];
    const { sem } = run([page(1, spans)]);
    const blocks = sem.blocksByPage[0] ?? [];
    const lists = blocks.filter((b) => b.kind === 'list');
    expect(lists).toHaveLength(1);
    const list = lists[0];
    if (list?.kind !== 'list') throw new Error('expected list');
    expect(list.ordered).toBe(false);
    expect(list.items.map((i) => i.text)).toEqual([
      'First item',
      'Second item that wraps onto a second line',
      'Third item',
      'Nested item',
    ]);
    expect(list.items.every((i) => i.markerText === '•')).toBe(true);
    expect(list.items.map((i) => i.level)).toEqual([0, 0, 0, 1]);
    // No double bullets anywhere in the inline text.
    for (const it of list.items) {
      expect(it.inlines.map((n) => (n.kind === 'text' ? n.text : '')).join('')).toBe(it.text);
      expect(it.text.includes('•')).toBe(false);
    }
    expect(blocks[0]).toMatchObject({ kind: 'paragraph', text: 'Shopping list:' });
    expect(sem.listsInferred).toBe(1);
  });

  it('detects ordered lists and keeps ordered / unordered kinds in separate containers', () => {
    const spans: PdfA11ySpanInput[] = [
      span('o1', '1. Alpha step', 72, 100, { widthPt: 70 }),
      span('o2', '2. Beta step', 72, 112, { widthPt: 70 }),
      span('o3', '(c) Gamma step', 72, 124, { widthPt: 80 }),
      span('u1', '- Dash bullet', 72, 150, { widthPt: 70 }),
      span('c1', '（一）第一条', 72, 175, { widthPt: 70 }),
    ];
    const { sem } = run([page(1, spans)]);
    const lists = (sem.blocksByPage[0] ?? []).filter((b) => b.kind === 'list');
    expect(lists.map((l) => [l.ordered, l.items.length])).toEqual([
      [true, 3],
      [false, 1],
      [true, 1],
    ]);
    const first = lists[0];
    expect(first?.items.map((i) => i.markerText)).toEqual(['1.', '2.', '(c)']);
    expect(first?.items.map((i) => i.text)).toEqual(['Alpha step', 'Beta step', 'Gamma step']);
  });
});

describe('buildDocumentSemanticBlocks — code', () => {
  it('preserves newlines, relative indentation and trailing hyphens (no dehyphenation)', () => {
    const mono = (id: string, text: string, x: number, y: number): PdfA11ySpanInput =>
      span(id, text, x, y, { isMono: true, widthPt: text.length * 6, fontFamily: 'Courier' });
    const spans: PdfA11ySpanInput[] = [
      ...column('P', 72, 60, 3, 468),
      mono('k1', 'function run() {', 72, 150),
      mono('k2', 'const a = base-', 84, 162),
      mono('k3', 'line;', 84, 174),
      mono('k4', '}', 72, 198),
    ];
    const { sem } = run([page(1, spans)]);
    const code = (sem.blocksByPage[0] ?? []).find((b) => b.kind === 'code-block');
    if (code?.kind !== 'code-block') throw new Error('expected code block');
    expect(code.lines).toEqual(['function run() {', '  const a = base-', '  line;', '', '}']);
    expect(code.text).toBe('function run() {\n  const a = base-\n  line;\n\n}');
    expect(code.provenance.rule).toBe('monospace-run');
    expect(sem.codeBlocksInferred).toBe(1);
  });

  it('prose paragraphs still dehyphenate across lines', () => {
    const spans: PdfA11ySpanInput[] = [
      span('a', 'The inter-', 72, 100, { widthPt: 468 }),
      span('b', 'national treaty and the self-', 72, 112, { widthPt: 468 }),
      span('c', 'driving car were signed.', 72, 124, { widthPt: 468 }),
    ];
    const { sem } = run([page(1, spans)]);
    const para = (sem.blocksByPage[0] ?? [])[0];
    expect(para).toMatchObject({
      kind: 'paragraph',
      text: 'The international treaty and the self-driving car were signed.',
    });
  });
});

describe('extractOrderedLines — drop cap beside the column gutter', () => {
  it('still splits two columns when the right column opens with an oversized drop cap', () => {
    const spans: PdfA11ySpanInput[] = [];
    const leftTexts = ['alpha one two three', 'alpha four five six', 'alpha seven eight nine', 'alpha ten eleven twelve', 'alpha thirteen fourteen', 'alpha fifteen sixteen'];
    const rightTexts = ['beta one two three', 'beta four five six', 'beta seven eight nine', 'beta ten eleven twelve', 'beta thirteen fourteen', 'beta fifteen sixteen'];
    leftTexts.forEach((t, i) => spans.push(span(`l${i}`, t, 47, 200 + i * 12, { fontSizePt: 10, widthPt: 252 })));
    // Drop cap "T" (28pt) sits 14pt right of the left column's edge, then column text indented past it.
    spans.push(span('dc', 'T', 313, 200, { fontSizePt: 28, widthPt: 18 }));
    rightTexts.forEach((t, i) =>
      spans.push(span(`r${i}`, t, i < 2 ? 335 : 313, 200 + i * 12, { fontSizePt: 10, widthPt: i < 2 ? 230 : 252 })),
    );
    const { lines, multiColumn } = extractOrderedLines(page(1, spans));
    expect(multiColumn).toBe(true);
    const firstRight = lines.findIndex((l) => l.text.startsWith('beta'));
    const lastLeft = lines.map((l) => l.text.startsWith('alpha')).lastIndexOf(true);
    expect(lastLeft).toBeLessThan(firstRight);
  });
});
