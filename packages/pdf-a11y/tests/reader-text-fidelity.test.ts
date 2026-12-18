import { describe, expect, it } from 'vitest';
import { inferPdfAccessibility } from '../src/index.js';
import { dehyphenateProseJoin } from '../src/scripts.js';
import type { PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';

/**
 * Reader-mode text fidelity (rfc9457 / tracemonkey defects):
 *  - spaces at bold / italic / monospace run boundaries must survive when a run starts a wrapped line
 *    or sits mid-line ("and" + **SHOULD** + "comprise" must not read "andSHOULDcomprise"),
 *  - hard-hyphen line breaks join per the documented rule,
 *  - /Link annotations become link inline nodes.
 */

const W = 5; // synthetic glyph advance at 10 pt
let seq = 0;
function sp(text: string, x: number, y: number, extra: Partial<PdfA11ySpanInput> = {}): PdfA11ySpanInput {
  seq += 1;
  return { id: `t${seq}`, text, xPt: x, yPt: y, fontSizePt: 10, widthPt: text.length * W, ...extra };
}

/** One line made of runs placed back to back (the PDF carries the spaces inside the runs). */
function line(y: number, runs: Array<[string, Partial<PdfA11ySpanInput>?]>, x0 = 72): PdfA11ySpanInput[] {
  const out: PdfA11ySpanInput[] = [];
  let x = x0;
  for (const [t, extra] of runs) {
    out.push(sp(t, x, y, extra));
    x += t.length * W;
  }
  return out;
}

function page(spans: PdfA11ySpanInput[], links?: PdfA11yPageInput['links'], n = 1): PdfA11yPageInput {
  return { pageNumber: n, widthPt: 612, heightPt: 792, spans, ...(links !== undefined ? { links } : {}) };
}

const BOLD = { fontFamily: 'Helvetica-Bold', bold: true } as const;

function paragraphs(pages: PdfA11yPageInput[]) {
  const r = inferPdfAccessibility({ pages });
  return r.pages.flatMap((p) => p.blocks.filter((b) => b.kind === 'paragraph'));
}

function inlineText(b: { inlines: ReadonlyArray<{ kind: string; text?: string }> }): string {
  return b.inlines.map((n) => (n.kind === 'text' || n.kind === 'link' ? (n.text ?? '') : '')).join('');
}

describe('inline runs keep their spaces at font changes', () => {
  it('bold run at the START of a wrapped line keeps the space before and after it', () => {
    const spans = [
      ...line(100, [['their names ', {}], ['SHOULD', BOLD], [' start with a letter (ALPHA, as per ', {}]]),
      ...line(112, [['Appendix B.1) and ', {}], ['SHOULD', BOLD], [' comprise characters from ALPHA, DIGIT', {}]]),
      ...line(124, [['and they ', {}], ['SHOULD', BOLD], [' be three characters or longer.', {}]]),
    ];
    const [b] = paragraphs([page(spans)]);
    expect(b).toBeDefined();
    const t = inlineText(b as never);
    expect(t).toContain('and SHOULD comprise');
    expect(t).toContain('they SHOULD be three');
    expect(t).not.toMatch(/andSHOULD|SHOULDcomprise|theySHOULD|SHOULDbe/);
    // block text and inline text agree word for word
    expect((b as { text: string }).text).toBe(t.replace(/\s+/g, ' ').trim());
  });

  it('italic and monospace runs after a line break keep a separating space', () => {
    const spans = [
      ...line(100, [['A trace records the path taken on', {}]]),
      ...line(112, [['loop ', {}], ['traces', { italic: true, fontFamily: 'Times-Italic' }], [' and a ', {}], ['map', { isMono: true, fontFamily: 'Courier' }], [' giving all', {}]]),
    ];
    const [b] = paragraphs([page(spans)]);
    const t = inlineText(b as never);
    expect(t).toContain('on loop traces and a map giving all');
  });

  it('does not insert spaces inside a word split across two runs of different fonts', () => {
    // "super" regular + "script" bold glued, no gap: one word.
    const spans = [...line(100, [['A super', {}], ['script', BOLD], [' word here and more words to fill the line.', {}]])];
    const [b] = paragraphs([page(spans)]);
    expect(inlineText(b as never)).toContain('A superscript word');
  });
});

describe('rows with many one-letter spans are not letter-spaced text', () => {
  it('keeps the word gaps around italic math variables ("that LO must")', () => {
    const spans = [
      sp('of a different loop', 72, 100),
      sp('L', 72 + 95 + 2, 100, { italic: true, widthPt: 6 }),
      sp('O', 72 + 95 + 8, 101, { italic: true, widthPt: 5, fontSizePt: 6 }),
      sp('(', 190, 100, { widthPt: 3 }),
      sp('O', 196, 100, { italic: true, widthPt: 7 }),
      sp('for other loop). Note that', 206, 100, { widthPt: 130 }),
      sp('L', 339, 100, { italic: true, widthPt: 6 }),
      sp('O', 345, 101, { italic: true, widthPt: 5, fontSizePt: 6 }),
      sp('must be an inner loop', 353, 100, { widthPt: 100 }),
    ];
    const [b] = paragraphs([page(spans)]);
    expect((b as { text: string }).text).toMatch(/Note that\s?LO\s?must/);
    expect((b as { text: string }).text).toContain('that L');
    expect((b as { text: string }).text).toMatch(/LO must/);
  });
});

describe('hard-hyphen line breaks (rule documented on dehyphenateProseJoin)', () => {
  it('joins a split lowercase word', () => {
    expect(dehyphenateProseJoin('in appropri-', 'ate circumstances.')).toBe('in appropriate circumstances.');
  });
  it('removes soft hyphens', () => {
    expect(dehyphenateProseJoin('in appropri\u00AD', 'ate')).toBe('in appropriate');
  });
  it('keeps the hyphen of a compound prefix, an acronym stem and an existing compound', () => {
    expect(dehyphenateProseJoin('a well-', 'known fact')).toBe('a well-known fact');
    expect(dehyphenateProseJoin('the API-', 'specific details')).toBe('the API-specific details');
    expect(dehyphenateProseJoin('the state-of-the-', 'art')).toBe('the state-of-the-art');
  });
  it('joins ordinary first syllables that look like prefixes, keeps them before a vowel', () => {
    expect(dehyphenateProseJoin('the re-', 'lated work')).toBe('the related work');
    expect(dehyphenateProseJoin('an ex-', 'pensive call')).toBe('an expensive call');
    expect(dehyphenateProseJoin('to pre-', 'empt it')).toBe('to pre-empt it');
  });
  it('does not join when the next line starts uppercase or a digit (Retry-After)', () => {
    expect(dehyphenateProseJoin('the Retry-', 'After header')).toBeUndefined();
    expect(dehyphenateProseJoin('section-', '10 text')).toBeUndefined();
  });
  it('end to end: a paragraph wrapped at a hyphen reads as one word', () => {
    const spans = [
      ...line(100, [['Problem type definitions MAY specify it in appropri-', {}]]),
      ...line(112, [['ate circumstances for the purposes of the test.', {}]]),
    ];
    const [b] = paragraphs([page(spans)]);
    expect((b as { text: string }).text).toContain('appropriate circumstances');
    expect(inlineText(b as never)).toContain('appropriate circumstances');
  });
});

describe('link annotations reach the inline model', () => {
  it('a span inside a /Link rect becomes a link node with its URI or target page', () => {
    const spans = [
      ...line(100, [
        ['Retry-After response header ([', {}],
        ['HTTP', {}],
        ['], ', {}],
        ['Section', {}],
        [' ', {}],
        ['10.2.3', {}],
        [') in appropriate circumstances and more text.', {}],
      ]),
    ];
    // x offsets: 'Retry-After response header ([' = 30 chars -> 72+150 = 222; 'HTTP' 222..242
    const links = [
      { rect: { x0: 218, y0: 90, x1: 246, y1: 104 }, targetPage: 11 },
      { rect: { x0: 256, y0: 90, x1: 320, y1: 104 }, href: 'https://example.org/rfc#s' },
    ];
    const [b] = paragraphs([page(spans, links)]);
    const nodes = (b as { inlines: Array<{ kind: string; text?: string; href?: string; targetPage?: number }> }).inlines;
    const link = nodes.filter((n) => n.kind === 'link');
    expect(link[0]).toMatchObject({ text: 'HTTP', targetPage: 11 });
    expect(link[1]).toMatchObject({ text: 'Section 10.2.3', href: 'https://example.org/rfc#s' });
    expect(inlineText(b as never)).toContain('([HTTP], Section 10.2.3) in');
  });
});
