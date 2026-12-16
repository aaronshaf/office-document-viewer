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

// ---------------------------------------------------------------------------
// Phase 2: ARIA table grids + positioned role="math" landmarks
// ---------------------------------------------------------------------------

/** Minimal valid one-page PDF (Helvetica + Helvetica-Bold) around a raw content stream. */
function buildPdf(content: string): Uint8Array {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

function pdfText(s: string, x: number, y: number, font: 'F1' | 'F2' = 'F1', size = 11): string {
  return `BT /${font} ${size} Tf ${x} ${y} Td (${s}) Tj ET\n`;
}

function parseSynthetic(content: string): PdfDocumentIR {
  return parsePdf(buildPdf(content)) as PdfDocumentIR;
}

function rulingGridContent(): string {
  const xs = [100, 220, 340, 460];
  const ys = [600, 570, 540, 510];
  let g = '0.8 w\n';
  for (const y of ys) g += `${xs[0]} ${y} m ${xs[3]} ${y} l S\n`;
  for (const x of xs) g += `${x} ${ys[0]} m ${x} ${ys[3]} l S\n`;
  const rows = [
    ['Name', 'Type', 'Value'],
    ['alpha', 'int', '10'],
    ['beta', 'text', '20'],
  ];
  rows.forEach((r, ri) =>
    r.forEach((c, ci) => {
      g += pdfText(c, xs[ci]! + 8, ys[ri]! - 20, ri === 0 ? 'F2' : 'F1');
    }),
  );
  return g + pdfText('Intro paragraph line before the table, plain prose here.', 100, 700);
}

function mathContent(): string {
  return (
    pdfText('Some intro prose line that is plain text and long enough.', 72, 700, 'F1', 12) +
    pdfText('x', 200, 500, 'F1', 12) +
    pdfText('2', 207, 506, 'F1', 8) +
    pdfText('+', 220, 500, 'F1', 12) +
    pdfText('y', 235, 500, 'F1', 12) +
    pdfText('2', 242, 506, 'F1', 8) +
    pdfText('=', 258, 500, 'F1', 12) +
    pdfText('z', 275, 500, 'F1', 12) +
    pdfText('2', 282, 506, 'F1', 8) +
    pdfText('Closing prose line after the equation, also plain text.', 72, 450, 'F1', 12)
  );
}

const TABLE_ROLES = new Set(['table', 'row', 'columnheader', 'rowheader', 'cell']);

function tablesOf(root: El): El[] {
  const out: El[] = [];
  walk(root, (e) => {
    if (hasClass(e, 'odv-pdf-sem-table')) out.push(e);
  });
  return out;
}

function onGrid(valuePt: number): boolean {
  const grid = (valuePt * 256) / 3;
  return Math.abs(grid - Math.round(grid)) < 1e-6;
}

function semTableCell(
  bbox: readonly [number, number, number, number],
  spanIndices: readonly number[],
  rowIndex: number,
  colIndex: number,
  extra: { isHeader?: boolean; scope?: 'col' | 'row'; colSpan?: number; rowSpan?: number } = {},
) {
  return {
    bbox: { x0: bbox[0], y0: bbox[1], x1: bbox[2], y1: bbox[3] },
    spanIndices,
    isHeader: extra.isHeader === true,
    ...(extra.scope !== undefined ? { scope: extra.scope } : {}),
    rowIndex,
    colIndex,
    ...(extra.colSpan !== undefined ? { colSpan: extra.colSpan } : {}),
    ...(extra.rowSpan !== undefined ? { rowSpan: extra.rowSpan } : {}),
  };
}

describe('PDF Pages mode semantics Phase 2: tables on real PDFs (arxiv-2411-12035-dns-parsing.pdf)', () => {
  const doc = loadPdf('arxiv-2411-12035-dns-parsing.pdf');
  const root = parseHtml(renderHtml(doc));
  const tables = tablesOf(root);

  it('only ever emits kind "table" past the gate: >= 2 rows x 2 cols, valid non-overlapping cells, real spans', () => {
    const blocks = doc.pages.flatMap((p) => (p.pageSemantics ?? []).filter((b) => b.kind === 'table'));
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) {
      expect(b.rowCount ?? 0).toBeGreaterThanOrEqual(2);
      expect(b.colCount ?? 0).toBeGreaterThanOrEqual(2);
      expect(['struct-tree', 'inferred']).toContain(b.source);
      const cells = (b.rows ?? []).flatMap((r) => r.cells);
      expect(cells.length).toBeGreaterThanOrEqual(4);
      for (let i = 0; i < cells.length; i++) {
        expect(cells[i]!.bbox.x1).toBeGreaterThan(cells[i]!.bbox.x0);
        expect(cells[i]!.bbox.y1).toBeGreaterThan(cells[i]!.bbox.y0);
        for (let j = i + 1; j < cells.length; j++) {
          const a = cells[i]!.bbox;
          const c = cells[j]!.bbox;
          const w = Math.min(a.x1, c.x1) - Math.max(a.x0, c.x0);
          const h = Math.min(a.y1, c.y1) - Math.max(a.y0, c.y0);
          expect(w > 0.75 && h > 0.75).toBe(false);
        }
      }
      const owners = new Map<number, number>();
      for (const cell of cells) for (const idx of cell.spanIndices) owners.set(idx, (owners.get(idx) ?? 0) + 1);
      for (const n of owners.values()) expect(n).toBe(1);
    }
  });

  it('renders div[role=table] > div[role=row] > div[role=cell|columnheader|rowheader] with counts and indices', () => {
    expect(tables.length).toBeGreaterThan(0);
    let headers = 0;
    for (const t of tables) {
      expect(t.tag).toBe('div');
      expect(attr(t, 'role')).toBe('table');
      expect(Number(attr(t, 'aria-rowcount'))).toBeGreaterThanOrEqual(2);
      expect(Number(attr(t, 'aria-colcount'))).toBeGreaterThanOrEqual(2);
      expect(['struct-tree', 'inferred']).toContain(attr(t, 'data-a11y-source'));
      expect(t.children.length).toBeGreaterThanOrEqual(2);
      for (const row of t.children) {
        expect(hasClass(row, 'odv-pdf-sem-row')).toBe(true);
        expect(attr(row, 'role')).toBe('row');
        expect(Number(attr(row, 'aria-rowindex'))).toBeGreaterThanOrEqual(1);
        expect(row.children.length).toBeGreaterThan(0);
        for (const cell of row.children) {
          expect(hasClass(cell, 'odv-pdf-sem-cell')).toBe(true);
          expect(['cell', 'columnheader', 'rowheader']).toContain(attr(cell, 'role'));
          if (attr(cell, 'role') !== 'cell') headers += 1;
          expect(Number(attr(cell, 'aria-colindex'))).toBeGreaterThanOrEqual(1);
          expect(Number(attr(cell, 'aria-colindex'))).toBeLessThanOrEqual(Number(attr(t, 'aria-colcount')));
        }
      }
    }
    expect(headers).toBeGreaterThan(0);
  });

  it('never uses display: table / contents and never emits zero-size table boxes', () => {
    const css = getBaseStylesheet();
    expect(css).not.toMatch(/\.odv-pdf-sem-(table|row|cell)[^{]*\{[^}]*display:\s*(table|contents|table-)/);
    walk(root, (e) => {
      if (hasClass(e, 'odv-pdf-sem-table') || hasClass(e, 'odv-pdf-sem-row') || hasClass(e, 'odv-pdf-sem-cell')) {
        expect(cssPt(e, 'width')).toBeGreaterThan(0);
        expect(cssPt(e, 'height')).toBeGreaterThan(0);
        expect(attr(e, 'style') ?? '').not.toMatch(/display\s*:/);
      }
    });
  });

  it('keeps every span exactly once and at the identical absolute position as the unwrapped layout', () => {
    const total = doc.pages.reduce((n, p) => n + p.textSpans.length, 0);
    expect(spansOf(root).length).toBe(total);
    const keyOf = (e: El): string =>
      `${attr(e, 'data-pdf-page')}|${attr(e, 'data-pdf-x')}|${attr(e, 'data-pdf-y')}|${attr(e, 'data-pdf-fs')}|${attr(e, 'data-pdf-w')}`;
    const plain = new Map<string, { left: number; top: number }>();
    walk(parseHtml(renderHtml(stripSemantics(doc))), (e) => {
      if (e.tag === 'span' && hasClass(e, 'odv-pdf-span')) plain.set(keyOf(e), absolutePos(e));
    });
    let inCells = 0;
    for (const t of tables) {
      for (const s of spansOf(t)) {
        inCells += 1;
        expect(s.parent !== null && hasClass(s.parent, 'odv-pdf-sem-cell')).toBe(true);
        const expected = plain.get(keyOf(s));
        expect(expected).toBeDefined();
        const actual = absolutePos(s);
        expect(Math.abs(actual.left - expected!.left)).toBeLessThan(1e-9);
        expect(Math.abs(actual.top - expected!.top)).toBeLessThan(1e-9);
        expect(cssPt(s, 'left')).toBeGreaterThanOrEqual(-1e-9);
        expect(cssPt(s, 'top')).toBeGreaterThanOrEqual(-1e-9);
      }
    }
    expect(inCells).toBeGreaterThan(10);
  });

  it('snaps table, row and cell origins to the 1/64 px grid with non-negative nested offsets', () => {
    for (const t of tables) {
      expect(onGrid(cssPt(t, 'left'))).toBe(true);
      expect(onGrid(cssPt(t, 'top'))).toBe(true);
      for (const row of t.children) {
        expect(cssPt(row, 'left')).toBeGreaterThanOrEqual(-1e-9);
        expect(cssPt(row, 'top')).toBeGreaterThanOrEqual(-1e-9);
        expect(onGrid(cssPt(row, 'left'))).toBe(true);
        expect(onGrid(cssPt(row, 'top'))).toBe(true);
        for (const cell of row.children) {
          expect(cssPt(cell, 'left')).toBeGreaterThanOrEqual(-1e-9);
          expect(cssPt(cell, 'top')).toBeGreaterThanOrEqual(-1e-9);
          expect(onGrid(cssPt(cell, 'left'))).toBe(true);
          expect(onGrid(cssPt(cell, 'top'))).toBe(true);
        }
      }
    }
  });

  it('keeps the end-of-content sentinel a direct child of the text layer, outside every table', () => {
    let sentinels = 0;
    walk(root, (e) => {
      if (hasClass(e, 'odv-pdf-end-of-content')) {
        sentinels += 1;
        expect(e.parent !== null && hasClass(e.parent, 'odv-pdf-text-layer')).toBe(true);
        for (let p: El | null = e; p !== null; p = p.parent) expect(hasClass(p, 'odv-pdf-sem-table')).toBe(false);
      }
    });
    expect(sentinels).toBeGreaterThan(0);
  });

  it('marks no table role outside the supported set (no stray ARIA)', () => {
    walk(root, (e) => {
      if (hasClass(e, 'odv-pdf-sem-table') || hasClass(e, 'odv-pdf-sem-row') || hasClass(e, 'odv-pdf-sem-cell')) {
        expect(TABLE_ROLES.has(attr(e, 'role') ?? '')).toBe(true);
      }
    });
  });
});

describe('PDF Pages mode semantics Phase 2: high-precision table gate (parsePdf)', () => {
  it('does not wrap ordinary two-column prose in a table', () => {
    const lines: string[] = [];
    for (let i = 0; i < 12; i++) {
      const y = 700 - i * 14;
      lines.push(pdfText(`Left column prose sentence number ${i} runs along the page`, 72, y, 'F1', 10));
      lines.push(pdfText(`Right column prose sentence number ${i} runs along the page`, 320, y, 'F1', 10));
    }
    const doc = parseSynthetic(lines.join(''));
    const blocks = doc.pages[0]!.pageSemantics ?? [];
    expect(blocks.some((b) => b.kind === 'table')).toBe(false);
    const html = renderHtml(doc);
    expect(html).not.toContain('role="table"');
    expect(spansOf(parseHtml(html)).length).toBe(doc.pages[0]!.textSpans.length);
  });

  it('wraps a ruled 3 x 3 grid with a header row as a table with exact cell mapping', () => {
    const doc = parseSynthetic(rulingGridContent());
    const tableBlocks = (doc.pages[0]!.pageSemantics ?? []).filter((b) => b.kind === 'table');
    expect(tableBlocks.length).toBe(1);
    const block = tableBlocks[0]!;
    expect(block.rowCount).toBe(3);
    expect(block.colCount).toBe(3);
    expect(block.rows![0]!.isHeaderRow).toBe(true);
    expect(block.rows![0]!.cells.every((c) => c.isHeader)).toBe(true);
    expect(block.rows!.flatMap((r) => r.cells).map((c) => c.spanIndices.length)).toEqual(Array(9).fill(1));

    const root = parseHtml(renderHtml(doc));
    const [table] = tablesOf(root);
    expect(table).toBeDefined();
    expect(attr(table!, 'aria-rowcount')).toBe('3');
    expect(attr(table!, 'aria-colcount')).toBe('3');
    const roles = table!.children.map((r) => r.children.map((c) => attr(c, 'role')));
    expect(roles[0]).toEqual(['columnheader', 'columnheader', 'columnheader']);
    expect(roles[1]).toEqual(['cell', 'cell', 'cell']);
    expect(table!.children.map((r) => attr(r, 'aria-rowindex'))).toEqual(['1', '2', '3']);
    expect(table!.children[2]!.children.map((c) => attr(c, 'aria-colindex'))).toEqual(['1', '2', '3']);
    // The intro paragraph stays a plain paragraph wrapper outside the table.
    expect(spansOf(root).length).toBe(doc.pages[0]!.textSpans.length);
    expect(spansOf(table!).length).toBe(9);
  });
});

describe('PDF Pages mode semantics Phase 2: table rendering (synthetic IR)', () => {
  const spans = [
    span('Region', 100, 120, { fontSizePt: 10, widthPt: 60 }), //0 header spanning 2 rows (rowSpan 2)
    span('Q1', 220, 120, { widthPt: 30 }), //1
    span('Q2', 330, 120, { widthPt: 30 }), //2
    span('1', 220, 150, { widthPt: 10 }), //3
    span('2', 330, 150, { widthPt: 10 }), //4
    span('North', 100, 180, { widthPt: 40 }), //5
    span('3', 220, 180, { widthPt: 10 }), //6
    span('4', 330, 180, { widthPt: 10 }), //7
    span('Stray caption', 100, 230, { widthPt: 80 }), //8 outside every cell
  ];
  const cellBox = (c: number, r: number, h = 30): readonly [number, number, number, number] => [
    100 + c * 115,
    100 + r * 30,
    100 + (c + 1) * 115,
    100 + r * 30 + h,
  ];
  const table: PdfPageSemanticBlock = {
    kind: 'table',
    bbox: { x0: 100, y0: 100, x1: 445, y1: 190 },
    spanIndices: [0, 1, 2, 3, 4, 5, 6, 7],
    rowCount: 3,
    colCount: 3,
    caption: 'Sales by region',
    source: 'struct-tree',
    rows: [
      {
        bbox: { x0: 100, y0: 100, x1: 445, y1: 160 },
        isHeaderRow: true,
        cells: [
          semTableCell(cellBox(0, 0, 60), [0], 0, 0, { isHeader: true, scope: 'row', rowSpan: 2 }),
          semTableCell(cellBox(1, 0), [1], 0, 1, { isHeader: true, scope: 'col' }),
          semTableCell(cellBox(2, 0), [2], 0, 2, { isHeader: true, scope: 'col' }),
        ],
      },
      {
        bbox: { x0: 215, y0: 130, x1: 445, y1: 160 },
        isHeaderRow: false,
        cells: [semTableCell(cellBox(1, 1), [3], 1, 1), semTableCell(cellBox(2, 1), [4], 1, 2)],
      },
      {
        bbox: { x0: 100, y0: 160, x1: 445, y1: 190 },
        isHeaderRow: false,
        cells: [
          semTableCell(cellBox(0, 2), [5], 2, 0, { isHeader: true, scope: 'row' }),
          semTableCell(cellBox(1, 2), [6], 2, 1),
          semTableCell(cellBox(2, 2), [7], 2, 2),
        ],
      },
    ],
  };

  it('maps header scopes, colspan / rowspan, row & column indices and the caption label', () => {
    const doc = syntheticDoc(spans, [table], undefined, true);
    const root = parseHtml(renderHtml(doc));
    const [t] = tablesOf(root);
    expect(t).toBeDefined();
    expect(attr(t!, 'role')).toBe('table');
    expect(attr(t!, 'aria-label')).toBe('Sales by region');
    expect(attr(t!, 'data-a11y-source')).toBe('struct-tree');
    expect(attr(t!, 'aria-rowcount')).toBe('3');
    expect(attr(t!, 'aria-colcount')).toBe('3');
    const rows = t!.children;
    expect(rows.map((r) => attr(r, 'aria-rowindex'))).toEqual(['1', '2', '3']);
    expect(rows[0]!.children.map((c) => attr(c, 'role'))).toEqual(['rowheader', 'columnheader', 'columnheader']);
    expect(attr(rows[0]!.children[0]!, 'aria-rowspan')).toBe('2');
    expect(attr(rows[0]!.children[0]!, 'aria-colspan')).toBeUndefined();
    // Row 2 starts at column 2 because of the rowspan above it.
    expect(rows[1]!.children.map((c) => attr(c, 'aria-colindex'))).toEqual(['2', '3']);
    expect(rows[2]!.children.map((c) => attr(c, 'role'))).toEqual(['rowheader', 'cell', 'cell']);
  });

  it('emits each mapped span once; spans outside every cell stay direct text-layer children', () => {
    const root = parseHtml(renderHtml(syntheticDoc(spans, [table], undefined, true)));
    expect(spansOf(root).length).toBe(spans.length);
    const [t] = tablesOf(root);
    expect(spansOf(t!).length).toBe(8);
    const stray = spansOf(root).find((s) => attr(s, 'data-pdf-y') === '230');
    expect(stray).toBeDefined();
    expect(stray!.parent !== null && hasClass(stray!.parent, 'odv-pdf-text-layer')).toBe(true);
    // Every span keeps its page coordinates through table > row > cell.
    for (const s of spansOf(t!)) {
      const x = Number(attr(s, 'data-pdf-x'));
      expect(Math.abs(absolutePos(s).left - x)).toBeLessThan(1e-9);
    }
  });

  it('claims table spans before paragraphs so a paragraph pass cannot swallow cells', () => {
    const paragraph: PdfPageSemanticBlock = {
      kind: 'paragraph',
      bbox: { x0: 100, y0: 100, x1: 445, y1: 190 },
      spanIndices: [0, 1, 2, 3, 4, 5, 6, 7],
      source: 'inferred',
    };
    const root = parseHtml(renderHtml(syntheticDoc(spans, [paragraph, table], undefined, true)));
    expect(tablesOf(root).length).toBe(1);
    expect(spansOf(tablesOf(root)[0]!).length).toBe(8);
    expect(wrappersOf(root).filter((w) => w.tag === 'p').length).toBe(0);
    expect(spansOf(root).length).toBe(spans.length);
  });

  it('drops a span whose geometry disagrees with its cell instead of mis-wrapping it', () => {
    const farOff = [...spans];
    farOff[4] = span('2', 330, 600, { widthPt: 10 });
    const root = parseHtml(renderHtml(syntheticDoc(farOff, [table], undefined, true)));
    const [t] = tablesOf(root);
    expect(spansOf(t!).length).toBe(7);
    expect(spansOf(root).length).toBe(farOff.length);
  });

  it('rejects a table that has fewer than two populated cells and leaves its spans unwrapped', () => {
    const sparse: PdfPageSemanticBlock = {
      ...table,
      rows: [table.rows![0]!],
      spanIndices: [0],
    };
    const only = [spans[0]!];
    const html = renderHtml(syntheticDoc(only, [sparse], undefined, true));
    expect(html).not.toContain('role="table"');
    expect(spansOf(parseHtml(html)).length).toBe(1);
  });

  it('ships CSS that resets table / row / cell boxes and restores pointer events on spans only', () => {
    const css = getBaseStylesheet();
    for (const cls of ['.odv-pdf-sem-table', '.odv-pdf-sem-row', '.odv-pdf-sem-cell']) {
      expect(css).toContain(cls);
    }
    const group = /\.odv-pdf-text-layer \.odv-pdf-sem-block,[\s\S]*?\{([\s\S]*?)\}/.exec(css);
    expect(group?.[0]).toContain('.odv-pdf-sem-table');
    expect(group?.[0]).toContain('.odv-pdf-sem-row');
    expect(group?.[0]).toContain('.odv-pdf-sem-cell');
    for (const decl of ['position: absolute', 'display: block', 'margin: 0', 'padding: 0', 'border: 0', 'pointer-events: none']) {
      expect(group?.[1]).toContain(decl);
    }
    expect(css).toMatch(/\.odv-pdf-sem-cell \.odv-pdf-span[\s\S]*?pointer-events: auto/);
  });
});

describe('PDF Pages mode semantics Phase 2: role="math" landmarks', () => {
  it('infers a display equation from scattered glyph fragments with provenance', () => {
    const doc = parseSynthetic(mathContent());
    const math = doc.pages[0]!.inferredMath ?? [];
    expect(math.length).toBe(1);
    const m = math[0]!;
    expect(m.ariaLabel).toBe('x squared plus y squared equals z squared');
    expect(m.mathml).toContain('<math');
    expect(m.spanIndices.length).toBe(8);
    expect(m.bbox.x1).toBeGreaterThan(m.bbox.x0);
    expect(m.bbox.y1).toBeGreaterThan(m.bbox.y0);
    for (const idx of m.spanIndices) expect(doc.pages[0]!.textSpans[idx]).toBeDefined();
  });

  it('renders a zero-ink positioned role="math" div and hides only the raw glyphs from AT', () => {
    const doc = parseSynthetic(mathContent());
    const html = renderHtml(doc);
    const root = parseHtml(html);
    const landmarks: El[] = [];
    walk(root, (e) => {
      if (hasClass(e, 'odv-pdf-inferred-math')) landmarks.push(e);
    });
    expect(landmarks.length).toBe(1);
    const lm = landmarks[0]!;
    expect(lm.tag).toBe('div');
    expect(attr(lm, 'role')).toBe('math');
    expect(attr(lm, 'aria-label')).toBe('x squared plus y squared equals z squared');
    expect(attr(lm, 'data-a11y-source')).toBe('inferred');
    expect(cssPt(lm, 'width')).toBeGreaterThan(0);
    expect(cssPt(lm, 'height')).toBeGreaterThan(0);
    expect(cssPt(lm, 'left')).toBeCloseTo(doc.pages[0]!.inferredMath![0]!.bbox.x0, 3);
    expect(lm.children.length).toBe(0);

    const raw = spansOf(root).filter((s) => attr(s, 'data-pdf-math-raw') === 'true');
    expect(raw.length).toBe(8);
    for (const s of raw) expect(attr(s, 'aria-hidden')).toBe('true');
    // Prose spans stay exposed; every span is still rendered exactly once.
    const exposed = spansOf(root).filter((s) => attr(s, 'aria-hidden') !== 'true');
    expect(exposed.length).toBe(doc.pages[0]!.textSpans.length - 8);
    expect(spansOf(root).length).toBe(doc.pages[0]!.textSpans.length);
  });

  it('leaves painted geometry untouched: equation spans keep their unwrapped positions', () => {
    const doc = parseSynthetic(mathContent());
    const withMath = spansOf(parseHtml(renderHtml(doc))).map((s) => `${attr(s, 'style')}|${attr(s, 'data-pdf-x')}`);
    const stripped = {
      ...doc,
      pages: doc.pages.map((p) => {
        const { inferredMath: _m, ...rest } = p;
        return rest as typeof p;
      }),
    };
    const plain = spansOf(parseHtml(renderHtml(stripped))).map((s) => `${attr(s, 'style')}|${attr(s, 'data-pdf-x')}`);
    expect(withMath).toEqual(plain);
  });

  it('skips math without a label, a usable box or any visible span', () => {
    const spans = [span('x', 100, 200), span('2', 110, 196, { fontSizePt: 7 })];
    const base = syntheticDoc(spans, undefined);
    const withMath = (
      inferredMath: NonNullable<PdfDocumentIR['pages'][number]['inferredMath']>,
    ): string => {
      const page = { ...base.pages[0]!, inferredMath };
      return renderHtml({ ...base, pages: [page] });
    };
    const box = { x0: 100, y0: 190, x1: 130, y1: 205 };
    expect(withMath([{ id: 'm', bbox: box, spanIndices: [0, 1], ariaLabel: '   ', confidence: 0.9 }])).not.toContain('role="math"');
    expect(
      withMath([{ id: 'm', bbox: { x0: 5, y0: 5, x1: 5, y1: 9 }, spanIndices: [0, 1], ariaLabel: 'x', confidence: 0.9 }]),
    ).not.toContain('role="math"');
    expect(withMath([{ id: 'm', bbox: box, spanIndices: [99], ariaLabel: 'x', confidence: 0.9 }])).not.toContain('role="math"');
    const ok = withMath([{ id: 'm', bbox: box, spanIndices: [0, 1], ariaLabel: 'x squared', confidence: 0.9 }]);
    expect(ok).toContain('role="math"');
    expect(ok).toContain('aria-label="x squared"');
  });

  it('ships zero-ink CSS for the math landmark', () => {
    const css = getBaseStylesheet();
    const rule = /\.odv-pdf-inferred-math\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? '';
    for (const decl of ['position: absolute', 'pointer-events: none', 'user-select: none', 'background: transparent']) {
      expect(rule).toContain(decl);
    }
  });
});
