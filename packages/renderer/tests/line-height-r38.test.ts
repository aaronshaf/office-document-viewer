import { describe, expect, it } from 'vitest';
import type { BlockNode, FlowDocumentIR, PageSetup, ParagraphBlock } from '@office-document-viewer/core';
import { getBaseStylesheet, renderDocumentToHtml } from '../src/index.js';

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
    headingLevel?: ParagraphBlock['headingLevel'];
    children?: ParagraphBlock['children'];
  } = {},
): ParagraphBlock => ({
  kind: 'paragraph',
  style: options.style ?? {},
  pagination: {},
  ...(options.headingLevel !== undefined ? { headingLevel: options.headingLevel } : {}),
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

function openTag(html: string, needle: string): string {
  const idx = html.indexOf(needle);
  expect(idx).toBeGreaterThan(-1);
  const end = html.indexOf('>', idx);
  return html.slice(idx, end + 1);
}

describe('r38 paragraph line-height physics', () => {
  describe('auto / font-metric scaling', () => {
    it('scales 1.0× Times New Roman (and the default family) to unitless 1.15', () => {
      const times = flowDoc([
        para('t', {
          style: { lineHeight: 1, lineHeightRule: 'auto' },
          children: [{ kind: 'text', text: 't', style: { fontFamily: 'Times New Roman' } }],
        }),
      ]);
      const fallback = flowDoc([para('t', { style: { lineHeight: 1 } })]);
      expect(renderDocumentToHtml(times).html).toContain('line-height: 1.15');
      expect(renderDocumentToHtml(fallback).html).toContain('line-height: 1.15');
    });

    it('scales 1.0× Calibri to 1.22 and CJK families to 1.25', () => {
      const calibri = flowDoc([
        para('c', {
          style: { lineHeight: 1, lineHeightRule: 'auto' },
          children: [{ kind: 'text', text: 'c', style: { fontFamily: 'Calibri' } }],
        }),
      ]);
      const cjk = flowDoc([
        para('j', {
          style: { lineHeight: 1 },
          children: [{ kind: 'text', text: 'j', style: { fontFamily: 'Yu Gothic' } }],
        }),
      ]);
      expect(renderDocumentToHtml(calibri).html).toContain('line-height: 1.22');
      expect(renderDocumentToHtml(cjk).html).toContain('line-height: 1.25');
    });

    it('reads the first non-empty fontFamily through a hyperlink', () => {
      const doc = flowDoc([
        para('', {
          style: { lineHeight: 1 },
          children: [
            {
              kind: 'hyperlink',
              href: 'https://example.com',
              external: true,
              children: [{ kind: 'text', text: 'link', style: { fontFamily: 'Calibri' } }],
            },
          ],
        }),
      ]);
      expect(renderDocumentToHtml(doc).html).toContain('line-height: 1.22');
    });

    it('emits unitless 1 when compat.noLeading is true', () => {
      const doc = flowDoc(
        [
          para('n', {
            style: { lineHeight: 1, lineHeightRule: 'auto' },
            children: [{ kind: 'text', text: 'n', style: { fontFamily: 'Calibri' } }],
          }),
        ],
        { compat: { noLeading: true } },
      );
      expect(renderDocumentToHtml(doc).html).toContain('line-height: 1');
      expect(renderDocumentToHtml(doc).html).not.toContain('line-height: 1.22');
    });

    it('scales 1.5× Times New Roman to 1.725', () => {
      const doc = flowDoc([
        para('t', {
          style: { lineHeight: 1.5, lineHeightRule: 'auto' },
          children: [{ kind: 'text', text: 't', style: { fontFamily: 'Times New Roman' } }],
        }),
      ]);
      expect(renderDocumentToHtml(doc).html).toContain('line-height: 1.725');
    });

    it('clamps a zero auto multiplier so text stays legible', () => {
      const doc = flowDoc([para('z', { style: { lineHeight: 0, lineHeightRule: 'auto' } })]);
      expect(renderDocumentToHtml(doc).html).toContain('line-height: 1');
    });
  });

  describe('exact locking', () => {
    it('emits a locked pt line box, odv-lh-exact, and --odv-exact-lh', () => {
      const doc = flowDoc([
        para('e', { style: { lineHeightRule: 'exact', lineHeightPt: 14 } }),
      ]);
      const html = renderDocumentToHtml(doc).html;
      const tag = openTag(html, '<p ');
      expect(tag).toContain('line-height: 14pt');
      expect(tag).toContain('odv-lh-exact');
      expect(tag).toContain('--odv-exact-lh: 14pt');
      expect(tag).toContain('data-line-height-rule="exact"');
    });
  });

  describe('atLeast floor vs expansion', () => {
    it('keeps a 12pt atLeast floor for a 10pt run (10 × 1.15 = 11.5)', () => {
      const doc = flowDoc([
        para('a', {
          style: { lineHeightRule: 'atLeast', lineHeightPt: 12 },
          children: [{ kind: 'text', text: 'a', style: { fontSizePt: 10 } }],
        }),
      ]);
      expect(renderDocumentToHtml(doc).html).toContain('line-height: 12pt');
    });

    it('expands a 12pt atLeast paragraph for a 24pt run to 27.6pt', () => {
      const doc = flowDoc([
        para('a', {
          style: { lineHeightRule: 'atLeast', lineHeightPt: 12 },
          children: [{ kind: 'text', text: 'a', style: { fontSizePt: 24 } }],
        }),
      ]);
      expect(renderDocumentToHtml(doc).html).toContain('line-height: 27.6pt');
    });
  });

  describe('section line grid', () => {
    it('snaps auto spacing up to a whole multiple of lineGridPitchPt when snapToGrid is omitted', () => {
      const doc = flowDoc(
        [para('g', { style: { lineHeight: 1, lineHeightRule: 'auto' } })],
        {},
        pageSetup({ lineGridPitchPt: 18 }),
      );
      // 11pt × 1.15 = 12.65 → ceil to 18
      expect(renderDocumentToHtml(doc).html).toContain('line-height: 18pt');
    });

    it('snaps when snapToGrid is true', () => {
      const doc = flowDoc(
        [para('g', { style: { lineHeight: 1, snapToGrid: true } })],
        {},
        pageSetup({ lineGridPitchPt: 18 }),
      );
      expect(renderDocumentToHtml(doc).html).toContain('line-height: 18pt');
    });

    it('bypasses the grid when snapToGrid is false', () => {
      const doc = flowDoc(
        [para('g', { style: { lineHeight: 1, snapToGrid: false } })],
        {},
        pageSetup({ lineGridPitchPt: 18 }),
      );
      const html = renderDocumentToHtml(doc).html;
      expect(html).toContain('line-height: 1.15');
      expect(html).not.toContain('line-height: 18pt');
    });
  });

  describe('ODF lineSpacingExtraPt', () => {
    it('adds extra gap onto the natural line box', () => {
      const doc = flowDoc([
        para('x', {
          style: { lineSpacingExtraPt: 4 },
          children: [{ kind: 'text', text: 'x', style: { fontSizePt: 11 } }],
        }),
      ]);
      // 11 × 1.15 + 4 = 16.65
      expect(renderDocumentToHtml(doc).html).toContain('line-height: 16.65pt');
    });
  });

  describe('textVerticalAlign', () => {
    it('maps center → data-text-valign="middle" and emits top/bottom/baseline', () => {
      const doc = flowDoc([
        para('c', { style: { textVerticalAlign: 'center' } }),
        para('t', { style: { textVerticalAlign: 'top' } }),
        para('b', { style: { textVerticalAlign: 'bottom' } }),
        para('l', { style: { textVerticalAlign: 'baseline' } }),
        para('a', { style: { textVerticalAlign: 'auto' } }),
        para('u'),
      ]);
      const html = renderDocumentToHtml(doc).html;
      expect(html).toContain('data-text-valign="middle"');
      expect(html).toContain('data-text-valign="top"');
      expect(html).toContain('data-text-valign="bottom"');
      expect(html).toContain('data-text-valign="baseline"');
      expect(html).not.toContain('data-text-valign="auto"');
      expect((html.match(/data-text-valign=/g) ?? []).length).toBe(4);
    });
  });

  describe('defaults', () => {
    it('omits line-height when neither multiplier, pt, extra, nor grid apply', () => {
      const html = renderDocumentToHtml(flowDoc([para('plain')])).html;
      const tag = openTag(html, '<p ');
      expect(tag).not.toContain('line-height');
    });
  });

  describe('stylesheet sanity', () => {
    it('keeps dyslexia/print rules intact and uses well-formed attribute selectors', () => {
      const css = getBaseStylesheet('light');
      expect(css).toContain("[data-dyslexia='true']");
      expect(css).toContain('@media print');
      expect(css).toContain("[data-text-valign='top']");
      expect(css).toContain("[data-text-valign='middle']");
      expect(css).toContain('max-height: var(--odv-exact-lh)');
      expect(css).not.toContain('\\"');
      expect(css).not.toContain('[style$="line-height: 1"]');
    });
  });
});
