/**
 * Wave 4 Track 4B — PPTX slide-frame line-height and Blink-safe DrawingML text effects.
 *
 * Frame `line-height: normal` is reserved for PPTX display runs whose two CSS 1.5 line boxes
 * overflow a box that still fits two 100% ems (ECMA-376 §21.1.2.2.5 omitted `a:lnSpc` = 100%).
 * Unconditional `normal` on every PPTX frame reflows independently-sized titles (poi-comments-deck).
 *
 * Gradient `a:ln` must not become `-webkit-text-stroke: currentColor`. Painting `textOutlineColor`
 * or gradient clip+filter dropped poi-keyframes-shapes.pptx SSIM; IR still stores the fields.
 */
import { describe, expect, it } from 'vitest';
import type { PresentationIR, RunStyle, SlideElement } from '@office-document-viewer/core';
import { renderDocumentToHtml } from '../src/index.js';
import { runStyleCss } from '../src/html/styles.js';

function deck(overrides: Partial<PresentationIR> = {}): PresentationIR {
  return {
    kind: 'presentation',
    format: 'pptx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    slideWidthPt: 720,
    slideHeightPt: 540,
    slides: [{ index: 0, elements: [] }],
    ...overrides,
  };
}

function textFrame(heightPt: number, run: RunStyle, insets?: { top: number; bottom: number; left: number; right: number }): SlideElement {
  return {
    id: 'tx',
    xPt: 10,
    yPt: 10,
    widthPt: 400,
    heightPt,
    zIndex: 1,
    content: {
      type: 'text',
      ...(insets !== undefined ? { insetsPt: insets } : {}),
      blocks: [
        {
          kind: 'paragraph',
          style: {},
          pagination: {},
          children: [{ kind: 'text', text: 'Title', style: run }],
        },
      ],
    },
  };
}

describe('Wave 4B PPTX slide line-height (ECMA-376 §21.1.2.2.5)', () => {
  it('emits line-height:normal when two 100% ems fit but two CSS 1.5 line boxes overflow', () => {
    const { html } = renderDocumentToHtml(
      deck({
        slides: [
          {
            index: 0,
            elements: [textFrame(138, { fontSizePt: 54 }, { top: 3.6, bottom: 3.6, left: 7.2, right: 7.2 })],
          },
        ],
      }),
    );
    expect(html).toMatch(/odv-slide-element[^>]*line-height: normal/);
  });

  it('does not emit line-height:normal when two 1.5 line boxes fit (comments-deck title)', () => {
    const { html } = renderDocumentToHtml(
      deck({
        slides: [
          {
            index: 0,
            elements: [textFrame(150, { fontSizePt: 44 }, { top: 3.6, bottom: 3.6, left: 7.2, right: 7.2 })],
          },
        ],
      }),
    );
    expect(html).not.toMatch(/odv-slide-element[^>]*line-height: normal/);
  });

  it('does not emit line-height:normal for a one-line 54pt box shorter than two ems (keyframes slide 2)', () => {
    const { html } = renderDocumentToHtml(
      deck({
        slides: [
          {
            index: 0,
            elements: [textFrame(72.7, { fontSizePt: 54 }, { top: 3.6, bottom: 3.6, left: 7.2, right: 7.2 })],
          },
        ],
      }),
    );
    expect(html).not.toMatch(/odv-slide-element[^>]*line-height: normal/);
  });

  it('emits line-height:normal for a 40pt full-bleed banner whose two 1.5 line boxes overflow', () => {
    const { html } = renderDocumentToHtml(
      deck({
        slides: [
          {
            index: 0,
            elements: [
              {
                ...textFrame(104, { fontSizePt: 40 }, { top: 3.6, bottom: 3.6, left: 7.2, right: 7.2 }),
                widthPt: 720,
              },
            ],
          },
        ],
      }),
    );
    expect(html).toMatch(/odv-slide-element[^>]*line-height: normal/);
  });

  it('does not emit line-height:normal for a 44pt 612pt placeholder (themes / comments-deck)', () => {
    const { html } = renderDocumentToHtml(
      deck({
        slides: [
          {
            index: 0,
            elements: [
              {
                ...textFrame(115.8, { fontSizePt: 44 }, { top: 3.6, bottom: 3.6, left: 7.2, right: 7.2 }),
                widthPt: 612,
              },
            ],
          },
        ],
      }),
    );
    expect(html).not.toMatch(/odv-slide-element[^>]*line-height: normal/);
  });

  it('does not emit line-height:normal for sub-40pt runs even in a short box', () => {
    const { html } = renderDocumentToHtml(
      deck({
        slides: [{ index: 0, elements: [textFrame(40, { fontSizePt: 28 })] }],
      }),
    );
    expect(html).not.toMatch(/odv-slide-element[^>]*line-height: normal/);
  });
});

describe('Wave 4B Blink-safe PPTX text effects', () => {
  it('does not stroke currentColor when a gradient a:ln left textEffect as shadow', () => {
    const css = runStyleCss(
      {
        fontSizePt: 54,
        color: '#336699',
        textEffect: 'shadow',
        textOutlineColor: '#c8aa22',
        textOutlineWidthPt: 2.48,
        textShadowCss: 'drop-shadow(2px 2px 4px #000000)',
      },
      undefined,
    );
    expect(css).not.toContain('-webkit-text-stroke');
    expect(css).toContain('text-shadow: 0.75pt 0.75pt 1.5pt rgba(0, 0, 0, 0.35)');
  });

  it('keeps DOCX outline as currentColor when no DrawingML line color is present', () => {
    const css = runStyleCss({ textEffect: 'outline' }, undefined);
    expect(css).toContain('-webkit-text-stroke: 0.4pt currentColor');
  });

  it('does not emit background-clip/filter for stored gradFill (slide-2 SSIM guard)', () => {
    const css = runStyleCss(
      {
        fontSizePt: 54,
        textFillGradient: 'linear-gradient(90deg, #ff0000 0%, #00aa55 100%)',
        textShadowCss: 'drop-shadow(2px 2px 4px #000000)',
        textEffect: 'outline',
        textOutlineColor: '#0000ff',
        textOutlineWidthPt: 1,
      },
      undefined,
    );
    expect(css).not.toContain('background-clip');
    expect(css).not.toContain('filter:');
    expect(css).toContain('-webkit-text-stroke: 0.4pt currentColor');
  });
});
