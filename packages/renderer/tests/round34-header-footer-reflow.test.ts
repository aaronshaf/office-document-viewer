import { describe, expect, it } from 'vitest';
import type { FlowDocumentIR, ParagraphBlock } from '@office-document-viewer/core';
import { getBaseStylesheet, renderDocumentToHtml } from '../src/index.js';

const rule = (css: string, sel: string): string => {
  const re = new RegExp(`(?:^|\\n)${sel.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`, 'g');
  return [...css.matchAll(re)].map((m) => m[1]).join('\n');
};

describe('header/footer CSS', () => {
  const css = getBaseStylesheet('light');
  it('has no artificial borders', () => {
    expect(rule(css, '.odv-header')).not.toContain('border');
    expect(rule(css, '.odv-footer')).not.toContain('border');
    expect(rule(css, '.odv-header')).toContain('margin-bottom: 0.4rem');
    expect(rule(css, '.odv-footer')).toContain('margin-top: 0.4rem');
  });
  it('reflow paragraphs avoid stretched justified gaps', () => {
    const r = rule(css, '.odv-mode-reflow .odv-paragraph');
    expect(r).toContain('text-align-last: start');
    expect(r).toContain('hyphens: auto');
    expect(r).toContain('overflow-wrap: break-word');
  });
});

describe('w:kern threshold', () => {
  const html = (kerningPt: number, fontSizePt: number): string => {
    const p: ParagraphBlock = {
      kind: 'paragraph', style: {}, pagination: {},
      children: [{ kind: 'text', text: 'a', style: { kerningPt, fontSizePt } }],
    };
    const doc: FlowDocumentIR = {
      kind: 'flow', format: 'docx', metadata: {}, fonts: [], detectedScripts: [], assets: {}, diagnostics: [],
      sections: [{
        id: 'main',
        pageSetup: {
          widthPt: 612, heightPt: 792, orientation: 'portrait',
          marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
          headerDistancePt: 36, footerDistancePt: 36, columns: 1,
          differentFirstPage: false, evenAndOddHeaders: false,
        },
        blocks: [p],
      }],
      footnotes: {},
    };
    return renderDocumentToHtml(doc).html;
  };
  it('normal at/above threshold', () => {
    expect(html(12, 12)).toContain('font-kerning: normal');
    expect(html(12, 14)).toContain('font-kerning: normal');
  });
  it('none below threshold or at 0', () => {
    expect(html(12, 10)).toContain('font-kerning: none');
    expect(html(0, 12)).toContain('font-kerning: none');
  });
});
