import { describe, expect, it } from 'vitest';
import type { ChartNode, PresentationIR, SlideNode } from '@office-document-viewer/core';
import { getBaseStylesheet, renderChartToSvg, renderDocumentToHtml } from '../src/index.js';

function presentationDoc(slides: SlideNode[]): PresentationIR {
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
    slides,
  };
}

function chartNode(overrides: Partial<ChartNode> = {}): ChartNode {
  return {
    kind: 'chart',
    chartKind: 'column',
    categories: ['Q1', 'Q2'],
    series: [{ name: 'Sales', values: [10, 40] }],
    alt: 'Sample chart',
    ...overrides,
  };
}

describe('Round 26 — Slide comments rendering', () => {
  const docWithComments = presentationDoc([
    {
      index: 0,
      title: 'Intro',
      elements: [],
      comments: [
        { id: 'c1', author: 'Alice <script>', text: 'Fix <b>title</b>', date: '2026-01-01' },
        { id: 'c2', text: 'Second comment without author' },
      ],
    },
  ]);

  it('omits .odv-slide-comments in default (final) mode', () => {
    const { html } = renderDocumentToHtml(docWithComments);
    expect(html).not.toContain('odv-slide-comments');
    expect(html).not.toContain('Second comment without author');
  });

  it('renders .odv-slide-comments when showMarkup is true and escapes content', () => {
    const { html } = renderDocumentToHtml(docWithComments, { showMarkup: true });
    expect(html).toContain('<aside class="odv-slide-comments" aria-label="Slide comments">');
    expect(html).toContain('Alice &lt;script&gt;');
    expect(html).toContain('Fix &lt;b&gt;title&lt;/b&gt;');
    expect(html).toContain('2026-01-01');
    expect(html).toContain('<strong class="odv-slide-comment-author">Comment</strong>');
    expect(html).toContain('Second comment without author');
  });

  it('renders .odv-slide-comments when revisionMode is all-markup', () => {
    const { html } = renderDocumentToHtml(docWithComments, { revisionMode: 'all-markup' });
    expect(html).toContain('odv-slide-comments');
  });

  it('includes .odv-slide-comments styles in base stylesheet', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain('.odv-slide-comments');
  });
});

describe('Round 28 — Connector strokeLineCap, strokeDashArray, and arrowhead markers', () => {
  it('renders stroke-linecap, stroke-dasharray, and scoped SVG arrowhead markers', () => {
    const doc = presentationDoc([
      {
        index: 0,
        elements: [
          {
            id: 'conn"1',
            xPt: 10,
            yPt: 20,
            widthPt: 200,
            heightPt: 40,
            zIndex: 1,
            content: {
              type: 'shape',
              svgPath: 'M 0 20 L 200 20',
              stroke: '#1d4ed8',
              strokeWidthPt: 2,
              strokeDash: 'dashed',
              strokeDashArray: '8 3 2 3',
              strokeLineCap: 'round',
              headMarker: 'oval',
              tailMarker: 'triangle',
            },
          },
          {
            id: 'conn2',
            xPt: 10,
            yPt: 80,
            widthPt: 200,
            heightPt: 40,
            zIndex: 2,
            content: {
              type: 'shape',
              svgPath: 'M 0 20 L 200 20',
              stroke: '#dc2626',
              strokeWidthPt: 2,
              headMarker: 'none',
              tailMarker: 'stealth',
            },
          },
        ],
      },
    ]);

    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('stroke-linecap="round"');
    expect(html).toContain('stroke-dasharray="8 3 2 3"');
    expect(html).toContain('marker-start="url(#odv-mhead-0-0-conn_1)"');
    expect(html).toContain('marker-end="url(#odv-mtail-0-0-conn_1)"');
    expect(html).toContain('<marker id="odv-mhead-0-0-conn_1"');
    expect(html).toContain('<marker id="odv-mtail-0-0-conn_1"');
    expect(html).toContain('fill="#1d4ed8"');

    expect(html).not.toContain('odv-mhead-0-1-conn2');
    expect(html).toContain('marker-end="url(#odv-mtail-0-1-conn2)"');
    expect(html).toContain('<marker id="odv-mtail-0-1-conn2"');
    expect(html).toContain('fill="#dc2626"');
  });

  it('supports diamond and arrow marker kinds', () => {
    const doc = presentationDoc([
      {
        index: 0,
        elements: [
          {
            id: 'conn3',
            xPt: 0,
            yPt: 0,
            widthPt: 100,
            heightPt: 20,
            zIndex: 0,
            content: {
              type: 'shape',
              svgPath: 'M 0 10 L 100 10',
              stroke: '#000000',
              strokeWidthPt: 1.5,
              headMarker: 'diamond',
              tailMarker: 'arrow',
            },
          },
        ],
      },
    ]);

    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('<marker id="odv-mhead-0-0-conn3"');
    expect(html).toContain('<marker id="odv-mtail-0-0-conn3"');
    expect(html).toContain('stroke-linecap="round"');
  });
});

describe('Tier 2 Charts — reverseAxis & firstSliceAngleDeg', () => {
  it('inverts column chart value axis when reverseAxis is true', () => {
    const normalSvg = renderChartToSvg(chartNode({ chartKind: 'column', reverseAxis: false }));
    const reversedSvg = renderChartToSvg(chartNode({ chartKind: 'column', reverseAxis: true }));

    expect(normalSvg).not.toContain('data-reverse-axis');
    expect(reversedSvg).toContain('data-reverse-axis="true"');

    const extractRectYs = (svg: string) =>
      [...svg.matchAll(/<rect x="[^"]+" y="([^"]+)"/g)].map((m) => Number(m[1]));

    const normalYs = extractRectYs(normalSvg);
    const reversedYs = extractRectYs(reversedSvg);
    expect(normalYs.length).toBeGreaterThanOrEqual(2);
    expect(reversedYs.length).toBeGreaterThanOrEqual(2);
    // In normal mode, taller bar (Q2=40) starts higher up (smaller y) than Q1=10.
    expect(normalYs[1]).toBeLessThan(normalYs[0]!);
    // In reversed mode, bars hang down from top (y=0-axis), so both start at the same top y.
    expect(reversedYs[0]).toBeCloseTo(reversedYs[1]!, 1);
    expect(reversedYs[0]!).toBeLessThan(normalYs[0]!);
  });

  it('inverts horizontal bar chart value axis when reverseAxis is true', () => {
    const normalSvg = renderChartToSvg(chartNode({ chartKind: 'bar', reverseAxis: false }));
    const reversedSvg = renderChartToSvg(chartNode({ chartKind: 'bar', reverseAxis: true }));

    expect(reversedSvg).toContain('data-reverse-axis="true"');

    const extractRectXs = (svg: string) =>
      [...svg.matchAll(/<rect x="([^"]+)" y="[^"]+" width="([^"]+)"/g)].map((m) => ({
        x: Number(m[1]),
        w: Number(m[2]),
      }));

    const normalBars = extractRectXs(normalSvg);
    const reversedBars = extractRectXs(reversedSvg);
    expect(normalBars[0]!.x).toBeCloseTo(normalBars[1]!.x, 1);
    // In reversed horizontal bar chart, longer bar (Q2=40) extends further left (smaller x).
    expect(reversedBars[1]!.x).toBeLessThan(reversedBars[0]!.x);
  });

  it('applies firstSliceAngleDeg to pie charts and emits data-first-slice-angle', () => {
    const pieDefault = renderChartToSvg(
      chartNode({
        chartKind: 'pie',
        categories: ['A', 'B'],
        series: [{ name: 'Share', values: [25, 75] }],
      }),
    );
    const pieRotated = renderChartToSvg(
      chartNode({
        chartKind: 'pie',
        categories: ['A', 'B'],
        series: [{ name: 'Share', values: [25, 75] }],
        firstSliceAngleDeg: 90,
      }),
    );

    expect(pieDefault).not.toContain('data-first-slice-angle');
    expect(pieRotated).toContain('data-first-slice-angle="90"');
    expect(pieRotated).not.toEqual(pieDefault);
  });
});
