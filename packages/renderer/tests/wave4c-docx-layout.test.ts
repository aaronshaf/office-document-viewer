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

describe('Wave 4C: wml.tabs.hangingIndentImplicitStop (plain tabs)', () => {
  it('renders a hanging-prefix slot for a single plain tab at w:left', () => {
    const entry = para({
      style: {
        indentLeftPt: 56.7,
        firstLineIndentPt: -21.25,
        tabStops: [{ positionPt: 56.7, alignment: 'left' }],
      },
      children: [
        { kind: 'text', text: '1.1', style: {} },
        { kind: 'tab' },
        { kind: 'text', text: 'Plain hanging body', style: {} },
      ],
    });

    const { html } = renderDocumentToHtml(flowDoc([entry]));
    expect(html).toContain('odv-tab-hanging-prefix');
    expect(html).toContain('min-width: 21.25pt');
    expect(html).toContain('odv-tab-leader-text');
    expect(html).not.toContain('text-indent: -21.25pt');
    expect(html).not.toMatch(/odv-tab-hanging-prefix[\s\S]*odv-inline-tab[^>]*>\s*<\/span>/);
  });
});

describe('Wave 4C: wml.footnotes.interNoteSpacing (reflow)', () => {
  it('uses margin: 0 on reflow footnote list items', () => {
    const css = getBaseStylesheet('light');
    expect(css).toMatch(/\.odv-mode-reflow \.odv-footnotes li[^{]*\{[^}]*margin:\s*0;/);
    expect(css).toMatch(/\.odv-mode-reflow \.odv-endnotes li[^{]*\{[^}]*margin:\s*0;/);
  });
});