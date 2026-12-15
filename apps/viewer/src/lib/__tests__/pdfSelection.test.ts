import { describe, expect, it } from 'vitest';
import type { PdfDocumentIR, PdfPage } from '@office-document-viewer/core';
import { computeDocumentKey } from '../annotations';
import {
  assembleIntelligentPdfText,
  expandPdfSelectionToParagraph,
  expandPdfSelectionToWord,
  extractIntelligentPdfSelection,
  formatPdfPageRef,
  type PdfSpanFragment,
} from '../pdfSelection';

const FS = 10;

function frag(text: string, over: Partial<PdfSpanFragment> = {}): PdfSpanFragment {
  return { text, page: 1, col: 0, para: 0, line: 0, x: 0, y: 0, w: text.length * 5, fs: FS, ...over };
}

/** Same-line neighbour placed `gap` pt after `prev`. */
function after(prev: PdfSpanFragment, text: string, gap: number, over: Partial<PdfSpanFragment> = {}): PdfSpanFragment {
  return frag(text, { page: prev.page, col: prev.col, para: prev.para, line: prev.line, x: prev.x + prev.w + gap, ...over });
}

describe('assembleIntelligentPdfText', () => {
  it('inserts a space for a real gap but not for tight kerning', () => {
    const a = frag('Hello');
    const b = after(a, 'world', 3);
    expect(assembleIntelligentPdfText([a, b]).cleanText).toBe('Hello world');
    const c = frag('Hel');
    const d = after(c, 'lo', 0.2);
    const e = after(d, 'x', -0.5);
    expect(assembleIntelligentPdfText([c, d, e]).cleanText).toBe('Hellox');
  });

  it('adds a space after punctuation on a small gap, never inside a word', () => {
    const a = frag('end.');
    const b = after(a, 'Next', 1);
    expect(assembleIntelligentPdfText([a, b]).cleanText).toBe('end. Next');
    const c = frag('wor');
    const d = after(c, 'd', 1);
    expect(assembleIntelligentPdfText([c, d]).cleanText).toBe('word');
  });

  it('does not double spaces when a side already carries whitespace', () => {
    const a = frag('Hello ');
    const b = after(a, 'world', 5);
    expect(assembleIntelligentPdfText([a, b]).cleanText).toBe('Hello world');
  });

  it('de-hyphenates wrapped words', () => {
    const l1 = frag('Follow the in-', { line: 0 });
    const l2 = frag('structions for pro-', { line: 1 });
    const l3 = frag('cessing now', { line: 2 });
    const out = assembleIntelligentPdfText([l1, l2, l3]);
    expect(out.cleanText).toBe('Follow the instructions for processing now');
    expect(out.dehyphenatedCount).toBe(2);
  });

  it('preserves intentional compound hyphens', () => {
    expect(assembleIntelligentPdfText([frag('encoded as UTF-', { line: 0 }), frag('8 text', { line: 1 })]).cleanText).toBe('encoded as UTF-8 text');
    expect(assembleIntelligentPdfText([frag('the TCP-', { line: 0 }), frag('IP stack', { line: 1 })]).cleanText).toBe('the TCP-IP stack');
    expect(assembleIntelligentPdfText([frag('Form W-', { line: 0 }), frag('9 request', { line: 1 })]).cleanText).toBe('Form W-9 request');
    const compound = assembleIntelligentPdfText([frag('a self-', { line: 0 }), frag('contained unit', { line: 1 })]);
    expect(compound.cleanText).toBe('a self-contained unit');
    expect(compound.dehyphenatedCount).toBe(0);
  });

  it('joins wrapped lines with one space and separates paragraphs, columns and pages', () => {
    const out = assembleIntelligentPdfText([
      frag('First line', { line: 0, para: 0 }),
      frag('second line.', { line: 1, para: 0 }),
      frag('New paragraph', { line: 2, para: 1 }),
      frag('Right column', { line: 0, col: 1, para: 2 }),
      frag('Next page', { page: 2, line: 0, para: 0 }),
    ]);
    expect(out.cleanText).toBe('First line second line.\n\nNew paragraph\n\nRight column\n\nNext page');
    expect(out.paragraphCount).toBe(4);
    expect(out.pageNumbers).toEqual([1, 2]);
  });

  it('keeps visual lines and tabs in rawLinesText', () => {
    const a = frag('Name', { line: 0 });
    const b = after(a, 'Value', 40, { line: 0 });
    const out = assembleIntelligentPdfText([
      a,
      b,
      frag('wrapped in-', { line: 1 }),
      frag('deed', { line: 2 }),
      frag('Other', { line: 3, para: 1 }),
    ]);
    expect(out.rawLinesText).toBe('Name\tValue\nwrapped in-\ndeed\n\nOther');
  });

  it('builds cleanHtml with escaped emphasis and strong runs', () => {
    const out = assembleIntelligentPdfText([
      frag('The ', { line: 0, italic: true }),
      frag('Title', { line: 0, italic: true }),
      frag(' in ', { line: 0 }),
      frag('Bold', { line: 0, bold: true }),
    ]);
    expect(out.cleanHtml).toContain('<em>The Title</em>');
    expect(out.cleanHtml).toContain('<strong>Bold</strong>');
    expect(out.cleanHtml).not.toContain('class=');
    expect(out.cleanHtml).not.toContain('&lt;script');
  });

  it('normalizes ligatures and joins CJK wrapped lines without a space', () => {
    const lig = assembleIntelligentPdfText([frag('ﬁlename', { line: 0 })]);
    expect(lig.cleanText).toBe('filename');
    const cjk = assembleIntelligentPdfText([
      frag('中文', { line: 0, para: 0 }),
      frag('继续', { line: 1, para: 0 }),
    ]);
    expect(cjk.cleanText).toBe('中文继续');
  });

  it('continues paragraphs across page breaks when the next line continues mid-sentence', () => {
    const out = assembleIntelligentPdfText([
      frag('This sentence continues to the next page without ending', { line: 0, para: 0, page: 1 }),
      frag('lower starts here.', { line: 0, para: 0, page: 2 }),
    ]);
    expect(out.cleanText).toBe(
      'This sentence continues to the next page without ending lower starts here.',
    );
    expect(out.paragraphCount).toBe(1);
    const broke = assembleIntelligentPdfText([
      frag('End of page one.', { line: 0, para: 0, page: 1 }),
      frag('Fresh paragraph.', { line: 0, para: 1, page: 2 }),
    ]);
    expect(broke.paragraphCount).toBe(2);
  });

  it('inserts paragraph breaks around section headings even when data-pdf-para is flattened to 0', () => {
    const out = assembleIntelligentPdfText([
      frag('average and the minimum time is less than 1% in all parsing functions. The non-parsing', {
        line: 0,
        para: 0,
        x: 72,
        y: 120,
        w: 360,
        fs: 10,
      }),
      frag('file reading function has more variation (about 20%), but it is also significantly faster.', {
        line: 1,
        para: 0,
        x: 72,
        y: 132,
        w: 340,
        fs: 10,
      }),
      frag('6.2', { line: 2, para: 0, x: 72, y: 158, w: 18, fs: 11.5, bold: true }),
      frag('|', { line: 3, para: 0, x: 96, y: 158, w: 4, fs: 11.5 }),
      frag('Benchmarking Method', { line: 4, para: 0, x: 106, y: 158, w: 130, fs: 11.5, bold: true }),
      frag('Zone files are used to persist zone data to disk. While zone files can be copied by means of a file transfer protocol,', {
        line: 5,
        para: 0,
        x: 72,
        y: 178,
        w: 410,
        fs: 10,
      }),
    ]);
    expect(out.paragraphCount).toBe(3);
    expect(out.cleanText).toBe(
      'average and the minimum time is less than 1% in all parsing functions. The non-parsing file reading function has more variation (about 20%), but it is also significantly faster.\n\n' +
        '6.2 | Benchmarking Method\n\n' +
        'Zone files are used to persist zone data to disk. While zone files can be copied by means of a file transfer protocol,',
    );
    expect(out.cleanHtml).toContain('<p><strong>6.2</strong> | <strong>Benchmarking Method</strong></p>');
    expect(out.cleanHtml.match(/<p>/g)?.length).toBe(3);
  });

  it('detects indented new paragraphs and list item breaks from geometry', () => {
    const out = assembleIntelligentPdfText([
      frag('First sentence ends here.', { line: 0, para: 0, x: 72, y: 100, w: 140, fs: 10 }),
      frag('Indented second paragraph starts here.', { line: 1, para: 0, x: 84, y: 112, w: 180, fs: 10 }),
      frag('• First bullet item', { line: 2, para: 0, x: 72, y: 124, w: 100, fs: 10 }),
      frag('• Second bullet item', { line: 3, para: 0, x: 72, y: 136, w: 110, fs: 10 }),
    ]);
    expect(out.paragraphCount).toBe(4);
    expect(out.cleanText).toBe(
      'First sentence ends here.\n\nIndented second paragraph starts here.\n\n• First bullet item\n\n• Second bullet item',
    );
  });

  it('formats quotes with single page, contiguous range and gaps; strips .pdf', () => {
    const q1 = assembleIntelligentPdfText([frag('Quoted words', { page: 3 })], 'RFC 9457.pdf');
    expect(q1.quotedText).toBe('“Quoted words” (RFC 9457, p. 3)');
    const q2 = assembleIntelligentPdfText([frag('A', { page: 2 }), frag('B', { page: 3 })], 'Doc');
    expect(q2.quotedText).toContain('(Doc, pp. 2–3)');
    const q3 = assembleIntelligentPdfText([frag('A', { page: 3 }), frag('B', { page: 5 })], 'Doc');
    expect(q3.quotedText).toContain('(Doc, pp. 3, 5)');
    expect(assembleIntelligentPdfText([frag('A')]).quotedText).toBe('“A” (p. 1)');
    expect(formatPdfPageRef([1, 2, 3, 5])).toBe('pp. 1–3, 5');
  });
});

describe('documentKey for PDFs', () => {
  function pdf(text: string, spansOnly = false): PdfDocumentIR {
    const page = {
      pageNumber: 1,
      widthPt: 612,
      heightPt: 792,
      textSpans: [{ text, xPt: 0, yPt: 0, fontSizePt: 10 }],
      blocks: spansOnly ? [] : [{ kind: 'paragraph', children: [{ kind: 'text', text }] }],
    } as unknown as PdfPage;
    return {
      kind: 'pdf',
      format: 'pdf',
      metadata: {},
      pages: [page],
    } as unknown as PdfDocumentIR;
  }

  it('is unique per PDF and stable for the same PDF', () => {
    expect(computeDocumentKey(pdf('Alpha'), 'a.pdf')).toBe(computeDocumentKey(pdf('Alpha'), 'a.pdf'));
    expect(computeDocumentKey(pdf('Alpha'), 'a.pdf')).not.toBe(computeDocumentKey(pdf('Beta'), 'a.pdf'));
    expect(computeDocumentKey(pdf('Alpha', true), 'a.pdf')).not.toBe(computeDocumentKey(pdf('Beta', true), 'a.pdf'));
  });
});

// ---------------------------------------------------------------------------
// Minimal fake DOM (the viewer's vitest environment is `node`).
// ---------------------------------------------------------------------------

class FakeText {
  parentNode: FakeSpan | null = null;
  constructor(public textContent: string) {}
  get firstChild(): null {
    return null;
  }
  get lastChild(): null {
    return null;
  }
}

class FakeSpan {
  readonly firstChild: FakeText;
  constructor(
    readonly attrs: Record<string, string>,
    text: string,
    readonly rect = { left: 0, top: 0, width: 0, height: 0 },
  ) {
    this.firstChild = new FakeText(text);
    this.firstChild.parentNode = this;
  }
  get lastChild(): FakeText {
    return this.firstChild;
  }
  get textContent(): string {
    return this.firstChild.textContent;
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  closest(selector: string): FakeSpan | null {
    return selector === '.odv-pdf-span' ? this : null;
  }
  contains(node: unknown): boolean {
    return node === this || node === this.firstChild;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  get ownerDocument() {
    return {
      createRange: () => new FakeRange(),
    };
  }
}

class FakeRange {
  startContainer: unknown;
  startOffset = 0;
  endContainer: unknown;
  endOffset = 0;
  setStart(node: unknown, offset: number) {
    this.startContainer = node;
    this.startOffset = offset;
  }
  setEnd(node: unknown, offset: number) {
    this.endContainer = node;
    this.endOffset = offset;
  }
  constructor(private readonly spans: FakeSpan[] = []) {}
  intersectsNode(node: FakeSpan): boolean {
    const a = this.spans.findIndex((s) => s.contains(this.startContainer));
    const b = this.spans.findIndex((s) => s.contains(this.endContainer));
    const i = this.spans.indexOf(node);
    return i >= Math.min(a, b) && i <= Math.max(a, b);
  }
}

class FakeStage {
  constructor(readonly spans: FakeSpan[]) {}
  contains(node: unknown): boolean {
    return this.spans.some((s) => s.contains(node));
  }
  querySelectorAll(): FakeSpan[] {
    return this.spans;
  }
}

class FakeSelection {
  range: FakeRange | null = null;
  constructor(private readonly spans: FakeSpan[] = []) {}
  get rangeCount(): number {
    return this.range === null ? 0 : 1;
  }
  get isCollapsed(): boolean {
    return this.range === null;
  }
  get anchorNode() {
    return this.range?.startContainer ?? null;
  }
  get focusNode() {
    return this.range?.endContainer ?? null;
  }
  getRangeAt(): FakeRange {
    return this.range as FakeRange;
  }
  removeAllRanges() {
    this.range = null;
  }
  addRange(range: FakeRange) {
    const r = new FakeRange(this.spans);
    r.setStart(range.startContainer, range.startOffset);
    r.setEnd(range.endContainer, range.endOffset);
    this.range = r;
  }
  select(startSpan: FakeSpan, startOffset: number, endSpan: FakeSpan, endOffset: number) {
    const r = new FakeRange(this.spans);
    r.setStart(startSpan.firstChild, startOffset);
    r.setEnd(endSpan.firstChild, endOffset);
    this.range = r;
  }
}

function attrs(over: Record<string, string>): Record<string, string> {
  return { 'data-pdf-page': '1', 'data-pdf-col': '0', 'data-pdf-para': '0', 'data-pdf-line': '0', 'data-pdf-x': '0', 'data-pdf-y': '0', 'data-pdf-w': '50', 'data-pdf-fs': '10', ...over };
}

describe('DOM selection extraction', () => {
  it('slices partial start and end offsets across spans', () => {
    const s1 = new FakeSpan(attrs({ 'data-pdf-x': '0', 'data-pdf-w': '50' }), 'Alpha beta');
    const s2 = new FakeSpan(attrs({ 'data-pdf-x': '60', 'data-pdf-w': '50' }), 'gamma delta');
    const s3 = new FakeSpan(attrs({ 'data-pdf-line': '1', 'data-pdf-y': '12' }), 'epsilon');
    const spans = [s1, s2, s3];
    const stage = new FakeStage(spans);
    const sel = new FakeSelection(spans);
    sel.select(s1, 6, s3, 3);
    const out = extractIntelligentPdfSelection(stage as unknown as HTMLElement, sel as unknown as Selection, 'T.pdf');
    expect(out?.cleanText).toBe('beta gamma delta eps');
    expect(out?.quotedText).toBe('“beta gamma delta eps” (T, p. 1)');
  });

  it('returns null for collapsed selections or selections outside the stage', () => {
    const s1 = new FakeSpan(attrs({}), 'text');
    const stage = new FakeStage([s1]);
    expect(extractIntelligentPdfSelection(stage as unknown as HTMLElement, new FakeSelection() as unknown as Selection)).toBeNull();
    expect(extractIntelligentPdfSelection(stage as unknown as HTMLElement, null)).toBeNull();
  });

  it('falls back to bounding rects when data-pdf attributes are missing', () => {
    const s1 = new FakeSpan({}, 'One', { left: 0, top: 0, width: 20, height: 10 });
    const s2 = new FakeSpan({}, 'two', { left: 30, top: 0, width: 20, height: 10 });
    const s3 = new FakeSpan({}, 'three', { left: 0, top: 12, width: 25, height: 10 });
    const spans = [s1, s2, s3];
    const sel = new FakeSelection(spans);
    sel.select(s1, 0, s3, 5);
    const out = extractIntelligentPdfSelection(new FakeStage(spans) as unknown as HTMLElement, sel as unknown as Selection);
    expect(out?.cleanText).toBe('One two three');
    expect(out?.rawLinesText).toBe('One two\nthree');
  });

  it('expands to the whole visual paragraph', () => {
    const a = new FakeSpan(attrs({ 'data-pdf-para': '0' }), 'Para zero');
    const b = new FakeSpan(attrs({ 'data-pdf-para': '1', 'data-pdf-line': '1' }), 'First of one');
    const c = new FakeSpan(attrs({ 'data-pdf-para': '1', 'data-pdf-line': '2' }), 'Last of one');
    const d = new FakeSpan(attrs({ 'data-pdf-para': '2', 'data-pdf-line': '3' }), 'Para two');
    const spans = [a, b, c, d];
    const sel = new FakeSelection(spans);
    const ok = expandPdfSelectionToParagraph(new FakeStage(spans) as unknown as HTMLElement, b as unknown as Element, sel as unknown as Selection);
    expect(ok).toBe(true);
    const out = extractIntelligentPdfSelection(new FakeStage(spans) as unknown as HTMLElement, sel as unknown as Selection);
    expect(out?.cleanText).toBe('First of one Last of one');
  });

  it('expands a double-click word across touching kerning-split spans only', () => {
    const a = new FakeSpan(attrs({ 'data-pdf-x': '0', 'data-pdf-w': '20' }), 'Inter');
    const b = new FakeSpan(attrs({ 'data-pdf-x': '20.2', 'data-pdf-w': '30' }), 'national');
    const c = new FakeSpan(attrs({ 'data-pdf-x': '60', 'data-pdf-w': '20' }), 'law');
    const spans = [a, b, c];
    const stage = new FakeStage(spans) as unknown as HTMLElement;
    const sel = new FakeSelection(spans);
    sel.select(b, 0, b, 8);
    expect(expandPdfSelectionToWord(stage, b as unknown as Element, sel as unknown as Selection)).toBe(true);
    expect(extractIntelligentPdfSelection(stage, sel as unknown as Selection)?.cleanText).toBe('International');
    const lone = new FakeSelection(spans);
    lone.select(c, 0, c, 3);
    expect(expandPdfSelectionToWord(stage, c as unknown as Element, lone as unknown as Selection)).toBe(false);
  });
});
