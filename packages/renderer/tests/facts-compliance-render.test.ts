import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  FontDescriptor,
  PageSetup,
  ParagraphBlock,
  ParagraphPaginationHints,
  RunStyle,
  TableBlock,
  TableRow,
} from '@office-document-viewer/core';
import {
  buildFontPlan,
  getBaseStylesheet,
  renderDocumentToHtml,
  resolveFontStack,
  resolveFontStackFromDescriptor,
} from '../src/index.js';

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

const para = (
  text: string,
  options: {
    style?: ParagraphBlock['style'];
    pagination?: ParagraphPaginationHints;
    headingLevel?: ParagraphBlock['headingLevel'];
    list?: ParagraphBlock['list'];
    children?: ParagraphBlock['children'];
  } = {},
): ParagraphBlock => ({
  kind: 'paragraph',
  style: options.style ?? {},
  pagination: options.pagination ?? {},
  ...(options.headingLevel !== undefined ? { headingLevel: options.headingLevel } : {}),
  ...(options.list !== undefined ? { list: options.list } : {}),
  children: options.children ?? [{ kind: 'text', text, style: {} }],
});

function flowDoc(
  blocks: readonly BlockNode[],
  overrides: Partial<FlowDocumentIR> = {},
  setup: PageSetup = pageSetup(),
): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    footnotes: {},
    sections: [{ id: 'main', pageSetup: setup, blocks }],
    ...overrides,
  };
}

describe('OOXML & ODF facts compliance rendering', () => {
  describe('1. wml.rPr.vertAlign & odf.text.position (superscript/subscript scaling)', () => {
    it('scales explicit fontSizePt by 0.65 with line-height: 0 without duplicate font-size or mutating style', () => {
      const supStyle: RunStyle = { verticalAlign: 'superscript', fontSizePt: 12 };
      const subStyle: RunStyle = { verticalAlign: 'subscript', fontSizePt: 11 };
      const doc = flowDoc([
        para('', {
          children: [
            { kind: 'text', text: 'R', style: { fontSizePt: 12 } },
            { kind: 'text', text: '2', style: supStyle },
            { kind: 'text', text: 'H', style: { fontSizePt: 11 } },
            { kind: 'text', text: '2', style: subStyle },
          ],
        }),
      ]);

      const { html } = renderDocumentToHtml(doc);
      expect(supStyle.fontSizePt).toBe(12);
      expect(subStyle.fontSizePt).toBe(11);

      const supMatch = /<span style="([^"]*)">2<\/span>/.exec(html);
      expect(supMatch).not.toBeNull();
      const supDecl = supMatch![1]!;
      expect(supDecl).toContain('font-size: 7.8pt');
      expect(supDecl).toContain('vertical-align: super');
      expect(supDecl).toContain('line-height: 0');
      expect(supDecl.match(/font-size:/g)).toHaveLength(1);

      expect(html).toContain('font-size: 7.15pt; vertical-align: sub; line-height: 0');
    });

    it('uses 0.65em when fontSizePt is omitted and leaves baseline unscaled', () => {
      const doc = flowDoc([
        para('', {
          children: [
            { kind: 'text', text: 'note', style: { verticalAlign: 'superscript' } },
            { kind: 'text', text: 'idx', style: { verticalAlign: 'subscript' } },
            { kind: 'text', text: 'base', style: { verticalAlign: 'baseline', fontSizePt: 12 } },
          ],
        }),
      ]);

      const { html } = renderDocumentToHtml(doc);
      expect(html).toContain('<span style="font-size: 0.65em; vertical-align: super; line-height: 0">note</span>');
      expect(html).toContain('<span style="font-size: 0.65em; vertical-align: sub; line-height: 0">idx</span>');
      expect(html).toContain('<span style="font-size: 12pt">base</span>');
    });
  });

  describe('2. wml.rPr.shd.precedence (highlight overrides shading)', () => {
    it('gives non-none highlight precedence over backgroundColor shading', () => {
      const doc = flowDoc([
        para('', {
          children: [
            {
              kind: 'text',
              text: 'highlighted',
              style: { highlight: '#ffff00', backgroundColor: '#cccccc' },
            },
            {
              kind: 'text',
              text: 'shaded-only',
              style: { highlight: 'none', backgroundColor: '#ddeeff' },
            },
          ],
        }),
      ]);

      const { html } = renderDocumentToHtml(doc);
      expect(html).toContain('<span style="background-color: #ffff00">highlighted</span>');
      expect(html).not.toContain('#cccccc');
      expect(html).toContain('<span style="background-color: #ddeeff">shaded-only</span>');
    });
  });

  describe('3. style.ooxml.order w:smallCaps', () => {
    it('emits valid CSS font-variant-caps: small-caps instead of invalid text-transform: small-caps', () => {
      const doc = flowDoc([
        para('', {
          children: [
            { kind: 'text', text: 'Small Caps', style: { textTransform: 'small-caps' } },
            { kind: 'text', text: 'Upper', style: { textTransform: 'uppercase' } },
          ],
        }),
      ]);

      const { html } = renderDocumentToHtml(doc);
      expect(html).toContain('<span style="font-variant-caps: small-caps">Small Caps</span>');
      expect(html).not.toContain('text-transform: small-caps');
      expect(html).toContain('<span style="text-transform: uppercase">Upper</span>');
    });
  });

  describe('4. odf.lo.toggle-import explicit bold: false / italic: false', () => {
    it('emits font-weight: normal and font-style: normal for explicit false toggles inside headings and th cells', () => {
      const table: TableBlock = {
        kind: 'table',
        columnWidthsPt: [200],
        rows: [
          {
            isHeader: true,
            cantSplit: false,
            cells: [
              {
                colSpan: 1,
                rowSpan: 1,
                blocks: [
                  para('', {
                    children: [
                      { kind: 'text', text: 'Unbolded header', style: { bold: false, italic: false } },
                    ],
                  }),
                ],
              },
            ],
          },
        ],
      };
      const doc = flowDoc([
        para('', {
          headingLevel: 2,
          children: [
            { kind: 'text', text: 'Regular ', style: { bold: false } },
            { kind: 'text', text: 'Upright', style: { italic: false } },
            { kind: 'text', text: 'Plain', style: {} },
          ],
        }),
        table,
      ]);

      const { html } = renderDocumentToHtml(doc);
      expect(html).toContain('<span style="font-weight: normal">Regular </span>');
      expect(html).toContain('<span style="font-style: normal">Upright</span>');
      expect(html).toContain('<span style="font-weight: normal; font-style: normal">Unbolded header</span>');
      expect(html).toContain('</span>Plain</h2>');
    });
  });

  describe('5. wml.trPr.tblHeader leading contiguous prefix only', () => {
    const makeRow = (label: string, isHeader: boolean): TableRow => ({
      isHeader,
      cantSplit: false,
      cells: [{ colSpan: 1, rowSpan: 1, blocks: [para(label)] }],
    });

    it('places only the leading contiguous isHeader rows in thead and keeps later isHeader rows in tbody in order', () => {
      const table: TableBlock = {
        kind: 'table',
        columnWidthsPt: [200],
        rows: [
          makeRow('Header 1', true),
          makeRow('Header 2', true),
          makeRow('Body 1', false),
          makeRow('Mid Header', true),
          makeRow('Body 2', false),
        ],
      };

      const { html } = renderDocumentToHtml(flowDoc([table]));
      const theadMatch = /<thead>([\s\S]*?)<\/thead>/.exec(html);
      const tbodyMatch = /<tbody>([\s\S]*?)<\/tbody>/.exec(html);
      expect(theadMatch).not.toBeNull();
      expect(tbodyMatch).not.toBeNull();

      const thead = theadMatch![1]!;
      const tbody = tbodyMatch![1]!;
      expect(thead).toContain('Header 1');
      expect(thead).toContain('Header 2');
      expect(thead).not.toContain('Mid Header');

      expect(tbody).toContain('Body 1');
      expect(tbody).toContain('Mid Header');
      expect(tbody).toContain('Body 2');
      expect(tbody.indexOf('Body 1')).toBeLessThan(tbody.indexOf('Mid Header'));
      expect(tbody.indexOf('Mid Header')).toBeLessThan(tbody.indexOf('Body 2'));
    });

    it('omits thead completely when row 0 is not a header even if later rows have isHeader: true', () => {
      const table: TableBlock = {
        kind: 'table',
        columnWidthsPt: [200],
        rows: [makeRow('First Body', false), makeRow('Later Header', true)],
      };

      const { html } = renderDocumentToHtml(flowDoc([table]));
      expect(html).not.toContain('<thead>');
      expect(html.indexOf('First Body')).toBeLessThan(html.indexOf('Later Header'));
    });
  });

  describe('6. wml.trPr.trHeight auto ignored & wml.trPr.cantSplit', () => {
    it('omits height when heightRule is auto, keeps atLeast/exact heights, and emits break-inside: avoid for cantSplit', () => {
      const table: TableBlock = {
        kind: 'table',
        columnWidthsPt: [200],
        rows: [
          {
            isHeader: false,
            cantSplit: false,
            heightPt: 40,
            heightRule: 'auto',
            cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('AutoRow')] }],
          },
          {
            isHeader: false,
            cantSplit: true,
            heightPt: 30,
            heightRule: 'atLeast',
            cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('AtLeastCantSplit')] }],
          },
          {
            isHeader: false,
            cantSplit: true,
            heightPt: 25,
            heightRule: 'exact',
            cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('ExactCantSplit')] }],
          },
        ],
      };

      const { html } = renderDocumentToHtml(flowDoc([table]));
      expect(html).toContain('<tr><td><p class="odv-paragraph">AutoRow</p></td></tr>');
      expect(html).toContain('<tr style="height: 30pt; break-inside: avoid"><td><p class="odv-paragraph">AtLeastCantSplit</p></td></tr>');
      expect(html).toContain('<tr style="height: 25pt; max-height: 25pt; break-inside: avoid"><td><p class="odv-paragraph">ExactCantSplit</p></td></tr>');
    });
  });

  describe('7. wml.pPr.keepNext, keepLines, pageBreakBefore', () => {
    it('emits CSS break hints on paragraphs, headings, and list items', () => {
      const doc = flowDoc([
        para('Chapter Start', {
          headingLevel: 1,
          pagination: { pageBreakBefore: true, keepNext: true },
        }),
        para('Keep together', {
          pagination: { keepLines: true },
        }),
        para('List entry', {
          pagination: { keepNext: true, keepLines: true },
          list: { listId: 'l1', level: 0, ordered: false, markerText: '' },
        }),
      ]);

      const { html } = renderDocumentToHtml(doc);
      expect(html).toMatch(/<h1[^>]*style="break-before: page; break-after: avoid"/);
      expect(html).toContain('<p class="odv-paragraph" style="break-inside: avoid">Keep together</p>');
      expect(html).toContain('<p class="odv-paragraph" style="break-after: avoid; break-inside: avoid">List entry</p>');
    });
  });

  describe('8. wml.tabs.default & wml.cols defaults (36pt / 720 twips)', () => {
    it('defaults --odv-tab-size to 36pt in base stylesheet and default column-gap to 36pt', () => {
      const css = getBaseStylesheet('light');
      expect(css).toContain('width: var(--odv-tab-size, 36pt);');
      expect(css).not.toContain('var(--odv-tab-size, 2em)');

      const doc = flowDoc([para('Two column body')], {}, pageSetup({ columns: 2 }));
      const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
      expect(html).toContain('column-count: 2; column-gap: 36pt');
    });
  });

  describe('9. wml.fonts.fallback (altNames + 20-hex-char PANOSE-1)', () => {
    it('parses 20-char OOXML hex PANOSE-1 and space-separated PANOSE-1 accurately', () => {
      // 20-char hex strings
      expect(resolveFontStack('CustomSerif', undefined, undefined, '02020603050405020304')).toBe(
        "'CustomSerif', serif",
      );
      expect(resolveFontStack('CustomSans', undefined, undefined, '020B0604020202020204')).toBe(
        "'CustomSans', sans-serif",
      );
      expect(resolveFontStack('CustomMono', undefined, undefined, '02070309020205020404')).toBe(
        "'CustomMono', monospace",
      );
      expect(resolveFontStack('CustomScript', undefined, undefined, '030F0702030302020204')).toBe(
        "'CustomScript', cursive",
      );
      expect(resolveFontStack('CustomDecor', undefined, undefined, '04020705040A02060702')).toBe(
        "'CustomDecor', fantasy",
      );

      // Space-separated numeric strings
      expect(resolveFontStack('SpaceSerif', undefined, undefined, '2 2 6 3 5 4 5 2 3 4')).toBe(
        "'SpaceSerif', serif",
      );
      expect(resolveFontStack('SpaceSans', undefined, undefined, '2 11 6 4 2 2 2 2 2 4')).toBe(
        "'SpaceSans', sans-serif",
      );
      expect(resolveFontStack('SpaceMono', undefined, undefined, '2 7 3 9 2 2 5 2 4 4')).toBe(
        "'SpaceMono', monospace",
      );
    });

    it('includes distinct descriptor.altNames right after primary name and classifies PANOSE in buildFontPlan', () => {
      const fonts: FontDescriptor[] = [
        {
          name: 'CorporateSerif',
          altNames: ['CorporateSerif', 'Garamond', 'garamond', 'Georgia'],
          panose1: '02020603050405020304',
        },
        {
          name: 'Calibri',
          altNames: ['MyCalibriAlt', 'Carlito'],
        },
      ];

      expect(resolveFontStackFromDescriptor(fonts[0]!)).toBe(
        "'CorporateSerif', 'Garamond', 'Georgia', serif",
      );
      expect(resolveFontStackFromDescriptor(fonts[1]!)).toBe(
        "'Calibri', 'MyCalibriAlt', 'Carlito', 'Liberation Sans', system-ui, sans-serif",
      );

      const doc = flowDoc(
        [
          para('', {
            children: [{ kind: 'text', text: 'Branded', style: { fontFamily: 'CorporateSerif' } }],
          }),
        ],
        { fonts },
      );

      const plan = buildFontPlan(doc);
      expect(plan[0]?.source).toBe('panose-fallback');
      expect(plan[0]?.resolvedStack).toBe("'CorporateSerif', 'Garamond', 'Georgia', serif");

      const { html } = renderDocumentToHtml(doc);
      expect(html).toContain("font-family: &#39;CorporateSerif&#39;, &#39;Garamond&#39;, &#39;Georgia&#39;, serif");
    });
  });

  describe('10. wml.drawing.srcRect true crop-to-fill', () => {
    it('wraps cropped image with explicit dimensions in .odv-image-crop with scaled img and negative margin offsets', () => {
      const doc = flowDoc([
        para('', {
          children: [
            {
              kind: 'image',
              assetId: 'img-1',
              alt: 'Chart crop',
              widthPt: 200,
              heightPt: 100,
              crop: { topPct: 10, rightPct: 10, bottomPct: 40, leftPct: 20 },
            },
          ],
        }),
      ]);

      const { html, css } = renderDocumentToHtml(doc, {
        assetUrls: new Map([['img-1', 'blob:chart']]),
      });

      expect(css).toContain('.odv-image-crop > .odv-image');
      expect(html).toContain(
        '<span class="odv-image-crop" style="display: inline-block; overflow: hidden; width: 200pt; height: 100pt; position: relative; vertical-align: bottom">',
      );
      expect(html).toContain(
        '<img class="odv-image" src="blob:chart" alt="Chart crop" style="display: block; max-width: none; width: 142.86%; height: 200%; margin-left: -57.14pt; margin-top: -20pt" />',
      );
      expect(html).not.toContain('clip-path:');
    });

    it('preserves layout classes and transforms on crop wrapper and falls back cleanly without explicit dimensions', () => {
      const doc = flowDoc([
        para('', {
          children: [
            {
              kind: 'image',
              assetId: 'img-float',
              alt: 'Float crop',
              widthPt: 100,
              heightPt: 60,
              rotationDeg: 90,
              crop: { topPct: 25, rightPct: 25, bottomPct: 25, leftPct: 25 },
              layout: { wrap: 'square', align: 'right' },
            },
            {
              kind: 'image',
              assetId: 'img-nodim',
              alt: 'No dim crop',
              crop: { topPct: 10, rightPct: 10, bottomPct: 10, leftPct: 10 },
            },
          ],
        }),
      ]);

      const { html } = renderDocumentToHtml(doc, {
        assetUrls: new Map([
          ['img-float', 'blob:float'],
          ['img-nodim', 'blob:nodim'],
        ]),
      });

      expect(html).toContain('<span class="odv-image-crop odv-image-float-right"');
      expect(html).toContain('transform: rotate(90deg)');
      expect(html).toContain('width: 200%; height: 200%; margin-left: -50pt; margin-top: -30pt');
      expect(html).toContain('clip-path: inset(10% 10% 10% 10%)');
      expect(html).not.toMatch(/NaN|Infinity/);
    });
  });

  describe('11. TOC hyperlink dot-leaders, custom list alignment & empty decorative textbox suppression', () => {
    it('applies odv-has-tab-leader and odv-link-tab-leader when a tab leader is inside a TOC hyperlink', () => {
      const tocPara = para('', {
        style: { tabStops: [{ positionPt: 468, alignment: 'right', leader: 'dot' }] },
        children: [
          {
            kind: 'hyperlink',
            href: '#_Toc1',
            external: false,
            children: [
              { kind: 'text', text: 'Section 1', style: {} },
              { kind: 'tab' },
              { kind: 'text', text: '12', style: {} },
            ],
          },
        ],
      });
      const { html, css } = renderDocumentToHtml(flowDoc([tocPara]));
      expect(css).toContain('.odv-root a.odv-link-tab-leader');
      expect(html).toContain('class="odv-paragraph odv-has-tab-leader"');
      expect(html).toContain('class="odv-link-tab-leader" href="#_Toc1"');
      expect(html).toContain('odv-tab-leader-dot');
    });

    it('positions custom list markers cleanly via padding-inline-start + marker min-width without double-indenting inner <p>', () => {
      const items = [
        para('Level 0 item', {
          style: { indentLeftPt: 36, firstLineIndentPt: -18 },
          list: { listId: 'L1', level: 0, ordered: true, markerText: '1)' },
        }),
        para('Level 1 item', {
          style: { indentLeftPt: 72, firstLineIndentPt: -18 },
          list: { listId: 'L1', level: 1, ordered: true, markerText: 'a)' },
        }),
      ];
      const { html } = renderDocumentToHtml(flowDoc(items));
      expect(html).toContain('<div class="odv-list-row" style="padding-inline-start: 18pt">');
      expect(html).toContain('<div class="odv-list-row" style="padding-inline-start: 54pt">');
      expect(html).toContain('<span class="odv-list-marker" aria-hidden="true" style="min-width: 18pt">a)</span>');
      // Inner <p> must NOT repeat padding-left: 72pt or text-indent: -18pt
      expect(html).not.toContain('padding-left: 72pt');
      expect(html).not.toContain('text-indent: -18pt');
    });

    it('omits empty unstyled decorative odv-textbox cards while keeping content-bearing and explicitly styled textboxes', () => {
      const doc = flowDoc([
        { ...para('   '), textboxFrame: { id: 'tb-empty', widthPt: 200 } },
        { ...para('Callout body'), textboxFrame: { id: 'tb-content', widthPt: 200 } },
        { ...para(''), textboxFrame: { id: 'tb-bar', widthPt: 200, backgroundColor: '#4472c4' } },
      ]);
      const { html } = renderDocumentToHtml(doc);
      expect(html).toContain('Callout body');
      expect(html).toContain('background-color: #4472c4');
      // Only 2 <aside class="odv-textbox"> elements (tb-empty is omitted)
      expect((html.match(/<aside class="odv-textbox"/g) ?? []).length).toBe(2);
    });
  });

  describe('12. Inline math text-indent reset, uniform margin line numbers, WMF/EMF fallback & empty header/footer suppression', () => {
    it('resets text-indent on .odv-math and locks .odv-line-numbered::before to uniform 8.5pt tabular numerals', () => {
      const css = getBaseStylesheet('light');
      expect(css).toMatch(/\.odv-math\s*\{[^}]*text-indent:\s*0;/);
      expect(css).toMatch(/\.odv-line-numbered::before\s*\{[^}]*font-size:\s*8\.5pt;[^}]*font-weight:\s*400;[^}]*text-indent:\s*0;/);
    });

    it('renders non-browser-decodable WMF/EMF assets as accessible .odv-image-placeholder instead of broken <img> tags', () => {
      const doc = flowDoc(
        [
          para('', {
            children: [
              { kind: 'image', assetId: 'img:wmf1', alt: '', widthPt: 120, heightPt: 60 },
              { kind: 'image', assetId: 'img:png1', alt: 'Diagram', widthPt: 120, heightPt: 60 },
            ],
          }),
        ],
        {
          assets: {
            'img:wmf1': { id: 'img:wmf1', mimeType: 'image/x-wmf', bytes: new Uint8Array([1, 2, 3, 4]) },
            'img:png1': { id: 'img:png1', mimeType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]) },
          },
        },
      );
      const { html } = renderDocumentToHtml(doc, {
        assetUrls: new Map([
          ['img:wmf1', 'blob:wmf1'],
          ['img:png1', 'blob:png1'],
        ]),
      });
      expect(html).not.toContain('src="blob:wmf1"');
      expect(html).toContain('odv-image-placeholder');
      expect(html).toContain('[WMF figure]');
      expect(html).toContain('src="blob:png1"');
    });

    it('omits empty whitespace-only headers and footers so no phantom divider rules render', () => {
      const base = flowDoc([para('Body')]);
      const doc: FlowDocumentIR = {
        ...base,
        sections: [
          {
            ...base.sections[0]!,
            header: { defaultBlocks: [para('   ')] },
            footer: { defaultBlocks: [para('Page 1')] },
          },
        ],
      };
      const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
      expect(html).not.toContain('<header class="odv-header">');
      expect(html).toContain('<footer class="odv-footer">');
      expect(html).toContain('Page 1');
    });
  });
});
