import { describe, expect, it } from 'vitest';
import { fromPdfJsPage } from '../src/adapters/pdfjs.js';
import { svgPathToPrimitives } from '../src/adapters/svgPaths.js';
import { renderAccessibleHtml } from '../src/renderHtml.js';
import type { PdfA11yDocument, PdfA11yProvenance } from '../src/types.js';

const prov = (over: Partial<PdfA11yProvenance> & Pick<PdfA11yProvenance, 'bbox'>): PdfA11yProvenance => ({
  source: 'inferred',
  confidence: 0.9,
  rule: 'test',
  pageNumber: 1,
  bbox: over.bbox,
  spanIds: [],
  ...over,
});

describe('svgPathToPrimitives', () => {
  it('classifies horizontal rules and closed rectangles', () => {
    const horiz = svgPathToPrimitives('M 10 50 L 200 50', { strokeWidthPt: 1 });
    expect(horiz[0]?.kind).toBe('h-line');

    const rect = svgPathToPrimitives('M 0 0 L 100 0 L 100 20 L 0 20 Z', { filled: true });
    expect(rect[0]?.kind).toBe('rect');
  });

  it('returns curve-bbox for curved subpaths', () => {
    const curved = svgPathToPrimitives('M 0 0 C 20 40 80 40 100 0', { strokeWidthPt: 1 });
    expect(curved[0]?.kind).toBe('curve-bbox');
    expect(curved[0]?.bbox.x1).toBeGreaterThan(curved[0]!.bbox.x0);
  });
});

describe('fromPdfJsPage', () => {
  it('converts bottom-up transforms and annotation rects to top-down geometry', () => {
    const page = fromPdfJsPage({
      pageNumber: 1,
      widthPt: 612,
      heightPt: 792,
      textContent: {
        items: [
          {
            str: 'Hi',
            transform: [12, 0, 0, 12, 72, 720],
            width: 14,
            fontName: 'Helvetica',
          },
        ],
      },
      annotations: [
        {
          subtype: 'Widget',
          fieldType: 'Tx',
          fieldName: 'name',
          alternativeText: 'Your name',
          rect: [10, 760, 110, 780],
        },
      ],
    });
    expect(page.spans[0]?.yPt).toBe(72);
    expect(page.spans[0]?.fontSizePt).toBe(12);
    expect(page.widgets?.[0]?.tuLabel).toBe('Your name');
    expect(page.widgets?.[0]?.rect.y0).toBeLessThan(page.widgets![0]!.rect.y1);
  });
});

describe('renderAccessibleHtml', () => {
  const doc: PdfA11yDocument = {
    title: 'T',
    lang: 'en',
    summary: {
      source: 'inferred',
      multiColumnPages: 0,
      artifactsFiltered: 0,
      headingsInferred: 1,
      listsInferred: 0,
      tablesInferred: 0,
      codeBlocksInferred: 0,
      footnotesInferred: 1,
      formLabelsInferred: 0,
      figuresInferred: 0,
    },
    pages: [
      {
        pageNumber: 1,
        widthPt: 612,
        heightPt: 792,
        multiColumn: false,
        spanOrder: [],
        blocks: [
          {
            kind: 'heading',
            level: 2,
            text: 'Title',
            inlines: [{ kind: 'text', text: 'Title' }],
            provenance: prov({ bbox: { x0: 0, y0: 0, x1: 100, y1: 20 }, rule: 'font-tier' }),
          },
          {
            kind: 'paragraph',
            text: 'Body & copy',
            inlines: [{ kind: 'text', text: 'Body & copy' }],
            provenance: prov({ bbox: { x0: 0, y0: 30, x1: 200, y1: 50 }, source: 'author', confidence: 1, rule: 'author' }),
          },
          {
            kind: 'list',
            ordered: false,
            items: [
              {
                level: 1,
                text: 'One',
                inlines: [{ kind: 'text', text: 'One' }],
                provenance: prov({ bbox: { x0: 0, y0: 60, x1: 50, y1: 70 } }),
              },
            ],
            provenance: prov({ bbox: { x0: 0, y0: 60, x1: 50, y1: 80 }, rule: 'list-bullet' }),
          },
          {
            kind: 'table',
            caption: 'Sales',
            rows: [
              {
                isHeaderRow: true,
                cells: [
                  {
                    text: 'Q',
                    inlines: [{ kind: 'text', text: 'Q' }],
                    isHeader: true,
                    scope: 'col',
                    bbox: { x0: 0, y0: 100, x1: 20, y1: 120 },
                  },
                  {
                    text: 'Amt',
                    inlines: [{ kind: 'text', text: 'Amt' }],
                    isHeader: true,
                    scope: 'col',
                    bbox: { x0: 25, y0: 100, x1: 60, y1: 120 },
                  },
                ],
              },
              {
                isHeaderRow: false,
                cells: [
                  {
                    text: '1',
                    inlines: [{ kind: 'text', text: '1' }],
                    isHeader: false,
                    bbox: { x0: 0, y0: 125, x1: 20, y1: 145 },
                  },
                  {
                    text: '9',
                    inlines: [{ kind: 'text', text: '9' }],
                    isHeader: false,
                    bbox: { x0: 25, y0: 125, x1: 60, y1: 145 },
                  },
                ],
              },
            ],
            provenance: prov({ bbox: { x0: 0, y0: 100, x1: 60, y1: 145 }, rule: 'vector-grid-table' }),
          },
          {
            kind: 'code-block',
            lines: ['const x = 1;', 'console.log(x);'],
            text: 'const x = 1;\nconsole.log(x);',
            provenance: prov({ bbox: { x0: 0, y0: 160, x1: 200, y1: 200 }, rule: 'mono-block' }),
          },
          {
            kind: 'figure',
            id: 'fig1',
            figureKind: 'diagram',
            alt: 'Chart',
            caption: 'Revenue',
            provenance: prov({ bbox: { x0: 0, y0: 220, x1: 120, y1: 320 }, rule: 'figure-caption' }),
          },
        ],
        artifacts: [],
        widgets: [],
        figures: [],
        footnotes: [
          {
            kind: 'footnote',
            id: 'fn1',
            marker: '1',
            text: 'See source',
            inlines: [
              { kind: 'text', text: 'See ' },
              { kind: 'link', text: 'source', href: 'https://example.com/doc' },
            ],
            provenance: prov({ bbox: { x0: 0, y0: 700, x1: 100, y1: 720 }, rule: 'footnote-marker' }),
          },
        ],
      },
    ],
  };

  it('emits semantic-flow HTML with provenance and escapes unsafe href schemes', () => {
    const html = renderAccessibleHtml(doc);
    expect(html).toContain('<article class="pdf-a11y-doc" lang="en">');
    expect(html).toContain('<section class="pdf-a11y-page" data-page="1" aria-label="Page 1">');
    expect(html).toContain('<h2 data-a11y-source="inferred"');
    expect(html).toContain('Body &amp; copy');
    expect(html).toContain('<table');
    expect(html).toContain('<th scope="col">');
    expect(html).toContain('<pre data-a11y-source="inferred"');
    expect(html).toContain('const x = 1;');
    expect(html).toContain('console.log(x);</code></pre>');
    expect(html).toContain('role="doc-footnote" id="fn1"');
    expect(html).toContain('href="https://example.com/doc"');
    expect(html).not.toContain('javascript:');
  });

  it('degrades low-confidence structures to paragraphs', () => {
    const low: PdfA11yDocument = {
      ...doc,
      pages: [
        {
          ...doc.pages[0]!,
          blocks: [
            {
              kind: 'heading',
              level: 1,
              text: 'Weak',
              inlines: [{ kind: 'text', text: 'Weak' }],
              provenance: prov({ bbox: { x0: 0, y0: 0, x1: 10, y1: 10 }, confidence: 0.2 }),
            },
          ],
          footnotes: [],
        },
      ],
    };
    const html = renderAccessibleHtml(low, { minConfidence: 0.6 });
    expect(html).toContain('data-a11y-confidence="0.2"');
    expect(html).not.toContain('<h1');
  });

  it('emits spatial-overlay landmarks positioned by bbox', () => {
    const overlayDoc: PdfA11yDocument = {
      ...doc,
      pages: [
        {
          ...doc.pages[0]!,
          blocks: [doc.pages[0]!.blocks.find((b) => b.kind === 'figure')!],
          widgets: [
            {
              id: 'w1',
              fieldType: 'text',
              rect: { x0: 50, y0: 400, x1: 150, y1: 420 },
              label: 'Name',
              source: 'author',
              confidence: 1,
              rule: 'tu-author',
            },
          ],
          footnotes: [],
        },
      ],
    };
    const html = renderAccessibleHtml(overlayDoc, { mode: 'spatial-overlay' });
    expect(html).toContain('class="pdf-a11y-page pdf-a11y-overlay"');
    expect(html).toMatch(/left:0pt;top:220pt;width:120pt;height:100pt/);
    expect(html).toContain('aria-label="Name"');
  });
});