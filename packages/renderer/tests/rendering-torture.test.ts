import { describe, expect, it, vi } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  PageSetup,
  ParagraphBlock,
  PresentationIR,
  TableBlock,
} from '@office-document-viewer/core';
import type { PaginatedDocumentIR } from '@office-document-viewer/paginator';
import { getBaseStylesheet, loadEmbeddedFonts, renderDocumentToHtml } from '../src/index.js';
import type { FontFaceFactory } from '../src/index.js';
import { escapeHtml } from '../src/html.js';

const pageSetup = (overrides: Partial<PageSetup> = {}): PageSetup => ({
  widthPt: 612,
  heightPt: 792,
  orientation: 'portrait',
  marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
  headerDistancePt: 36,
  footerDistancePt: 36,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
  ...overrides,
});

const emptyStyle = {} as const;

const para = (
  text: string,
  style: ParagraphBlock['style'] = {},
  children?: ParagraphBlock['children'],
): ParagraphBlock => ({
  kind: 'paragraph',
  style,
  pagination: {},
  children: children ?? [{ kind: 'text', text, style: emptyStyle }],
});

function flowDoc(blocks: BlockNode[], footnotes: FlowDocumentIR['footnotes'] = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [{ id: 'main', pageSetup: pageSetup(), blocks }],
    footnotes,
  };
}

function presentationBase(): Omit<PresentationIR, 'slides'> {
  return {
    kind: 'presentation',
    format: 'pptx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    slideWidthPt: 960,
    slideHeightPt: 540,
    slides: [],
  };
}

describe('rendering torture suite', () => {
  it('renders nested tables with header row, spans, borders, and shading', () => {
    const inner: TableBlock = {
      kind: 'table',
      columnWidthsPt: [80, 80],
      borders: {
        top: { style: 'single', widthPt: 1, color: '#333' },
        bottom: { style: 'single', widthPt: 1, color: '#333' },
      },
      rows: [
        {
          isHeader: true,
          cantSplit: false,
          cells: [
            {
              colSpan: 2,
              rowSpan: 1,
              backgroundColor: '#eee',
              borders: { bottom: { style: 'double', widthPt: 2, color: '#000' } },
              blocks: [para('Inner head')],
            },
          ],
        },
        {
          isHeader: false,
          cantSplit: false,
          cells: [
            { colSpan: 1, rowSpan: 2, blocks: [para('A')] },
            { colSpan: 1, rowSpan: 1, blocks: [para('B')] },
          ],
        },
        {
          isHeader: false,
          cantSplit: false,
          cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('C')] }],
        },
      ],
    };

    const outer: TableBlock = {
      kind: 'table',
      columnWidthsPt: [200],
      rows: [
        {
          isHeader: true,
          cantSplit: false,
          cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('Outer head')] }],
        },
        {
          isHeader: false,
          cantSplit: false,
          cells: [{ colSpan: 1, rowSpan: 1, blocks: [inner] }],
        },
      ],
    };

    const { html } = renderDocumentToHtml(flowDoc([outer]));
    expect(html).toContain('<table class="odv-table">');
    expect(html).toContain('<thead>');
    expect(html).toContain('colspan="2"');
    expect(html).toContain('rowspan="2"');
    expect(html).toContain('background-color: #eee');
    expect((html.match(/class="odv-table"/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('renders four-level mixed ordered/unordered nested lists', () => {
    const mk = (level: number, ordered: boolean, text: string): ParagraphBlock => ({
      ...para(text),
      list: {
        listId: `l${level}`,
        level,
        ordered,
        markerText: ordered ? `${level}.` : '•',
      },
    });

    const blocks: BlockNode[] = [
      mk(0, false, 'L0'),
      mk(1, true, 'L1'),
      mk(2, false, 'L2'),
      mk(3, true, 'L3'),
    ];

    const { html } = renderDocumentToHtml(flowDoc(blocks));
    expect((html.match(/<ul class="odv-list odv-list-custom">/g) ?? []).length).toBe(2);
    expect((html.match(/<ol class="odv-list odv-list-custom">/g) ?? []).length).toBe(2);
    expect(html).toContain('L3');
  });

  it('renders RTL with embedded LTR isolate spans', () => {
    const { html } = renderDocumentToHtml(
      flowDoc([
        para('مرحبا', { direction: 'rtl' }, [
          { kind: 'text', text: 'مرحبا ', style: { direction: 'rtl' } },
          { kind: 'text', text: 'Hello', style: { direction: 'ltr' } },
        ]),
      ]),
    );
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('dir="ltr"');
    expect(html).toContain('unicode-bidi: isolate');
  });

  it('renders inline decoration edge cases', () => {
    const { html } = renderDocumentToHtml(
      flowDoc([
        para('styled', {}, [
          {
            kind: 'text',
            text: 'wave',
            style: { underline: 'wave', strikethrough: 'double' },
          },
          { kind: 'text', text: 'super', style: { verticalAlign: 'superscript' } },
          { kind: 'text', text: 'sub', style: { verticalAlign: 'subscript' } },
          { kind: 'text', text: 'caps', style: { textTransform: 'small-caps' } },
          {
            kind: 'text',
            text: 'boxed',
            style: { border: { style: 'single', widthPt: 1, color: '#f00' } },
          },
        ]),
      ]),
    );
    expect(html).toContain('text-decoration: underline line-through wavy');
    expect(html).toContain('vertical-align: super');
    expect(html).toContain('vertical-align: sub');
    expect(html).toContain('font-variant-caps: small-caps');
    expect(html).toContain('border:');
  });

  it('resolves PAGE and NUMPAGES fields across paginated pages with page footnotes', () => {
    const paginated: PaginatedDocumentIR = {
      source: flowDoc([], {
        n1: {
          id: 'n1',
          kind: 'footnote',
          blocks: [para('Note body')],
        },
      }),
      pages: [
        {
          pageNumber: 1,
          totalPages: 2,
          sectionId: 'main',
          pageSetup: pageSetup(),
          footnoteIds: [],
          blocks: [
            para('p1', {}, [
              { kind: 'field', fieldType: 'page', fallbackText: '?', style: emptyStyle },
              { kind: 'text', text: '/', style: emptyStyle },
              { kind: 'field', fieldType: 'numpages', fallbackText: '?', style: emptyStyle },
            ]),
          ],
        },
        {
          pageNumber: 2,
          totalPages: 2,
          sectionId: 'main',
          pageSetup: pageSetup(),
          footnoteIds: ['n1'],
          blocks: [
            para('p2', {}, [
              { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' },
            ]),
          ],
        },
      ],
    };

    const doc = flowDoc([para('ignored in paginated path')]);
    const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    expect(html).toContain('data-page-number="1"');
    expect(html).toContain('data-total-pages="2"');
    expect(html).toContain('width: 612pt');
    expect(html).toContain('min-height: 792pt');
    expect(html).toContain('padding: 72pt');
    expect(html).toContain('<span>1</span>/<span>2</span>');
    expect(html).toContain('odv-page-footnotes');
    expect(html).toContain('Note body');
  });

  it('renders presentation slides with shapes, tables, and speaker notes', () => {
    const table: TableBlock = {
      kind: 'table',
      columnWidthsPt: [100],
      rows: [
        {
          isHeader: false,
          cantSplit: false,
          cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('cell')] }],
        },
      ],
    };

    const pres: PresentationIR = {
      ...presentationBase(),
      slides: [
        {
          index: 0,
          title: 'Intro',
          elements: [
            {
              id: 'shape1',
              xPt: 0,
              yPt: 0,
              widthPt: 200,
              heightPt: 100,
              zIndex: 0,
              content: {
                type: 'shape',
                svgPath: 'M0,0 L100,0 L50,100 Z',
                fill: '#ccc',
              },
            },
            {
              id: 'text1',
              xPt: 10,
              yPt: 10,
              widthPt: 180,
              heightPt: 80,
              zIndex: 1,
              content: { type: 'text', blocks: [para('Selectable title')] },
            },
            {
              id: 'tbl1',
              xPt: 20,
              yPt: 120,
              widthPt: 160,
              heightPt: 60,
              zIndex: 2,
              content: { type: 'table', table },
            },
          ],
          speakerNotes: [para('Remember to pause')],
        },
      ],
    };

    const { html } = renderDocumentToHtml(pres);
    expect(html).toContain('odv-slide-shape');
    expect(html).toContain('odv-slide-number');
    expect(html).toContain('odv-slide-speaker-notes');
    expect(html).toContain('Remember to pause');
    expect(html).toContain('Selectable title');
    expect(html).toContain('<table class="odv-table"');
  });

  it('escapes malicious strings in text and attributes', () => {
    const evil = '<script>alert(1)</script>';
    const attrEvil = '" onclick="alert(1)';
    const { html } = renderDocumentToHtml(
      flowDoc([
        para(evil, {}, [
          { kind: 'text', text: evil, style: emptyStyle },
          {
            kind: 'hyperlink',
            href: 'https://example.com',
            external: true,
            tooltip: attrEvil,
            children: [{ kind: 'text', text: 'link', style: emptyStyle }],
          },
          {
            kind: 'image',
            assetId: 'missing',
            alt: evil,
            title: attrEvil,
          },
          { kind: 'footnoteRef', noteId: 'n<script>', noteKind: 'footnote', marker: evil },
        ]),
      ]),
    );

    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toMatch(/\sonclick="/);
    expect(escapeHtml(evil)).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('base stylesheet separates selectable content from non-content chrome', () => {
    const css = getBaseStylesheet();
    const ruleBlock = (selector: string) => {
      const needle = `${selector} {`;
      const idx = css.indexOf(needle);
      expect(idx).toBeGreaterThanOrEqual(0);
      return css.slice(idx, idx + 500);
    };

    for (const selector of [
      '.odv-root',
      '.odv-section',
      '.odv-page',
      '.odv-slide',
      '.odv-slide-element',
      '.odv-table',
      '.odv-paragraph',
      '.odv-list',
    ]) {
      expect(ruleBlock(selector)).toMatch(/user-select:\s*text/);
    }

    for (const selector of ['.odv-page-break', '.odv-page-footer-label', '.odv-slide-number']) {
      expect(ruleBlock(selector)).toMatch(/user-select:\s*none/);
    }

    expect(css).toContain('.odv-slide-shape');
    expect(css).toMatch(/\.odv-slide-shape[\s\S]*pointer-events:\s*none/);
  });

  it('renders paginated headers/footers with first/even/default selection and resolved PAGE/NUMPAGES', () => {
    const setup = pageSetup({ differentFirstPage: true, evenAndOddHeaders: true });
    const source: FlowDocumentIR = {
      ...flowDoc([]),
      sections: [
        {
          id: 'main',
          pageSetup: setup,
          header: {
            firstBlocks: [para('First Header')],
            evenBlocks: [para('Even Header')],
            defaultBlocks: [para('Default Header')],
          },
          footer: {
            firstBlocks: [
              para('First Footer ', {}, [
                { kind: 'text', text: 'First Footer ', style: emptyStyle },
                { kind: 'field', fieldType: 'page', fallbackText: '?', style: emptyStyle },
                { kind: 'text', text: '/', style: emptyStyle },
                { kind: 'field', fieldType: 'numpages', fallbackText: '?', style: emptyStyle },
              ]),
            ],
            evenBlocks: [
              para('Even Footer ', {}, [
                { kind: 'text', text: 'Even Footer ', style: emptyStyle },
                { kind: 'field', fieldType: 'page', fallbackText: '?', style: emptyStyle },
              ]),
            ],
            defaultBlocks: [
              para('Default Footer ', {}, [
                { kind: 'text', text: 'Default Footer ', style: emptyStyle },
                { kind: 'field', fieldType: 'page', fallbackText: '?', style: emptyStyle },
              ]),
            ],
          },
          blocks: [para('Body')],
        },
      ],
    };

    const paginated: PaginatedDocumentIR = {
      source,
      pages: [
        { pageNumber: 1, totalPages: 3, sectionId: 'main', pageSetup: setup, footnoteIds: [], blocks: [para('P1')] },
        { pageNumber: 2, totalPages: 3, sectionId: 'main', pageSetup: setup, footnoteIds: [], blocks: [para('P2')] },
        { pageNumber: 3, totalPages: 3, sectionId: 'main', pageSetup: setup, footnoteIds: [], blocks: [para('P3')] },
      ],
    };

    const { html } = renderDocumentToHtml(source, { mode: 'paginated', paginated });
    expect(html).toMatch(/<header class="odv-header"><p class="odv-paragraph"[^>]*>First Header<\/p><\/header>/);
    expect(html).toMatch(/<footer class="odv-footer"><p class="odv-paragraph"[^>]*>First Footer <span>1<\/span>\/<span>3<\/span><\/p><\/footer>/);
    expect(html).toMatch(/<header class="odv-header"><p class="odv-paragraph"[^>]*>Even Header<\/p><\/header>/);
    expect(html).toMatch(/<footer class="odv-footer"><p class="odv-paragraph"[^>]*>Even Footer <span>2<\/span><\/p><\/footer>/);
    expect(html).toMatch(/<header class="odv-header"><p class="odv-paragraph"[^>]*>Default Header<\/p><\/header>/);
    expect(html).toMatch(/<footer class="odv-footer"><p class="odv-paragraph"[^>]*>Default Footer <span>3<\/span><\/p><\/footer>/);

    const sheet = renderDocumentToHtml(source, { mode: 'page-sheet' });
    expect(sheet.html).toMatch(/<header class="odv-header"><p class="odv-paragraph"[^>]*>First Header<\/p><\/header>/);
    expect(sheet.html).not.toContain('Default Header');
  });

  it('renders exact custom list markerText in non-selectable spans while preserving semantic lists', () => {
    const blocks: BlockNode[] = [
      {
        ...para('Section item'),
        list: { listId: 'l1', level: 0, ordered: true, markerText: '1.1.' },
      },
      {
        ...para('Roman subitem'),
        list: { listId: 'l1', level: 1, ordered: true, markerText: 'ii.' },
      },
    ];

    const { html, css } = renderDocumentToHtml(flowDoc(blocks));
    expect(html).toContain('<ol class="odv-list odv-list-custom">');
    expect(html).toContain('<span class="odv-list-marker" aria-hidden="true">1.1.</span>');
    expect(html).toContain('<span class="odv-list-marker" aria-hidden="true">ii.</span>');
    expect(html).toContain('<li class="odv-list-item-custom">');
    expect(css).toMatch(/\.odv-list-marker\s*\{[^}]*user-select:\s*none/);
  });

  it('applies rotationDeg transform on inline images', () => {
    const doc = flowDoc([
      para('img', {}, [
        {
          kind: 'image',
          assetId: 'img1',
          alt: 'Rotated',
          widthPt: 100,
          heightPt: 50,
          rotationDeg: 90,
        },
      ]),
    ]);

    const { html } = renderDocumentToHtml(doc, {
      assetUrls: new Map([['img1', 'blob:test-img']]),
    });
    expect(html).toContain('transform: rotate(90deg)');
  });

  it('isolates multi-column layout inside .odv-section-body outside headers and footers', () => {
    const setup = pageSetup({ columns: 2 });
    const doc: FlowDocumentIR = {
      ...flowDoc([]),
      sections: [
        {
          id: 'cols',
          pageSetup: setup,
          header: { defaultBlocks: [para('Full Header')] },
          footer: { defaultBlocks: [para('Full Footer')] },
          blocks: [para('Column content')],
        },
      ],
    };

    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    const headerIdx = html.indexOf('<header class="odv-header">');
    const bodyIdx = html.indexOf('<div class="odv-section-body" style="column-count: 2; column-gap: 36pt">');
    const footerIdx = html.indexOf('<footer class="odv-footer">');
    expect(headerIdx).toBeGreaterThan(-1);
    expect(bodyIdx).toBeGreaterThan(headerIdx);
    expect(footerIdx).toBeGreaterThan(bodyIdx);
    expect(html).not.toMatch(/class="odv-page"[^>]*column-count/);
  });

  it('passes weight and style FontFaceDescriptors in loadEmbeddedFonts', () => {
    const calls: Array<{ family: string; source: string; descriptors?: FontFaceDescriptors }> = [];
    const factory: FontFaceFactory = {
      create(family, source, descriptors) {
        calls.push({ family, source, descriptors });
        return { load: () => Promise.resolve({} as FontFace) } as FontFace;
      },
    };

    const doc: FlowDocumentIR = {
      ...flowDoc([]),
      fonts: [
        {
          name: 'CustomFont',
          embedded: {
            regularAssetId: 'f-reg',
            boldAssetId: 'f-bold',
            italicAssetId: 'f-italic',
            boldItalicAssetId: 'f-bi',
          },
        },
      ],
      assets: {
        'f-reg': { id: 'f-reg', mimeType: 'font/ttf', bytes: new Uint8Array([1]) },
        'f-bold': { id: 'f-bold', mimeType: 'font/ttf', bytes: new Uint8Array([2]) },
        'f-italic': { id: 'f-italic', mimeType: 'font/ttf', bytes: new Uint8Array([3]) },
        'f-bi': { id: 'f-bi', mimeType: 'font/ttf', bytes: new Uint8Array([4]) },
      },
    };

    vi.stubGlobal('document', {
      fonts: {
        add: vi.fn(),
        delete: vi.fn(),
      },
    });
    try {
      const cleanup = loadEmbeddedFonts(doc, factory);
      expect(calls).toHaveLength(4);
      expect(calls[0]?.descriptors).toBeUndefined();
      expect(calls[1]?.descriptors).toEqual({ weight: 'bold' });
      expect(calls[2]?.descriptors).toEqual({ style: 'italic' });
      expect(calls[3]?.descriptors).toEqual({ weight: 'bold', style: 'italic' });
      cleanup();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders MathNode as native MathML and includes fallback text in headings', () => {
    const mathml = '<math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><mfrac><mn>1</mn><mn>2</mn></mfrac></math>';
    const doc = flowDoc([
      para('', {}, [
        { kind: 'math', display: 'block', mathml, fallbackText: '1/2' },
      ]),
    ]);
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('<span class="odv-math odv-math-block" role="math" aria-label="1 over 2">');
    expect(html).toContain('<mfrac><mn>1</mn><mn>2</mn></mfrac>');
  });

  it('hides deleted tracked changes in Final mode and renders <ins>/<del> when showMarkup is true', () => {
    const doc = flowDoc([
      para('', {}, [
        { kind: 'text', text: 'Keep ', style: {} },
        { kind: 'text', text: 'old', style: {}, revision: { kind: 'del', author: 'Alice' } },
        { kind: 'text', text: 'new', style: {}, revision: { kind: 'ins', author: 'Bob' } },
      ]),
    ]);
    const finalRes = renderDocumentToHtml(doc);
    expect(finalRes.html).toContain('Keep ');
    expect(finalRes.html).toContain('new');
    expect(finalRes.html).not.toContain('old');

    const markupRes = renderDocumentToHtml(doc, { showMarkup: true });
    expect(markupRes.html).toContain('<del class="odv-del" title="Deleted by Alice">old</del>');
    expect(markupRes.html).toContain('<ins class="odv-ins" title="Inserted by Bob">new</ins>');
  });

  it('keeps .odv-slide from max-width 100% so slide canvas is not clipped', () => {
    const css = getBaseStylesheet();
    const needle = '.odv-slide {';
    const idx = css.indexOf(needle);
    expect(idx).toBeGreaterThanOrEqual(0);
    const end = css.indexOf('}', idx);
    const slideRule = css.slice(idx, end);
    expect(slideRule).not.toContain('max-width: 100%');
    expect(slideRule).toContain('max-width: none');
    expect(slideRule).toContain('flex-shrink: 0');
  });

  it('renders dot-leader tab stops with flex paragraph and leader span classes', () => {
    const doc = flowDoc([
      {
        ...para(''),
        style: {
          tabStops: [
            { positionPt: 468, alignment: 'right', leader: 'dot' },
          ],
        },
        children: [
          { kind: 'text', text: 'Chapter 1', style: emptyStyle },
          { kind: 'tab' },
          { kind: 'text', text: '4', style: emptyStyle },
        ],
      },
    ]);
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('odv-has-tab-leader');
    expect(html).toContain('odv-tab-leader-dot');
  });

  it('omits comments in Final mode and renders escaped comments when showMarkup is true', () => {
    const evil = '<img onerror=alert(1)>';
    const doc: FlowDocumentIR = {
      ...flowDoc([para('Body')]),
      comments: {
        c1: { id: 'c1', author: evil, date: '2024-01-01', text: evil },
      },
    };
    const finalRes = renderDocumentToHtml(doc);
    expect(finalRes.html).not.toContain('odv-comments');
    expect(finalRes.html).not.toContain('onerror');

    const markupRes = renderDocumentToHtml(doc, { showMarkup: true });
    expect(markupRes.html).toContain('<section class="odv-comments" aria-label="Comments">');
    expect(markupRes.html).toContain('<h2>Comments</h2>');
    expect(markupRes.html).toContain('&lt;img onerror&#61;alert(1)&gt;');
    expect(markupRes.html).not.toMatch(/<img[^>]*onerror/);
  });

  it('renders centered percentage-width tables without emitting 0pt <col> widths', () => {
    const doc = flowDoc([
      {
        kind: 'table',
        widthPct: 80,
        alignment: 'center',
        columnWidthsPt: [0, 0],
        rows: [
          {
            isHeader: false,
            cantSplit: false,
            cells: [
              { colSpan: 1, rowSpan: 1, blocks: [para('A')] },
              { colSpan: 1, rowSpan: 1, blocks: [para('B')] },
            ],
          },
        ],
      },
    ]);
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('width: 80%');
    expect(html).toContain('margin-left: auto; margin-right: auto');
    expect(html).not.toContain('width: 0pt');
  });

  it('renders image crop-to-fill wrapper and multi-column gap + rule', () => {
    const doc: FlowDocumentIR = {
      ...flowDoc([]),
      sections: [
        {
          id: 'crop-cols',
          pageSetup: pageSetup({ columns: 2, columnGapPt: 36, columnRule: true }),
          blocks: [
            para('', {}, [
              {
                kind: 'image',
                assetId: 'img-crop',
                alt: 'Cropped figure',
                widthPt: 120,
                heightPt: 80,
                crop: { topPct: 10, rightPct: 5, bottomPct: 15, leftPct: 20 },
              },
            ]),
          ],
        },
      ],
    };

    const { html } = renderDocumentToHtml(doc, {
      mode: 'page-sheet',
      assetUrls: new Map([['img-crop', 'blob:cropped']]),
    });
    expect(html).toContain('<span class="odv-image-crop"');
    expect(html).toContain('overflow: hidden');
    expect(html).toContain('width: 120pt; height: 80pt');
    expect(html).toContain('width: 133.33%; height: 133.33%');
    expect(html).toContain('margin-left: -32pt; margin-top: -10.67pt');
    expect(html).not.toContain('clip-path:');
    expect(html).toContain('column-gap: 36pt');
    expect(html).toContain('column-rule: 1pt solid var(--odv-border-color)');
  });

  it('renders PPTX slide gradient/image backgrounds and SVG shape gradients + dashed strokes', () => {
    const deck: PresentationIR = {
      kind: 'presentation',
      format: 'pptx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      slideWidthPt: 720,
      slideHeightPt: 405,
      slides: [
        {
          index: 0,
          title: 'Gradient Slide',
          backgroundGradient: 'linear-gradient(135deg, #1d4ed8 0%, #9333ea 100%)',
          elements: [
            {
              id: 's1',
              xPt: 20,
              yPt: 20,
              widthPt: 200,
              heightPt: 100,
              zIndex: 0,
              content: {
                type: 'shape',
                svgPath: 'M 0 0 L 200 0 L 200 100 L 0 100 Z',
                fillGradient: 'linear-gradient(90deg, #ef4444 0%, #3b82f6 100%)',
                stroke: '#111827',
                strokeWidthPt: 2,
                strokeDash: 'dashed',
              },
            },
          ],
        },
        {
          index: 1,
          title: 'Picture Background',
          backgroundImageAssetId: 'bg-img',
          elements: [],
        },
      ],
    };

    const { html } = renderDocumentToHtml(deck, {
      assetUrls: new Map([['bg-img', 'blob:slide-bg']]),
    });
    expect(html).toContain('background-image: linear-gradient(135deg, #1d4ed8 0%, #9333ea 100%)');
    expect(html).toContain('<linearGradient id="odv-grad-0-s1"');
    expect(html).toContain('fill="url(#odv-grad-0-s1)"');
    expect(html).toContain('stroke-width="2"');
    expect(html).toContain('stroke-dasharray="6 4"');
    expect(html).toContain('background-image: url(&quot;blob:slide-bg&quot;)');
  });

  it('renders RubyNode with escaped annotation and odv-ruby markup', () => {
    const evil = '<b>x</b>';
    const doc = flowDoc([
      para('', {}, [
        {
          kind: 'ruby',
          base: [{ kind: 'text', text: '漢', style: emptyStyle }],
          annotation: evil,
        },
      ]),
    ]);
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('<ruby class="odv-ruby">');
    expect(html).toContain('<rt>&lt;b&gt;x&lt;/b&gt;</rt>');
    expect(html).toContain('漢');
  });

  it('renders inline comment anchors in Markup mode with bidirectional jump ids', () => {
    const doc: FlowDocumentIR = {
      ...flowDoc([
        para('', {}, [
          {
            kind: 'text',
            text: 'Commented',
            style: emptyStyle,
            commentIds: ['cmt1'],
          },
        ]),
      ]),
      comments: {
        cmt1: { id: 'cmt1', author: 'Reviewer', text: 'Check this.' },
      },
    };
    const finalRes = renderDocumentToHtml(doc);
    expect(finalRes.html).not.toContain('odv-comment-anchor');
    expect(finalRes.html).not.toContain('odv-comment-ref');

    const markupRes = renderDocumentToHtml(doc, { showMarkup: true });
    expect(markupRes.html).toContain('<mark class="odv-comment-anchor"');
    expect(markupRes.html).toContain('data-comment-ids="cmt1"');
    expect(markupRes.html).toContain('id="odv-comment-ref-cmt1"');
    expect(markupRes.html).toContain('href="#odv-comment-cmt1"');
    expect(markupRes.html).toContain('id="odv-comment-cmt1"');
    expect(markupRes.html).toContain('href="#odv-comment-ref-cmt1"');
    expect(markupRes.html).toContain('class="odv-comment-back"');

    const css = getBaseStylesheet();
    expect(css).toMatch(/\.odv-comment-ref-wrap[\s\S]*user-select:\s*none/);
  });

  it('separates footnotes and endnotes and adds data-note attributes on refs', () => {
    const doc = flowDoc(
      [
        para('', {}, [
          { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
          { kind: 'footnoteRef', noteId: 'en1', noteKind: 'endnote', marker: 'i' },
        ]),
      ],
      {
        fn1: { id: 'fn1', kind: 'footnote', blocks: [para('Foot body')] },
        en1: { id: 'en1', kind: 'endnote', blocks: [para('End body')] },
      },
    );
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('<aside class="odv-footnotes" aria-label="Footnotes">');
    expect(html).toContain('<aside class="odv-endnotes" aria-label="Endnotes">');
    expect(html).toContain('Foot body');
    expect(html).toContain('End body');
    expect(html).toContain('class="odv-fnref"');
    expect(html).toContain('data-note-id="fn1" data-note-kind="footnote"');
    expect(html).toContain('data-note-id="en1" data-note-kind="endnote"');
  });

  it('emits odv-slide anchor ids for internal slide jumps', () => {
    const pres: PresentationIR = {
      ...presentationBase(),
      slides: [
        { index: 0, title: 'One', elements: [] },
        { index: 1, title: 'Two', elements: [] },
      ],
    };
    const { html } = renderDocumentToHtml(pres);
    expect(html).toContain('id="odv-slide-1"');
    expect(html).toContain('id="odv-slide-2"');
  });

  it('renders numbered academic headings as semantic <hN> elements in outline instead of <li>', () => {
    const doc = flowDoc([
      {
        ...para('Introduction'),
        headingLevel: 1,
        list: { listId: 'headings', level: 0, ordered: true, markerText: '1.' },
      },
      {
        ...para('Background'),
        headingLevel: 2,
        list: { listId: 'headings', level: 1, ordered: true, markerText: '1.1' },
      },
    ]);

    const { html, outline } = renderDocumentToHtml(doc);
    expect(html).toContain('<h1 ');
    expect(html).toContain('<h2 ');
    expect(html).toContain('<span class="odv-heading-marker" aria-hidden="true">1. </span>');
    expect(html).toContain('<span class="odv-heading-marker" aria-hidden="true">1.1 </span>');
    expect(html).not.toContain('<ol');
    expect(outline).toHaveLength(2);
    expect(outline[0]?.text).toBe('1. Introduction');
    expect(outline[1]?.text).toBe('1.1 Background');
  });

  it('renders PageSetup pageBorders and backgroundColor in page-sheet mode and ODP slides', () => {
    const doc: FlowDocumentIR = {
      ...flowDoc([]),
      sections: [
        {
          id: 'bordered-page',
          pageSetup: pageSetup({
            backgroundColor: '#fffbeb',
            pageBorders: {
              top: { widthPt: 1.5, style: 'solid', color: '#1e3a8a' },
              bottom: { widthPt: 1.5, style: 'solid', color: '#1e3a8a' },
            },
          }),
          blocks: [para('Certificate Body')],
        },
      ],
    };

    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('background-color: #fffbeb');
    expect(html).toContain('border-top: 1.5pt solid #1e3a8a');
    expect(html).toContain('border-bottom: 1.5pt solid #1e3a8a');

    const odpDeck: PresentationIR = {
      kind: 'presentation',
      format: 'odp',
      metadata: { title: 'ODP Seminar' },
      fonts: [],
      detectedScripts: ['Latin'],
      assets: {},
      diagnostics: [],
      slideWidthPt: 720,
      slideHeightPt: 405,
      slides: [
        {
          index: 0,
          title: 'ODP Intro',
          backgroundColor: '#f8fafc',
          elements: [
            {
              id: 'e1',
              xPt: 36,
              yPt: 36,
              widthPt: 600,
              heightPt: 60,
              zIndex: 0,
              content: { type: 'text', blocks: [para('OpenDocument Presentation Slide')] },
            },
          ],
        },
      ],
    };
    const odpHtml = renderDocumentToHtml(odpDeck).html;
    expect(odpHtml).toContain('id="odv-slide-1"');
    expect(odpHtml).toContain('OpenDocument Presentation Slide');
  });

  it('renders floating image layout classes and bidiOverride CSS', () => {
    const doc = flowDoc([
      para('', {}, [
        {
          kind: 'image',
          assetId: 'fig-center',
          alt: 'Centered figure',
          widthPt: 180,
          heightPt: 90,
          layout: { wrap: 'topAndBottom', align: 'center' },
        },
        {
          kind: 'image',
          assetId: 'fig-right',
          alt: 'Right floated figure',
          widthPt: 100,
          heightPt: 60,
          layout: { wrap: 'square', align: 'right' },
        },
        {
          kind: 'text',
          text: 'override',
          style: { direction: 'ltr', bidiOverride: true },
        },
      ]),
    ]);

    const { html } = renderDocumentToHtml(doc, {
      assetUrls: new Map([
        ['fig-center', 'blob:center'],
        ['fig-right', 'blob:right'],
      ]),
    });
    expect(html).toContain('class="odv-image odv-image-block odv-image-align-center"');
    expect(html).toContain('class="odv-image odv-image-float-right"');
    expect(html).toContain('unicode-bidi: bidi-override');
  });
});