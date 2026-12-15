import { describe, expect, it } from 'vitest';
import type { FlowDocumentIR, ParagraphBlock } from '@office-document-viewer/core';
import { getBaseStylesheet, renderDocumentToHtml } from '../src/index.js';

const para = (options: {
  style?: ParagraphBlock['style'];
  children: ParagraphBlock['children'];
}): ParagraphBlock => ({
  kind: 'paragraph',
  style: options.style ?? {},
  pagination: {},
  children: options.children,
});

function flowDoc(blocks: ParagraphBlock[]): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    footnotes: {},
    sections: [
      {
        id: 's1',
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
  };
}

describe('TOC hanging-indent tab-leader layout', () => {
  it('renders hanging prefix + merged title flex without inherited negative text-indent', () => {
    const toc2 = para({
      style: {
        indentLeftPt: 56.7,
        firstLineIndentPt: -21.25,
        tabStops: [
          { positionPt: 56.7, alignment: 'left' },
          { positionPt: 382.75, alignment: 'right', leader: 'dot' },
        ],
      },
      children: [
        {
          kind: 'hyperlink',
          href: '#_Toc2',
          external: false,
          children: [
            { kind: 'text', text: '1.1', style: {} },
            { kind: 'tab' },
            { kind: 'text', text: 'Header title', style: {} },
            { kind: 'tab' },
            { kind: 'text', text: '9', style: {} },
          ],
        },
      ],
    });

    const { html, css } = renderDocumentToHtml(flowDoc([toc2]));
    expect(html).toContain('odv-has-tab-leader');
    expect(html).toContain('odv-link-tab-leader');
    expect(html).toContain('odv-tab-hanging-prefix');
    expect(html).toContain('odv-tab-leader-text');
    expect(html).toContain('odv-tab-leader-dot');
    expect(html).toContain('min-width: 21.25pt');
    expect(html).not.toContain('text-indent: -21.25pt');
    expect(html).not.toMatch(/odv-tab-hanging-prefix[\s\S]*odv-inline-tab[^>]*>\s*<\/span>\s*<\/span>/);
    expect(css).toContain('.odv-root a.odv-link-tab-leader > *');
    expect(css).toMatch(/text-indent:\s*0;/);
  });

  it('uses page-footnotes list items without synthetic vertical gaps', () => {
    const css = getBaseStylesheet('light');
    expect(css).toMatch(/\.odv-page-footnotes li\s*\{[^}]*margin:\s*0;/);
    expect(css).toContain('.odv-footnotes:not(.odv-page-footnotes) .odv-paragraph');
  });
});