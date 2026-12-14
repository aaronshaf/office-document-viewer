import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { BlockNode, BoxBorders, FlowDocumentIR, ImageNode, InlineNode } from '@office-document-viewer/core';
import { bordersToCss } from '../src/html/escape.js';
import { renderDocumentToHtml } from '../src/index.js';

function flowDoc(blocks: BlockNode[]): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [
      {
        id: 'main',
        pageSetup: {
          widthPt: 612,
          heightPt: 792,
          orientation: 'portrait',
          marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
          headerDistancePt: 36,
          footerDistancePt: 36,
          columns: 1,
          differentFirstPage: false,
          evenAndOddHeaders: false,
        },
        blocks,
      },
    ],
    footnotes: {},
  };
}

function para(children: InlineNode[], extra: Record<string, unknown> = {}): BlockNode {
  return { kind: 'paragraph', style: {}, pagination: {}, children, ...extra } as BlockNode;
}

const text = (t: string): InlineNode => ({ kind: 'text', text: t, style: {} });

describe('round 2A — hairline border floor', () => {
  it('clamps sub-pixel hairlines and preserves none / normal / thick widths', () => {
    const borders: BoxBorders = {
      top: { style: 'single', widthPt: 0.05, color: '#000000' },
      right: { style: 'none', widthPt: 1 },
      bottom: { style: 'single', widthPt: 2, color: '#112233' },
      left: { style: 'thick', widthPt: 0.5, color: '#000000' },
    };
    const css = bordersToCss(borders);
    expect(css).toContain('border-top: 0.5pt solid #000000');
    expect(css).toContain('border-right: none');
    expect(css).toContain('border-bottom: 2pt solid #112233');
    expect(css).toContain('border-left: 2pt solid #000000');
    expect(css).not.toContain('0.05pt');
  });
});

describe('round 2A — textbox frame grouping', () => {
  it('renders consecutive paragraphs with one frame id inside one wrapper', () => {
    const frame = {
      id: 'tb1',
      backgroundColor: '#fff7ed',
      borders: { top: { style: 'single', widthPt: 1, color: '#f97316' } },
      paddingPt: { top: 8, right: 12, bottom: 8, left: 12 },
      widthPt: 240,
      borderRadiusPt: 6,
    };
    const { html } = renderDocumentToHtml(
      flowDoc([
        para([text('One')], { textboxFrame: frame }),
        para([text('Two')], { textboxFrame: frame }),
        para([text('After')]),
      ]),
    );
    expect(html.match(/class="odv-textbox"/g)?.length).toBe(1);
    expect(html).toContain('data-textbox-id="tb1"');
    expect(html).toContain('background-color: #fff7ed');
    expect(html).toContain('border-top: 1pt solid #f97316');
    expect(html).toContain('border-radius: 6pt');
    expect(html).toContain('max-width: 240pt');
    expect(html).toContain('padding: 8pt 12pt 8pt 12pt');
    const box = html.slice(html.indexOf('<aside'), html.indexOf('</aside>'));
    expect(box).toContain('>One<');
    expect(box).toContain('>Two<');
    expect(box).not.toContain('After');
  });
});

describe('round 2A — tight float wrap polygon', () => {
  it('emits shape-outside polygon for tight floats with a wrapPolygon', () => {
    const img = {
      kind: 'image',
      assetId: 'x',
      alt: 'tight',
      layout: {
        wrap: 'tight',
        align: 'left',
        wrapPolygon: [
          { x: 0, y: 0 },
          { x: 1, y: 0.5 },
          { x: 0, y: 1 },
        ],
        wrapDistancePt: 4,
      },
    } as unknown as ImageNode;
    const { html } = renderDocumentToHtml(flowDoc([para([img])]));
    expect(html).toContain('shape-outside: polygon(0% 0%, 100% 50%, 0% 100%)');
    expect(html).toContain('shape-margin: 4pt');
  });

  it('omits shape-outside without a valid polygon', () => {
    const img: ImageNode = { kind: 'image', assetId: 'x', alt: 'a', layout: { wrap: 'tight', align: 'left' } };
    const { html } = renderDocumentToHtml(flowDoc([para([img])]));
    expect(html).not.toContain('shape-outside: polygon');
  });
});

describe('round 2A — web component async parsing', () => {
  it('loadBytes is async (parseDocumentAsync) and handles plain documents', async () => {
    const { OfficeDocumentViewerElement } = await import('../src/web-component.js');
    expect(OfficeDocumentViewerElement.prototype.loadBytes.constructor.name).toBe('AsyncFunction');
    const src = readFileSync(resolve(fileURLToPath(import.meta.url), '../../src/web-component.ts'), 'utf8');
    expect(src).toContain('parseDocumentAsync');
    expect(src).not.toMatch(/\bparseDocument\(/);
  });
});
