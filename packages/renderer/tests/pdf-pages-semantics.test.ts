import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  parsePdf,
  type PdfDocumentIR,
  type PdfPageSemanticBlock,
  type PdfTextSpan,
} from '@office-document-viewer/core';
import { describe, expect, it } from 'vitest';
import { getBaseStylesheet } from '../src/css.js';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';
import { resolveSentinelTopAnchor } from '../src/pdfSelectionStability.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

// ---------------------------------------------------------------------------
// Minimal HTML walker (the renderer emits well-formed, attribute-quoted markup)
// ---------------------------------------------------------------------------

interface El {
  readonly tag: string;
  readonly attrs: string;
  readonly parent: El | null;
  readonly children: El[];
}

const VOID = new Set(['img', 'br', 'input', 'hr', 'meta', 'link', 'source']);

function parseHtml(html: string): El {
  const root: El = { tag: '#root', attrs: '', parent: null, children: [] };
  let cur = root;
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g)) {
    const [, closing, tag, attrs, selfClose] = m;
    const name = tag!.toLowerCase();
    if (closing === '/') {
      let probe: El | null = cur;
      while (probe !== null && probe.tag !== name) probe = probe.parent;
      if (probe !== null && probe.parent !== null) cur = probe.parent;
      continue;
    }
    const el: El = { tag: name, attrs: attrs ?? '', parent: cur, children: [] };
    cur.children.push(el);
    if (selfClose !== '/' && !VOID.has(name)) cur = el;
  }
  return root;
}

function walk(el: El, visit: (e: El) => void): void {
  for (const c of el.children) {
    visit(c);
    walk(c, visit);
  }
}

function attr(el: El, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(el.attrs);
  return m?.[1];
}

function cssPt(el: El, prop: 'left' | 'top' | 'width' | 'height'): number {
  const style = attr(el, 'style') ?? '';
  const m = new RegExp(`(?:^|[;\\s])${prop}:\\s*(-?[\\d.e+-]+)pt`).exec(style);
  return m === null ? Number.NaN : Number(m[1]);
}

function hasClass(el: El, cls: string): boolean {
  return (attr(el, 'class') ?? '').split(/\s+/).includes(cls);
}

/** Absolute page-space `(left, top)` of an element: the sum of `left` / `top` over its positioned ancestors. */
function absolutePos(el: El): { left: number; top: number } {
  let left = 0;
  let top = 0;
  for (let p: El | null = el; p !== null; p = p.parent) {
    if (hasClass(p, 'odv-pdf-text-layer')) break;
    const l = cssPt(p, 'left');
    const t = cssPt(p, 'top');
    if (Number.isFinite(l)) left += l;
    if (Number.isFinite(t)) top += t;
  }
  return { left, top };
}

function spansOf(root: El): El[] {
  const out: El[] = [];
  walk(root, (e) => {
    if (e.tag === 'span' && hasClass(e, 'odv-pdf-span')) out.push(e);
  });
  return out;
}

function wrappersOf(root: El): El[] {
  const out: El[] = [];
  walk(root, (e) => {
    if (hasClass(e, 'odv-pdf-sem-block') || hasClass(e, 'odv-pdf-sem-list') || hasClass(e, 'odv-pdf-sem-item')) {
      out.push(e);
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function loadPdf(name: string): PdfDocumentIR {
  return parsePdf(new Uint8Array(readFileSync(resolve(TEST_DOCS, name)))) as PdfDocumentIR;
}

function renderHtml(doc: PdfDocumentIR): string {
  return renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map());
}

function stripSemantics(doc: PdfDocumentIR): PdfDocumentIR {
  return {
    ...doc,
    pages: doc.pages.map((p) => {
      const { pageSemantics: _s, artifactSpanIndices: _a, ...rest } = p;
      return rest as typeof p;
    }),
  };
}

function span(text: string, xPt: number, yPt: number, extra: Partial<PdfTextSpan> = {}): PdfTextSpan {
  return { text, xPt, yPt, fontSizePt: 10, widthPt: 60, ...extra };
}

function syntheticDoc(
  spans: readonly PdfTextSpan[],
  pageSemantics: readonly PdfPageSemanticBlock[] | undefined,
  artifactSpanIndices?: readonly number[],
  naturalOrder = false,
): PdfDocumentIR {
  const box = { x0: 0, y0: 0, x1: 612, y1: 792 };
  return {
    kind: 'pdf',
    format: 'pdf',
    pdfVersion: '1.7',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    pages: [
      {
        pageNumber: 1,
        widthPt: 612,
        heightPt: 792,
        mediaBox: box,
        cropBox: box,
        rotateDeg: 0,
        userUnit: 1,
        textSpans: [...spans],
        paths: [],
        images: [],
        annotations: [],
        blocks: [],
        ...(pageSemantics !== undefined ? { pageSemantics } : {}),
        ...(artifactSpanIndices !== undefined ? { artifactSpanIndices } : {}),
        ...(naturalOrder ? { spanOrder: spans.map((_, i) => i) } : {}),
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Real PDF: structure + zero visual change
// ---------------------------------------------------------------------------

describe('PDF Pages mode semantics (rfc9457-problem-details.pdf)', () => {
  const doc = loadPdf('rfc9457-problem-details.pdf');
  const html = renderHtml(doc);
  const root = parseHtml(html);

  it('populates artifactSpanIndices and pageSemantics from inference with valid indices', () => {
    const withSemantics = doc.pages.filter((p) => (p.pageSemantics?.length ?? 0) > 0);
    expect(withSemantics.length).toBeGreaterThan(0);
    expect(doc.pages.some((p) => (p.artifactSpanIndices?.length ?? 0) > 0)).toBe(true);
    for (const p of doc.pages) {
      for (const idx of p.artifactSpanIndices ?? []) {
        expect(Number.isInteger(idx) && idx >= 0 && idx < p.textSpans.length).toBe(true);
      }
      for (const block of p.pageSemantics ?? []) {
        expect(block.bbox.x1).toBeGreaterThan(block.bbox.x0);
        expect(block.bbox.y1).toBeGreaterThan(block.bbox.y0);
        expect(block.spanIndices.length).toBeGreaterThan(0);
        for (const idx of block.spanIndices) {
          expect(idx >= 0 && idx < p.textSpans.length).toBe(true);
        }
      }
    }
  });

  it('emits real h*, p and ul/ol > li wrappers carrying provenance', () => {
    const tags = new Set<string>();
    walk(root, (e) => {
      if (hasClass(e, 'odv-pdf-sem-block') || hasClass(e, 'odv-pdf-sem-list') || hasClass(e, 'odv-pdf-sem-item')) {
        tags.add(e.tag);
        expect(['struct-tree', 'inferred']).toContain(attr(e, 'data-a11y-source'));
      }
    });
    expect([...tags].some((t) => /^h[1-6]$/.test(t))).toBe(true);
    expect(tags.has('p')).toBe(true);
    expect(tags.has('li')).toBe(true);
    expect(tags.has('ul') || tags.has('ol')).toBe(true);
    for (const w of wrappersOf(root)) {
      if (w.tag === 'li') expect(w.parent?.tag === 'ul' || w.parent?.tag === 'ol').toBe(true);
      if (w.tag === 'ul' || w.tag === 'ol') expect(attr(w, 'role')).toBe('list');
    }
  });

  it('renders every span exactly once (never duplicated, never dropped)', () => {
    const total = doc.pages.reduce((n, p) => n + p.textSpans.length, 0);
    const spans = spansOf(root);
    expect(spans.length).toBe(total);
    const plainSpans = spansOf(parseHtml(renderHtml(stripSemantics(doc))));
    expect(plainSpans.length).toBe(total);
  });

  it('hides artifact spans from assistive tech but keeps them in the text layer', () => {
    const expected = doc.pages.reduce((n, p) => n + (p.artifactSpanIndices?.length ?? 0), 0);
    const artifacts = spansOf(root).filter((s) => attr(s, 'data-pdf-artifact') === 'true');
    expect(artifacts.length).toBe(expected);
    expect(expected).toBeGreaterThan(0);
    for (const s of artifacts) expect(attr(s, 'aria-hidden')).toBe('true');
    expect(spansOf(root).filter((s) => attr(s, 'aria-hidden') === 'true').length).toBe(expected);
  });

  it('keeps the end-of-content sentinel a direct child of .odv-pdf-text-layer (never inside block wrappers)', () => {
    let sentinels = 0;
    let layers = 0;
    walk(root, (e) => {
      if (hasClass(e, 'odv-pdf-text-layer')) layers += 1;
      if (hasClass(e, 'odv-pdf-end-of-content')) {
        sentinels += 1;
        expect(e.parent !== null && hasClass(e.parent, 'odv-pdf-text-layer')).toBe(true);
      }
    });
    expect(sentinels).toBe(layers);
    expect(layers).toBeGreaterThan(0);
  });

  it('places every span at the identical absolute page position as the unwrapped layout', () => {
    const keyOf = (e: El): string =>
      `${attr(e, 'data-pdf-page')}|${attr(e, 'data-pdf-x')}|${attr(e, 'data-pdf-y')}|${attr(e, 'data-pdf-fs')}|${attr(e, 'data-pdf-w')}`;
    const plain = new Map<string, { left: number; top: number }>();
    walk(parseHtml(renderHtml(stripSemantics(doc))), (e) => {
      if (e.tag === 'span' && hasClass(e, 'odv-pdf-span')) plain.set(keyOf(e), absolutePos(e));
    });
    let wrapped = 0;
    for (const s of spansOf(root)) {
      const key = keyOf(s);
      const expectedPos = plain.get(key);
      expect(expectedPos, key).toBeDefined();
      const actual = absolutePos(s);
      if (s.parent !== null && !hasClass(s.parent, 'odv-pdf-text-layer')) wrapped += 1;
      // Pure double-precision arithmetic: the offsets add back to the original coordinates.
      expect(Math.abs(actual.left - expectedPos!.left)).toBeLessThan(1e-9);
      expect(Math.abs(actual.top - expectedPos!.top)).toBeLessThan(1e-9);
    }
    expect(wrapped).toBeGreaterThan(0);
  });

  it('snaps top-level wrapper origins to the 1/64 px layout grid and keeps child offsets non-negative', () => {
    for (const w of wrappersOf(root)) {
      const left = cssPt(w, 'left');
      const top = cssPt(w, 'top');
      expect(left).toBeGreaterThanOrEqual(0);
      expect(top).toBeGreaterThanOrEqual(0);
      expect(cssPt(w, 'width')).toBeGreaterThan(0);
      expect(cssPt(w, 'height')).toBeGreaterThan(0);
      // pt * 4/3 px * 64 must be an integer.
      const grid = (left * 256) / 3;
      expect(Math.abs(grid - Math.round(grid))).toBeLessThan(1e-6);
      for (const c of w.children) {
        if (c.tag === 'span') {
          expect(cssPt(c, 'left')).toBeGreaterThanOrEqual(-1e-9);
          expect(cssPt(c, 'top')).toBeGreaterThanOrEqual(-1e-9);
        }
      }
    }
  });

  it('ships CSS that resets wrapper box model and restores pointer events on spans only', () => {
    const css = getBaseStylesheet();
    expect(css).toContain('.odv-pdf-sem-block');
    expect(css).toContain('.odv-pdf-sem-list');
    expect(css).toContain('.odv-pdf-sem-item');
    const rule = /\.odv-pdf-sem-block,[\s\S]*?\{([\s\S]*?)\}/.exec(css)?.[1] ?? '';
    for (const decl of ['position: absolute', 'margin: 0', 'padding: 0', 'border: 0', 'list-style: none', 'pointer-events: none']) {
      expect(rule).toContain(decl);
    }
    expect(css).toMatch(/\.odv-pdf-sem-block \.odv-pdf-span[\s\S]*?pointer-events: auto/);
  });
});

// ---------------------------------------------------------------------------
// Synthetic pages: graceful fallback
// ---------------------------------------------------------------------------

describe('PDF Pages mode semantics: fallback behaviour', () => {
  it('renders exactly as before when a page carries no semantics', () => {
    const doc = syntheticDoc([span('Plain', 72, 100)], undefined);
    const html = renderHtml(doc);
    expect(html).not.toContain('odv-pdf-sem');
    expect(html).toContain('left: 72pt');
  });

  it('wraps heading, paragraph, ordered list and footnote with the right elements and claims spans once', () => {
    const spans = [
      span('Title', 72, 80, { fontSizePt: 20 }), //0
      span('Body line one', 72, 120), //1
      span('Body line two', 72, 132), //2
      span('1.', 72, 160, { widthPt: 10 }), //3
      span('first item', 90, 160), //4
      span('2.', 72, 174, { widthPt: 10 }), //5
      span('second item', 90, 174), //6
      span('1 A footnote', 72, 700, { fontSizePt: 8 }), //7
    ];
    const box = (x0: number, y0: number, x1: number, y1: number) => ({ x0, y0, x1, y1 });
    const semantics: PdfPageSemanticBlock[] = [
      { kind: 'heading', level: 2, bbox: box(72, 62, 140, 84), spanIndices: [0], source: 'inferred' },
      { kind: 'paragraph', bbox: box(72, 110, 135, 134), spanIndices: [1, 2], source: 'struct-tree' },
      {
        kind: 'list',
        ordered: true,
        start: 1,
        bbox: box(72, 150, 150, 176),
        spanIndices: [3, 4, 5, 6],
        items: [
          { bbox: box(72, 150, 150, 162), spanIndices: [3, 4] },
          { bbox: box(72, 164, 150, 176), spanIndices: [5, 6] },
        ],
        source: 'inferred',
      },
      { kind: 'footnote', bbox: box(72, 692, 140, 702), spanIndices: [7, 1], source: 'inferred' },
    ];
    const root = parseHtml(renderHtml(syntheticDoc(spans, semantics)));
    const tags: string[] = [];
    walk(root, (e) => {
      if (hasClass(e, 'odv-pdf-sem-block') || hasClass(e, 'odv-pdf-sem-list') || hasClass(e, 'odv-pdf-sem-item')) {
        tags.push(e.tag);
      }
    });
    expect(tags).toEqual(['h2', 'p', 'ol', 'li', 'li', 'aside']);
    const aside = wrappersOf(root).find((w) => w.tag === 'aside')!;
    expect(attr(aside, 'role')).toBe('doc-footnote');
    // Span 1 was already claimed by the paragraph; the footnote only keeps span 7.
    expect(spansOf(aside).length).toBe(1);
    expect(spansOf(root).length).toBe(spans.length);
    const p = wrappersOf(root).find((w) => w.tag === 'p')!;
    expect(attr(p, 'data-a11y-source')).toBe('struct-tree');
    expect(spansOf(p).length).toBe(2);
    const li = wrappersOf(root).filter((w) => w.tag === 'li');
    expect(li.map((l) => spansOf(l).length)).toEqual([2, 2]);
    // li offsets are relative to the list, spans relative to the li.
    const ol = wrappersOf(root).find((w) => w.tag === 'ol')!;
    expect(cssPt(li[0]!, 'left')).toBeLessThan(1e-6);
    expect(cssPt(li[1]!, 'top')).toBeGreaterThan(10);
    expect(cssPt(ol, 'width')).toBeGreaterThan(70);
  });

  it('splits a paragraph that runs across two columns into per-column wrappers', () => {
    const spans = [
      span('Column one line A', 72, 600, { widthPt: 200 }),
      span('Column one line B', 72, 612, { widthPt: 200 }),
      span('Column two line A', 330, 100, { widthPt: 200 }),
      span('Column two line B', 330, 112, { widthPt: 200 }),
    ];
    const semantics: PdfPageSemanticBlock[] = [
      {
        kind: 'paragraph',
        // A whole-page-sized bbox must never be used.
        bbox: { x0: 72, y0: 90, x1: 540, y1: 620 },
        spanIndices: [0, 1, 2, 3],
        source: 'inferred',
      },
    ];
    // Natural reading order (upward Y-jump) and the geometric fallback order (no jump, only a horizontal gap).
    for (const natural of [true, false]) {
      const root = parseHtml(renderHtml(syntheticDoc(spans, semantics, undefined, natural)));
      const paragraphs = wrappersOf(root).filter((w) => w.tag === 'p');
      expect(paragraphs.length, `natural=${natural}`).toBe(2);
      expect(spansOf(root).length).toBe(4);
      for (const p of paragraphs) {
        expect(cssPt(p, 'width')).toBeLessThan(260);
        expect(cssPt(p, 'height')).toBeLessThan(60);
      }
    }
  });

  it('skips degenerate bboxes by falling back to span geometry and skips blocks without visible spans', () => {
    const spans = [span('Only line', 72, 100), span('Rotated', 20, 400, { rotationDeg: 90 })];
    const semantics: PdfPageSemanticBlock[] = [
      { kind: 'paragraph', bbox: { x0: 10, y0: 10, x1: 10, y1: 10 }, spanIndices: [0], source: 'inferred' },
      { kind: 'heading', level: 1, bbox: { x0: 0, y0: 0, x1: 50, y1: 50 }, spanIndices: [1, 99], source: 'inferred' },
      { kind: 'paragraph', bbox: { x0: 0, y0: 0, x1: 50, y1: 50 }, spanIndices: [], source: 'inferred' },
    ];
    const html = renderHtml(syntheticDoc(spans, semantics));
    const root = parseHtml(html);
    const wrappers = wrappersOf(root);
    expect(wrappers.map((w) => w.tag)).toEqual(['p']);
    expect(cssPt(wrappers[0]!, 'width')).toBeGreaterThan(0);
    expect(cssPt(wrappers[0]!, 'height')).toBeGreaterThan(0);
    // The rotated span is never wrapped; it stays in the rotated layer.
    expect(html).toMatch(/<div class="odv-pdf-rotated-layer">\s*<span class="odv-pdf-span odv-pdf-span-rotated"/);
    expect(spansOf(root).length).toBe(2);
  });

  it('marks unwrapped artifact spans aria-hidden without changing their position', () => {
    const spans = [span('Running header', 72, 40), span('Body', 72, 200), span('7', 300, 760, { widthPt: 6 })];
    const html = renderHtml(syntheticDoc(spans, [], [0, 2]));
    const root = parseHtml(html);
    const hidden = spansOf(root).filter((s) => attr(s, 'aria-hidden') === 'true');
    expect(hidden.length).toBe(2);
    for (const s of hidden) expect(attr(s, 'data-pdf-artifact')).toBe('true');
    expect(html).toContain('left: 72pt');
    expect(html).not.toContain('odv-pdf-sem');
  });

  it('keeps list continuation across a column break as separate <ol start> runs', () => {
    const spans = [
      span('1. one', 72, 600, { widthPt: 100 }),
      span('2. two', 72, 620, { widthPt: 100 }),
      span('3. three', 330, 100, { widthPt: 100 }),
    ];
    const b = (x0: number, y0: number, x1: number, y1: number) => ({ x0, y0, x1, y1 });
    const semantics: PdfPageSemanticBlock[] = [
      {
        kind: 'list',
        ordered: true,
        start: 1,
        bbox: b(72, 90, 440, 630),
        spanIndices: [0, 1, 2],
        items: [
          { bbox: b(72, 590, 172, 602), spanIndices: [0] },
          { bbox: b(72, 610, 172, 622), spanIndices: [1] },
          { bbox: b(330, 90, 430, 102), spanIndices: [2] },
        ],
        source: 'inferred',
      },
    ];
    const root = parseHtml(renderHtml(syntheticDoc(spans, semantics, undefined, true)));
    const lists = wrappersOf(root).filter((w) => w.tag === 'ol');
    expect(lists.length).toBe(2);
    expect(attr(lists[0]!, 'start')).toBeUndefined();
    expect(attr(lists[1]!, 'start')).toBe('3');
    expect(spansOf(root).length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Drag-selection sentinel
// ---------------------------------------------------------------------------

describe('resolveSentinelTopAnchor', () => {
  const node = (parentNode: unknown): Node => ({ parentNode }) as unknown as Node;

  it('returns the anchor itself when it is a direct child of the layer', () => {
    const layer = node(null);
    const a = node(layer);
    expect(resolveSentinelTopAnchor(layer, a)).toBe(a);
  });

  it('climbs out of <p>/<li>/<ul> wrappers to the direct child of the layer', () => {
    const layer = node(null);
    const ul = node(layer);
    const li = node(ul);
    const spanNode = node(li);
    expect(resolveSentinelTopAnchor(layer, spanNode)).toBe(ul);
  });

  it('returns null for nodes outside the layer', () => {
    const layer = node(null);
    const stray = node(node(null));
    expect(resolveSentinelTopAnchor(layer, stray)).toBeNull();
  });
});
