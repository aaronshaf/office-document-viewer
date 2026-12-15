import { describe, expect, it } from 'vitest';
import type { FlowDocumentIR } from '@office-document-viewer/core';

import {
  deriveDarkHighlightColor,
  ensureDarkHighlightForeground,
  parseCssColorToRgb,
  rgbToOklch,
  wcagContrastRatio,
  type RgbTuple,
} from '../src/html/color.js';
import { getBaseStylesheet, renderDocumentToHtml } from '../src/index.js';

const DARK_INK: RgbTuple = [236, 234, 228]; // #eceae4
const DARK_PAPER: RgbTuple = [30, 34, 44]; // #1e222c
const HC_DARK_INK: RgbTuple = [255, 255, 255]; // #ffffff

const OOXML_HIGHLIGHTS = [
  'yellow',
  'green',
  'cyan',
  'magenta',
  'blue',
  'red',
  'darkBlue',
  'darkCyan',
  'darkGreen',
  'darkMagenta',
  'darkRed',
  'darkYellow',
  'darkGray',
  'lightGray',
  'black',
  'white',
  '#ffff00',
  '#00ffff',
  '#ffc0cb',
  '#e5e7eb',
] as const;

function hueDeltaDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

describe('OKLCH dark-mode highlight derivation', () => {
  it.each(OOXML_HIGHLIGHTS)('derives WCAG AA (>= 5.5:1) dark highlight for %s', (raw) => {
    const derived = deriveDarkHighlightColor(raw, 'dark');
    expect(derived).toBeDefined();
    const contrast = wcagContrastRatio(derived!.rgb, DARK_INK);
    expect(contrast, `${raw} -> ${derived!.backgroundColor} contrast vs dark ink`).toBeGreaterThanOrEqual(5.5);
    expect(wcagContrastRatio(derived!.rgb, DARK_PAPER)).toBeGreaterThanOrEqual(1.3);
  });

  it.each(OOXML_HIGHLIGHTS)('derives WCAG AAA (>= 7.5:1) high-contrast-dark highlight for %s', (raw) => {
    const derived = deriveDarkHighlightColor(raw, 'high-contrast-dark');
    expect(derived).toBeDefined();
    const contrast = wcagContrastRatio(derived!.rgb, HC_DARK_INK);
    expect(contrast, `${raw} -> ${derived!.backgroundColor} contrast vs white ink`).toBeGreaterThanOrEqual(7.5);
  });

  it('preserves perceptual OKLCH hue across distinct highlight colors', () => {
    for (const color of ['#ffff00', '#00ffff', '#00ff00', '#ff69b4', '#ff0000', '#2563eb']) {
      const srcHue = rgbToOklch(parseCssColorToRgb(color)!).h;
      const derived = deriveDarkHighlightColor(color, 'dark')!;
      const dstHue = rgbToOklch(derived.rgb).h;
      expect(hueDeltaDeg(srcHue, dstHue), `${color} hue drift`).toBeLessThan(20);
    }
  });

  it('keeps chromatic foreground colors readable on dark highlights while dropping dark black ink', () => {
    const yellowDark = deriveDarkHighlightColor('#ffff00', 'dark')!;
    expect(ensureDarkHighlightForeground('#000000', yellowDark.rgb, 'dark')).toBeUndefined();

    const liftedNavy = ensureDarkHighlightForeground('#000080', yellowDark.rgb, 'dark');
    expect(liftedNavy).toBeDefined();
    const liftedRgb = parseCssColorToRgb(liftedNavy!)!;
    expect(wcagContrastRatio(liftedRgb, yellowDark.rgb)).toBeGreaterThanOrEqual(4.8);
    expect(hueDeltaDeg(rgbToOklch(parseCssColorToRgb('#000080')!).h, rgbToOklch(liftedRgb).h)).toBeLessThan(15);
  });

  it('keeps original highlight in light mode and preserves --odv-hl-print for dark-mode printing', () => {
    const doc: FlowDocumentIR = {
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
          blocks: [
            {
              kind: 'paragraph',
              style: {},
              pagination: {},
              children: [
                { kind: 'text', text: 'Yellow mark', style: { highlight: '#ffff00' } },
                { kind: 'text', text: 'Pink shade', style: { backgroundColor: '#ffc0cb' } },
              ],
            },
          ],
        },
      ],
    };

    const lightHtml = renderDocumentToHtml(doc, { theme: 'light' }).html;
    expect(lightHtml).toContain('background-color: #ffff00');
    expect(lightHtml).toContain('background-color: #ffc0cb');
    expect(lightHtml).not.toContain('--odv-hl-print');

    const darkHtml = renderDocumentToHtml(doc, { theme: 'dark' }).html;
    expect(darkHtml).not.toContain('background-color: #ffff00');
    expect(darkHtml).not.toContain('background-color: #ffc0cb');
    expect(darkHtml).toContain('--odv-hl-print: #ffff00');
    expect(darkHtml).toContain('--odv-hl-print: #ffc0cb');

    const darkCss = getBaseStylesheet('dark');
    expect(darkCss).toContain("--odv-hl-print");
  });

  it('adds dark ink on light-shaded paragraphs and table cells in dark mode so unstyled text stays readable', () => {
    const doc: FlowDocumentIR = {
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
          blocks: [
            {
              kind: 'paragraph',
              style: { backgroundColor: '#f5f5f5' },
              pagination: {},
              children: [{ kind: 'text', text: 'Shaded box text', style: {} }],
            },
            {
              kind: 'table',
              columnWidthsPt: [150],
              rows: [
                {
                  isHeader: false,
                  cells: [
                    {
                      colSpan: 1,
                      rowSpan: 1,
                      backgroundColor: '#d1fae5',
                      blocks: [
                        {
                          kind: 'paragraph',
                          style: {},
                          pagination: {},
                          children: [{ kind: 'text', text: 'Done', style: {} }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const darkHtml = renderDocumentToHtml(doc, { theme: 'dark' }).html;
    expect(darkHtml).toMatch(/background-color:\s*#f5f5f5;\s*color:\s*#111827/);
    expect(darkHtml).toMatch(/background-color:\s*#d1fae5;\s*color:\s*#111827/);
  });
});
