import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  InlineNode,
  PageSetup,
  ParagraphBlock,
  TableBlock,
  TableCell,
  TableRow,
} from '@office-document-viewer/core';

import { exportSelfContainedHtml, renderDocumentToHtml } from '../src/index.js';

const pageSetup: PageSetup = {
  widthPt: 612,
  heightPt: 792,
  orientation: 'portrait',
  marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
  headerDistancePt: 36,
  footerDistancePt: 36,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
};

const para = (text: string, children?: readonly InlineNode[]): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children: children ?? [{ kind: 'text', text, style: {} }],
});

function flowDoc(blocks: BlockNode[], extra: Partial<FlowDocumentIR> = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    footnotes: {},
    sections: [{ id: 's1', pageSetup, blocks }],
    ...extra,
  };
}

const cell = (text: string, span: Partial<Pick<TableCell, 'colSpan' | 'rowSpan'>> = {}): TableCell => ({
  colSpan: span.colSpan ?? 1,
  rowSpan: span.rowSpan ?? 1,
  blocks: [para(text)],
});

const row = (cells: TableCell[], isHeader = false): TableRow => ({ isHeader, cantSplit: false, cells });

const table = (rows: TableRow[], columnCount: number): TableBlock => ({
  kind: 'table',
  columnWidthsPt: Array.from({ length: columnCount }, () => 0),
  rows,
} as TableBlock);

describe('MathML speech aria-label', () => {
  const mathml =
    '<math xmlns="http://www.w3.org/1998/Math/MathML"><msup><mi>x</mi><mn>2</mn></msup><mo>+</mo><mfrac><mn>1</mn><mi>n</mi></mfrac></math>';

  it('uses spoken math for aria-label', () => {
    const doc = flowDoc([
      para('', [{ kind: 'math', display: 'inline', mathml, fallbackText: 'x^2+1/n' }]),
    ]);
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('role="math"');
    expect(html).toContain('aria-label="x squared plus 1 over n"');
    expect(html).not.toContain('aria-label="x^2+1/n"');
  });

  it('falls back to fallbackText when speech is empty', () => {
    const doc = flowDoc([
      para('', [
        { kind: 'math', display: 'inline', mathml: '<math xmlns="http://www.w3.org/1998/Math/MathML"></math>', fallbackText: 'fallback "eq"' },
      ]),
    ]);
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('aria-label="fallback &quot;eq&quot;"');
  });
});

describe('table header accessibility', () => {
  it('adds scope="col" to simple single-row headers and no headers wiring', () => {
    const t = table(
      [row([cell('A'), cell('B')], true), row([cell('1'), cell('2')])],
      2,
    );
    const { html } = renderDocumentToHtml(flowDoc([t]));
    expect(html.match(/<th[^>]*scope="col"/g)).toHaveLength(2);
    expect(html).not.toContain('headers=');
    expect(html).not.toContain('id="t1-h');
  });

  it('wires ids and headers for multi-row / colSpan headers', () => {
    const t = table(
      [
        row([cell('Name', { rowSpan: 2 }), cell('Score', { colSpan: 2 })], true),
        row([cell('Mid'), cell('Final')], true),
        row([cell('Ann'), cell('90'), cell('95')]),
      ],
      3,
    );
    const { html } = renderDocumentToHtml(flowDoc([t]));
    expect(html).toMatch(/<th rowspan="2" id="t1-h0-0" scope="col"/);
    expect(html).toMatch(/<th colspan="2" id="t1-h0-1" scope="colgroup"/);
    // second header row cells land in columns 1 and 2 (column 0 held by the rowspan)
    expect(html).toMatch(/<th id="t1-h1-0" scope="col"/);
    expect(html).toMatch(/<th id="t1-h1-1" scope="col"/);
    expect(html).toContain('<td headers="t1-h0-0"');
    expect(html).toContain('<td headers="t1-h0-1 t1-h1-0"');
    expect(html).toContain('<td headers="t1-h0-1 t1-h1-1"');
  });

  it('numbers tables monotonically, including across sections', () => {
    const mk = (): TableBlock =>
      table([row([cell('H', { colSpan: 2 })], true), row([cell('a'), cell('b')])], 2);
    const doc = flowDoc([mk()], {
      sections: [
        { id: 's1', pageSetup, blocks: [mk()] },
        { id: 's2', pageSetup, blocks: [mk()] },
      ],
    });
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('id="t1-h0-0"');
    expect(html).toContain('id="t2-h0-0"');
  });

  it('keeps caption, colspan, and shading intact', () => {
    const shaded: TableCell = { ...cell('H', { colSpan: 2 }), backgroundColor: '#ffeeaa' };
    const t = { ...table([row([shaded], true), row([cell('a'), cell('b')])], 2), caption: 'Cap', description: 'Desc' };
    const { html } = renderDocumentToHtml(flowDoc([t]));
    expect(html).toContain('<caption class="odv-visually-hidden">Cap — Desc</caption>');
    expect(html).toContain('colspan="2"');
    expect(html).toContain('background-color: #ffeeaa');
  });
});

describe('exportSelfContainedHtml', () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');

  function docWithAssets(): FlowDocumentIR {
    return flowDoc(
      [
        para('', [
          { kind: 'image', assetId: 'p', alt: 'Pic' },
          { kind: 'image', assetId: 's', alt: 'Vec' },
        ]),
        para('Body text'),
      ],
      {
        assets: {
          p: { id: 'p', mimeType: 'image/png', bytes: png },
          s: { id: 's', mimeType: 'image/svg+xml', bytes: svg },
        },
        metadata: { language: 'fr' },
      },
    );
  }

  it('inlines images as base64 data URIs and wraps a standalone page', () => {
    const out = exportSelfContainedHtml(docWithAssets(), { title: 'My <Doc> & "co"' });
    expect(out.startsWith('<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8">')).toBe(true);
    expect(out).toContain(`data:image/png;base64,${Buffer.from(png).toString('base64')}`);
    expect(out).toContain(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
    expect(out).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:;">`,
    );
    expect(out).toContain('<title>My &lt;Doc&gt; &amp; &quot;co&quot;</title>');
    expect(out).toContain('<body class="odv-root" data-odv-theme="light"');
    expect(out).toContain('<main>');
    expect(out).toContain('odv-mode-page-sheet');
    expect(out).toContain('@media print');
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/(?:src|href)="https?:/i);
    expect(out).not.toContain('blob:');
  });

  it('base64 helper handles every remainder length', () => {
    for (const len of [0, 1, 2, 3, 4, 5]) {
      const bytes = new Uint8Array(len).map((_, i) => 250 - i * 37);
      const doc = flowDoc([para('x', [{ kind: 'image', assetId: 'a', alt: '' }])], {
        assets: { a: { id: 'a', mimeType: 'image/gif', bytes } },
      });
      expect(exportSelfContainedHtml(doc)).toContain(`data:image/gif;base64,${Buffer.from(bytes).toString('base64')}"`);
    }
  });

  it('skips non-browser-decodable assets', () => {
    const doc = flowDoc([para('x', [{ kind: 'image', assetId: 'w', alt: 'wmf' }])], {
      assets: { w: { id: 'w', mimeType: 'image/x-wmf', bytes: new Uint8Array([1, 2, 3]) } },
    });
    expect(exportSelfContainedHtml(doc)).not.toContain('base64,AQID');
  });

  it('appends escaped notes appendix only when notes exist', () => {
    const none = exportSelfContainedHtml(docWithAssets(), { notes: [] });
    expect(none).not.toContain('odv-archival-notes"');
    const out = exportSelfContainedHtml(docWithAssets(), {
      notes: [
        { quote: '<img src=x onerror=alert(1)>', note: '<script>alert(1)</script>', color: 'red' },
        { note: 'plain', color: 'red;background:url(http://evil)' },
      ],
    });
    expect(out).toContain('<section class="odv-archival-notes"');
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(out).toContain('&lt;img src');
    expect(out).not.toContain('<img src=x');
    expect(out).toContain('border-left-color: red');
    expect(out).not.toContain('evil');
    expect(out).not.toMatch(/<script/i);
  });

  it('honours theme and mode options', () => {
    const out = exportSelfContainedHtml(docWithAssets(), { theme: 'dark', mode: 'reflow' });
    expect(out).toContain('data-odv-theme="dark"');
    expect(out).toContain('odv-mode-reflow');
  });
});

describe('OfficeDocumentViewerElement polish', () => {
  type WcModule = typeof import('../src/web-component.js');
  let wc: WcModule;
  const originals = {
    HTMLElement: globalThis.HTMLElement,
    document: globalThis.document,
    customElements: globalThis.customElements,
  };

  class Node {
    className = '';
    hidden = false;
    textContent = '';
    innerHTML = '';
    readonly attrs = new Map<string, string>();
    constructor(readonly tag: string) {}
    setAttribute(n: string, v: string): void {
      this.attrs.set(n, v);
    }
    replaceChildren(): void {}
    appendChild(n: Node): Node {
      return n;
    }
    querySelector(): null {
      return null;
    }
    remove(): void {}
    readonly classList = { add: vi.fn(), remove: vi.fn() };
  }

  class Shadow {
    readonly children: Node[] = [];
    appendChild(n: Node): Node {
      this.children.push(n);
      return n;
    }
    querySelector(sel: string): Node | null {
      return sel === '.odv-wc-host' ? (this.children.find((c) => c.className === 'odv-wc-host') ?? null) : null;
    }
  }

  beforeEach(async () => {
    vi.resetModules();
    class BrowserElement extends EventTarget {
      shadowRoot: Shadow | null = null;
      private readonly attrs = new Map<string, string>();
      attachShadow(): Shadow {
        this.shadowRoot ??= new Shadow();
        return this.shadowRoot;
      }
      getAttribute(n: string): string | null {
        return this.attrs.get(n) ?? null;
      }
      setAttribute(n: string, v: string): void {
        this.attrs.set(n, v);
      }
    }
    globalThis.HTMLElement = BrowserElement as unknown as typeof HTMLElement;
    globalThis.document = {
      documentElement: { dataset: {} },
      body: new Node('body'),
      head: new Node('head'),
      createElement: (tag: string) => new Node(tag),
      querySelector: () => null,
    } as unknown as Document;
    const renderer = await import('../src/index.js');
    vi.spyOn(renderer, 'mountDocument').mockReturnValue({
      outline: [{ id: 'intro', level: 1, text: 'Intro' }],
      dispose: vi.fn(),
    });
    wc = await import('../src/web-component.js');
  });

  afterEach(() => {
    globalThis.HTMLElement = originals.HTMLElement;
    globalThis.document = originals.document;
    globalThis.customElements = originals.customElements;
    vi.restoreAllMocks();
  });

  it('exposes named toolbar and empty slots and toggles the empty slot', () => {
    const el = new wc.OfficeDocumentViewerElement();
    const shadow = el.shadowRoot as unknown as Shadow;
    const slots = shadow.children.filter((c) => c.tag === 'slot');
    expect(slots.map((s) => s.attrs.get('name'))).toEqual(['toolbar', 'empty']);
    expect(shadow.children.map((c) => c.tag)).toEqual(['slot', 'div', 'slot']);
    const empty = slots[1]!;
    el.loadDocument(flowDoc([para('Hi')]));
    expect(empty.hidden).toBe(true);
    el.disconnectedCallback();
    expect(empty.hidden).toBe(false);
  });

  it('getOutline and exportArchivalHtml reflect the loaded document', () => {
    const el = new wc.OfficeDocumentViewerElement();
    expect(el.getOutline()).toEqual([]);
    expect(el.exportArchivalHtml()).toBeUndefined();
    el.loadDocument(flowDoc([para('Archive me')]));
    expect(el.getOutline()).toEqual([{ id: 'intro', level: 1, text: 'Intro' }]);
    const html = el.exportArchivalHtml({ title: 'Archived' });
    expect(html).toContain('<title>Archived</title>');
    expect(html).toContain('Archive me');
    expect(html).not.toMatch(/<script/i);
  });
});
