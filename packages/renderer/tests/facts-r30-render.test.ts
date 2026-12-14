import { describe, expect, it } from 'vitest';
import {
  parseChartPart,
  type ChartNode,
  type FlowDocumentIR,
  type InlineNode,
  type PresentationIR,
  type SlideNode,
} from '@office-document-viewer/core';
import { getBaseStylesheet, renderChartToSvg, renderDocumentToHtml } from '../src/index.js';

const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';

function chart(overrides: Partial<ChartNode> = {}): ChartNode {
  return {
    kind: 'chart',
    chartKind: 'column',
    categories: ['A', 'B', 'C', 'D'],
    series: [{ name: 'S1', values: [10, 20, 30, 40] }],
    alt: 'Chart',
    ...overrides,
  };
}

function flowDoc(children: InlineNode[]): FlowDocumentIR {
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
        blocks: [{ kind: 'paragraph', style: {}, pagination: {}, children }],
      },
    ],
    footnotes: {},
  };
}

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

function expectFiniteSvg(svg: string): void {
  expect(svg).not.toMatch(/NaN|Infinity|undefined/);
  expect(svg).toContain('<svg');
  expect(svg).toContain('</svg>');
}

const catXml = (...labels: string[]): string =>
  `<c:cat><c:strLit><c:ptCount val="${labels.length}"/>${labels.map((l, i) => `<c:pt idx="${i}"><c:v>${l}</c:v></c:pt>`).join('')}</c:strLit></c:cat>`;

const nums = (tag: string, values: ReadonlyArray<number | undefined>): string => {
  const pts = values
    .map((v, i) => (v === undefined ? '' : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`))
    .join('');
  return `<c:${tag}><c:numLit><c:ptCount val="${values.length}"/>${pts}</c:numLit></c:${tag}>`;
};

function parseChartXml(plotInner: string, chartExtra = '', axes = ''): ChartNode {
  const xml = `<c:chartSpace xmlns:c="${C}" xmlns:a="${A}"><c:chart>${chartExtra}<c:plotArea>${plotInner}${axes}</c:plotArea></c:chart></c:chartSpace>`;
  const node = parseChartPart(xml, undefined, { partPath: 'word/charts/chart1.xml', alt: 'Chart' });
  if (node === undefined) {
    throw new Error('chart did not parse');
  }
  return node;
}

describe('facts r30 — radar and bubble SVG', () => {
  it('renders a radar spider-web grid, series polygons, and data labels', () => {
    const svg = renderChartToSvg(
      chart({
        chartKind: 'radar',
        title: 'Radar scores',
        categories: ['Speed', 'Power', 'Range'],
        series: [
          { name: 'Alpha', values: [4, 8, 6] },
          { name: 'Beta', values: [7, 3, 9] },
        ],
        showDataLabels: true,
        alt: 'Radar chart',
      }),
    );
    expectFiniteSvg(svg);
    expect(svg).toContain('odv-chart-radar');
    expect(svg).toContain('<polygon');
    expect(svg).toContain('fill-opacity="0.22"');
    expect(svg).toContain('Speed');
    expect(svg).toContain('Alpha');
    expect(svg).toContain('class="odv-chart-data-label"');
  });

  it('renders a bubble chart with radii scaled from bubbleSizes', () => {
    const svg = renderChartToSvg(
      chart({
        chartKind: 'bubble',
        categories: [],
        series: [
          {
            name: 'Markets',
            xValues: [1, 4, 8],
            values: [2, 5, 3],
            bubbleSizes: [2, 20, 8],
            pointColors: [undefined, '#dc2626'],
          },
        ],
        alt: 'Bubble chart',
      }),
    );
    expectFiniteSvg(svg);
    expect(svg).toContain('odv-chart-bubble');
    const radii = [...svg.matchAll(/<circle [^>]*r="([^"]+)"/g)].map((m) => Number(m[1]));
    expect(radii.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...radii)).toBeGreaterThan(Math.min(...radii));
    expect(svg).toContain('#dc2626');
  });
});

describe('facts r30 — dispBlanksAs, log scale, point colors', () => {
  it("splits line and area paths when dispBlanksAs is 'gap'", () => {
    const series = [{ name: 'S', values: [1, 0, 3, 4], blankIndices: [1] }];
    const line = renderChartToSvg(
      chart({
        chartKind: 'line',
        categories: ['A', 'B', 'C', 'D'],
        series,
        dispBlanksAs: 'gap',
      }),
    );
    expectFiniteSvg(line);
    expect(line).toContain('data-disp-blanks="gap"');
    expect((line.match(/<polyline /g) ?? []).length).toBe(2);

    const area = renderChartToSvg(
      chart({
        chartKind: 'area',
        categories: ['A', 'B', 'C', 'D'],
        series,
        dispBlanksAs: 'gap',
      }),
    );
    expect((area.match(/<polyline /g) ?? []).length).toBe(2);
    expect((area.match(/<polygon /g) ?? []).length).toBe(2);

    const span = renderChartToSvg(
      chart({
        chartKind: 'line',
        categories: ['A', 'B', 'C', 'D'],
        series,
        dispBlanksAs: 'span',
      }),
    );
    expect((span.match(/<polyline /g) ?? []).length).toBe(1);
  });

  it('honors logBase and explicit axisMin/axisMax on the value axis', () => {
    const svg = renderChartToSvg(
      chart({
        chartKind: 'line',
        categories: ['A', 'B', 'C'],
        series: [{ name: 'S', values: [10, 100, 1000] }],
        logBase: 10,
        axisMin: 10,
        axisMax: 1000,
      }),
    );
    expectFiniteSvg(svg);
    expect(svg).toContain('data-log-base="10"');
    expect(svg).toContain('>10<');
    expect(svg).toContain('>100<');
    expect(svg).toContain('>1000<');
  });

  it('applies per-point colors on columns, pie slices, and scatter markers', () => {
    const column = renderChartToSvg(
      chart({
        chartKind: 'column',
        categories: ['A', 'B'],
        series: [{ name: 'S', values: [4, 8], pointColors: ['#111111', '#abcdef'] }],
      }),
    );
    expect(column).toContain('#111111');
    expect(column).toContain('#abcdef');

    const pie = renderChartToSvg(
      chart({
        chartKind: 'pie',
        categories: ['A', 'B'],
        series: [{ name: 'S', values: [4, 8], pointColors: ['#aa0000', '#00aa00'] }],
      }),
    );
    expect(pie).toContain('#aa0000');
    expect(pie).toContain('#00aa00');

    const scatter = renderChartToSvg(
      chart({
        chartKind: 'scatter',
        categories: [],
        series: [{ name: 'S', values: [1, 2], xValues: [1, 2], pointColors: [undefined, '#7c3aed'] }],
      }),
    );
    expect(scatter).toContain('#7c3aed');
  });
});

describe('facts r30 — slide charts, viewBox, shadow, math justification', () => {
  it('renders a chart element inside a positioned slide', () => {
    const { html } = renderDocumentToHtml(
      presentationDoc([
        {
          index: 0,
          title: 'Charts',
          elements: [
            {
              id: 'chart1',
              xPt: 40,
              yPt: 40,
              widthPt: 400,
              heightPt: 240,
              zIndex: 1,
              content: {
                type: 'chart',
                chart: chart({ chartKind: 'column', title: 'Slide revenue', alt: 'Slide chart' }),
              },
            },
          ],
        },
      ]),
    );
    expect(html).toContain('data-element-id="chart1"');
    expect(html).toContain('class="odv-chart"');
    expect(html).toContain('Slide revenue');
    expect(html).toContain('class="odv-chart-svg"');
  });

  it('applies custom svgViewBox, fillOpacity, and validated shadowCss on shapes', () => {
    const { html } = renderDocumentToHtml(
      presentationDoc([
        {
          index: 0,
          elements: [
            {
              id: 'shape1',
              xPt: 10,
              yPt: 10,
              widthPt: 120,
              heightPt: 80,
              zIndex: 0,
              shadowCss: 'drop-shadow(2px 3px 4px rgba(0, 0, 0, 0.35))',
              content: {
                type: 'shape',
                svgPath: 'M 0 0 L 21600 0 L 21600 21600 L 0 21600 Z',
                svgViewBox: '0 0 21600 21600',
                fill: '#2563eb',
                fillOpacity: 0.4,
              },
            },
            {
              id: 'shape-bad',
              xPt: 20,
              yPt: 20,
              widthPt: 50,
              heightPt: 50,
              zIndex: 1,
              shadowCss: 'url(javascript:alert(1))',
              content: {
                type: 'shape',
                svgPath: 'M0,0 L50,0 L50,50 Z',
                svgViewBox: 'not a viewBox',
                fill: '#ccc',
                fillOpacity: 2,
              },
            },
          ],
        },
      ]),
    );
    expect(html).toContain('viewBox="0 0 21600 21600"');
    expect(html).toContain('fill-opacity="0.4"');
    expect(html).toContain('filter: drop-shadow(2px 3px 4px rgba(0, 0, 0, 0.35))');
    expect(html).toContain('viewBox="0 0 100 100"');
    expect(html).toContain('fill-opacity="1"');
    expect(html).not.toContain('javascript:alert');
  });

  it('emits math justification alignment classes and CSS', () => {
    const math = (justification: 'left' | 'right' | 'center' | 'centerGroup'): InlineNode => ({
      kind: 'math',
      display: 'block',
      mathml: '<math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><mi>x</mi></math>',
      fallbackText: 'x',
      justification,
    });
    const { html, css } = renderDocumentToHtml(flowDoc([math('left'), math('right'), math('center'), math('centerGroup')]));
    expect(html).toContain('odv-math odv-math-block odv-math-left');
    expect(html).toContain('odv-math odv-math-block odv-math-right');
    expect(html).toContain('odv-math odv-math-block odv-math-center');
    expect(css).toContain('.odv-math-left');
    expect(css).toContain('.odv-math-right');
    expect(css).toContain('.odv-math-center');
    expect(getBaseStylesheet()).toContain('.odv-math-left {');
  });
});

describe('facts r30 — parseChart ChartML upgrades', () => {
  it('parses radarChart and bubbleChart with bubble sizes', () => {
    const radar = parseChartXml(
      `<c:radarChart><c:ser><c:tx><c:v>R</c:v></c:tx>${catXml('N', 'E', 'S')}${nums('val', [1, 2, 3])}</c:ser></c:radarChart>`,
    );
    expect(radar.chartKind).toBe('radar');
    expect(radar.series[0]?.values).toEqual([1, 2, 3]);

    const bubble = parseChartXml(
      `<c:bubbleChart><c:ser><c:tx><c:v>B</c:v></c:tx>${nums('xVal', [1, 4])}${nums('yVal', [2, 8])}${nums('bubbleSize', [5, 12])}</c:ser></c:bubbleChart>`,
    );
    expect(bubble.chartKind).toBe('bubble');
    expect(bubble.series[0]?.xValues).toEqual([1, 4]);
    expect(bubble.series[0]?.values).toEqual([2, 8]);
    expect(bubble.series[0]?.bubbleSizes).toEqual([5, 12]);
  });

  it('parses dispBlanksAs, blankIndices, logBase, axis bounds, and c:dPt colors', () => {
    const node = parseChartXml(
      `<c:lineChart><c:ser><c:tx><c:v>S</c:v></c:tx>${catXml('A', 'B', 'C')}${nums('val', [10, undefined, 30])}<c:dPt><c:idx val="2"/><c:spPr><a:solidFill><a:srgbClr val="FF00AA"/></a:solidFill></c:spPr></c:dPt><c:dLbls><c:dLbl><c:idx val="0"/><c:delete val="1"/></c:dLbl></c:dLbls></c:ser></c:lineChart>`,
      '<c:dispBlanksAs val="gap"/><c:legend><c:legendPos val="t"/><c:legendEntry><c:idx val="0"/><c:delete val="1"/></c:legendEntry></c:legend>',
      '<c:catAx><c:axId val="1"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:logBase val="10"/><c:min val="1"/><c:max val="100"/><c:orientation val="minMax"/></c:scaling></c:valAx>',
    );
    expect(node.dispBlanksAs).toBe('gap');
    expect(node.series[0]?.values).toEqual([10, 0, 30]);
    expect(node.series[0]?.values.every((v) => Number.isFinite(v))).toBe(true);
    expect(node.series[0]?.blankIndices).toEqual([1]);
    expect(node.logBase).toBe(10);
    expect(node.axisMin).toBe(1);
    expect(node.axisMax).toBe(100);
    expect(node.series[0]?.pointColors?.[2]).toBe('#ff00aa');
    expect(node.series[0]?.pointLabels?.[0]).toBe('');
    expect(node.legendPosition).toBe('none');
  });
});
