import { describe, expect, it } from 'vitest';
import type { PresentationIR, SlideElement } from '@office-document-viewer/core';
import { renderDocumentToHtml } from '../src/index.js';

function deck(overrides: Partial<PresentationIR> = {}): PresentationIR {
  return {
    kind: 'presentation',
    format: 'odp',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    slideWidthPt: 793.7,
    slideHeightPt: 446.46,
    slides: [
      {
        index: 0,
        title: 'Tiled',
        backgroundColor: '#069a2e',
        backgroundImageAssetId: 'tile-img',
        backgroundImageRepeat: 'repeat',
        backgroundImageSizePt: { widthPt: 384, heightPt: 384 },
        backgroundImagePosition: 'center',
        elements: [],
      },
    ],
    ...overrides,
  };
}

describe('C3 R6 slide bitmap fills (ODF 1.3 §20.341 / ECMA-376 §20.1.8.56)', () => {
  it('emits CSS background-repeat:repeat and explicit tile size for ODF bitmap page fills', () => {
    const { html } = renderDocumentToHtml(deck(), {
      assetUrls: new Map([['tile-img', 'blob:tile']]),
    });
    expect(html).toContain('background-color: #069a2e');
    expect(html).toContain('background-image: url(&quot;blob:tile&quot;)');
    expect(html).toContain('background-repeat: repeat');
    expect(html).toContain('background-size: 384pt 384pt');
    expect(html).toContain('background-position: center');
  });

  it('keeps stretch as 100% 100% when repeat is omitted (OOXML a:stretch default)', () => {
    const { html } = renderDocumentToHtml(
      deck({
        format: 'pptx',
        slides: [
          {
            index: 0,
            backgroundImageAssetId: 'tile-img',
            elements: [],
          },
        ],
      }),
      { assetUrls: new Map([['tile-img', 'blob:tile']]) },
    );
    expect(html).toContain('background-size: 100% 100%');
    expect(html).toContain('background-repeat: no-repeat');
  });

  it('paints bitmap-filled shapes with an SVG pattern', () => {
    const shape: SlideElement = {
      id: 'el1',
      xPt: 10,
      yPt: 10,
      widthPt: 100,
      heightPt: 50,
      zIndex: 0,
      content: {
        type: 'shape',
        svgPath: 'M 0 0 L 100 0 L 100 50 L 0 50 Z',
        svgViewBox: '0 0 100 50',
        fillImageAssetId: 'tile-img',
        fillImageRepeat: 'repeat',
        fillImageSizePt: { widthPt: 20, heightPt: 20 },
      },
    };
    const { html } = renderDocumentToHtml(
      deck({
        slides: [{ index: 0, elements: [shape] }],
      }),
      { assetUrls: new Map([['tile-img', 'blob:tile']]) },
    );
    expect(html).toContain('<pattern id="odv-pat-0-el1"');
    expect(html).toContain('fill="url(#odv-pat-0-el1)"');
    expect(html).toContain('href="blob:tile"');
  });
});
