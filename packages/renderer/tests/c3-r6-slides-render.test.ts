import { describe, expect, it } from 'vitest';
import type { PresentationIR, SlideElement } from '@office-document-viewer/core';
import { renderChartToSvg } from '../src/chart.js';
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
    // `center` (ODF 1.3 §20.127 ref-point) = tile centre on slide centre = (slide - tile) / 2, spelled out in pt.
    expect(html).toContain('background-position: 204.85pt 31.23pt');
  });

  it('resolves keyword and percentage tile origins to explicit pt from the slide and tile size', () => {
    const originOf = (position: string): string => {
      const { html } = renderDocumentToHtml(
        deck({
          slides: [
            {
              index: 0,
              backgroundImageAssetId: 'tile-img',
              backgroundImageRepeat: 'repeat',
              backgroundImageSizePt: { widthPt: 100, heightPt: 50 },
              backgroundImagePosition: position,
              elements: [],
            },
          ],
        }),
        { assetUrls: new Map([['tile-img', 'blob:tile']]) },
      );
      return /background-position: ([^;"]+)/.exec(html)?.[1] ?? '';
    };
    expect(originOf('left top')).toBe('0pt 0pt');
    expect(originOf('right bottom')).toBe('693.7pt 396.46pt');
    expect(originOf('center top')).toBe('346.85pt 0pt');
    expect(originOf('bottom')).toBe('346.85pt 396.46pt');
    expect(originOf('50% 100%')).toBe('346.85pt 396.46pt');
    // Explicit lengths (non-zero ref-point-x/y offsets resolved by the parser) pass through untouched.
    expect(originOf('12.5pt -4pt')).toBe('12.5pt -4pt');
  });

  it('uses single line spacing in ODP text frames and does not space the first paragraph from the frame top', () => {
    const frame: SlideElement = {
      id: 'tx',
      xPt: 10,
      yPt: 10,
      widthPt: 300,
      heightPt: 100,
      zIndex: 1,
      content: {
        type: 'text',
        blocks: [
          { kind: 'paragraph', style: { spaceBeforePt: 10 }, pagination: {}, children: [{ kind: 'text', text: 'one', style: {} }] },
          { kind: 'paragraph', style: { spaceBeforePt: 10 }, pagination: {}, children: [{ kind: 'text', text: 'two', style: {} }] },
        ],
      },
    };
    const odp = renderDocumentToHtml(deck({ slides: [{ index: 0, elements: [frame] }] }), {}).html;
    expect(odp).toContain('line-height: normal');
    // Only the second paragraph keeps its 10pt space-before.
    expect(odp.match(/margin-top: 10pt/g)?.length ?? 0).toBe(1);
    const pptx = renderDocumentToHtml(deck({ format: 'pptx', slides: [{ index: 0, elements: [frame] }] }), {}).html;
    expect(pptx).not.toContain('line-height: normal');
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

  it('renders chart major gridlines with parsed stroke color', () => {
    const svg = renderChartToSvg({
      kind: 'chart',
      chartKind: 'column',
      alt: 'c',
      categories: ['A', 'B'],
      series: [{ name: 'S1', values: [1, 2], color: '#336699' }],
      valueGridColor: '#d9d9d9',
      valueGridWidthPt: 0.75,
      categoryAxisLineColor: '#d9d9d9',
    });
    expect(svg).toContain('stroke="#d9d9d9"');
  });
});
