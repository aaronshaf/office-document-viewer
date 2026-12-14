import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { validateDocumentIR, type FlowDocumentIR, type PresentationIR } from '../src/index.js';
import { parseOdfChart } from '../src/formats/odf/chart.js';
import { sanitizeOdfMathMl } from '../src/formats/odf/mathml.js';
import { parseOdp } from '../src/formats/odf/odp.js';
import { parseOdt } from '../src/formats/odf/odt.js';
import { OdfStyleSheet } from '../src/formats/odf/styles.js';
import { parseXml } from '../src/xml/parser.js';

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
  'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
  'xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0"',
  'xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"',
  'xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"',
  'xmlns:ext="urn:example:vendor:ext"',
].join(' ');

const CHART_XML = `<?xml version="1.0"?>
<office:document-content ${NS} office:version="1.3">
  <office:automatic-styles>
    <style:style style:name="ch1" style:family="chart">
      <style:chart-properties chart:stacked="true" chart:percentage="true" chart:vertical="true" chart:treat-empty-cells="use-zero" chart:data-label-number="value"/>
    </style:style>
    <style:style style:name="yAx" style:family="chart">
      <style:chart-properties chart:logarithmic="true" chart:minimum="1" chart:maximum="1000" chart:reverse-direction="true"/>
    </style:style>
    <style:style style:name="ser1" style:family="chart">
      <style:graphic-properties draw:fill="solid" draw:fill-color="#336699"/>
    </style:style>
    <style:style style:name="dp1" style:family="chart">
      <style:graphic-properties draw:fill="solid" draw:fill-color="#ff0000"/>
    </style:style>
    <style:style style:name="dp2" style:family="chart">
      <style:graphic-properties draw:fill="solid" draw:fill-color="#00ff00"/>
    </style:style>
  </office:automatic-styles>
  <office:body>
    <office:chart>
      <chart:chart chart:class="chart:bar" chart:style-name="ch1">
        <chart:title><text:p>Sales Mix</text:p></chart:title>
        <chart:legend chart:legend-position="end"/>
        <chart:plot-area chart:style-name="ch1">
          <chart:axis chart:dimension="x"><chart:title><text:p>Quarter</text:p></chart:title></chart:axis>
          <chart:axis chart:dimension="y" chart:style-name="yAx"><chart:title><text:p>Revenue</text:p></chart:title></chart:axis>
          <chart:series chart:style-name="ser1" chart:values-cell-range-address="local-table.B2:B4">
            <chart:data-point chart:repeated="2" chart:style-name="dp1"/>
            <chart:data-point chart:style-name="dp2"><chart:data-label><text:p>Peak</text:p></chart:data-label></chart:data-point>
          </chart:series>
          <chart:series chart:class="chart:line" chart:values-cell-range-address="local-table.C2:C4"/>
        </chart:plot-area>
        <table:table table:name="local-table">
          <table:table-header-rows>
            <table:table-row>
              <table:table-cell/>
              <table:table-cell><text:p>Product A</text:p></table:table-cell>
              <table:table-cell><text:p>Trend</text:p></table:table-cell>
            </table:table-row>
          </table:table-header-rows>
          <table:table-row>
            <table:table-cell><text:p>Q1</text:p></table:table-cell>
            <table:table-cell office:value-type="float" office:value="10"><text:p>10</text:p></table:table-cell>
            <table:table-cell office:value-type="float" office:value="5"><text:p>5</text:p></table:table-cell>
          </table:table-row>
          <table:table-row>
            <table:table-cell><text:p>Q2</text:p></table:table-cell>
            <table:table-cell/>
            <table:table-cell office:value-type="float" office:value="8"><text:p>8</text:p></table:table-cell>
          </table:table-row>
          <table:table-row>
            <table:table-cell><text:p>Q3</text:p></table:table-cell>
            <table:table-cell office:value-type="float" office:value="30"><text:p>30</text:p></table:table-cell>
            <table:table-cell office:value-type="float" office:value="12"><text:p>12</text:p></table:table-cell>
          </table:table-row>
        </table:table>
      </chart:chart>
    </office:chart>
  </office:body>
</office:document-content>`;

describe('ODF Phase 3/4/5 comprehensive compliance', () => {
  describe('Phase 4: ODF embedded charts (chart.ts)', () => {
    it('parses bar/vertical, percentStacked, log/min/max/reverse axis, legend, data-points, empty cells, and combo series', () => {
      const chart = parseOdfChart(CHART_XML, { widthPt: 300, heightPt: 200, alt: 'Sales' });
      expect(chart).toBeDefined();
      expect(chart?.chartKind).toBe('bar');
      expect(chart?.title).toBe('Sales Mix');
      expect(chart?.grouping).toBe('percentStacked');
      expect(chart?.legendPosition).toBe('right');
      expect(chart?.xAxisTitle).toBe('Quarter');
      expect(chart?.yAxisTitle).toBe('Revenue');
      expect(chart?.logBase).toBe(10);
      expect(chart?.axisMin).toBe(1);
      expect(chart?.axisMax).toBe(1000);
      expect(chart?.reverseAxis).toBe(true);
      expect(chart?.dispBlanksAs).toBe('zero');
      expect(chart?.showDataLabels).toBe(true);
      expect(chart?.categories).toEqual(['Q1', 'Q2', 'Q3']);

      expect(chart?.series).toHaveLength(1);
      const s0 = chart?.series[0];
      expect(s0?.name).toBe('Product A');
      expect(s0?.color).toBe('#336699');
      expect(s0?.values).toEqual([10, 0, 30]);
      expect(s0?.blankIndices).toEqual([1]);
      expect(s0?.pointColors).toEqual(['#ff0000', '#ff0000', '#00ff00']);
      expect(s0?.pointLabels?.[2]).toBe('Peak');

      expect(chart?.secondaryChartKind).toBe('line');
      expect(chart?.secondarySeries?.[0]?.name).toBe('Trend');
      expect(chart?.secondarySeries?.[0]?.values).toEqual([5, 8, 12]);
    });

    it('maps all ODF chart classes, pie angle-offset, legend absent->none, and treat-empty-cells', () => {
      const classes: Array<[string, string]> = [
        ['chart:bar', 'column'],
        ['chart:line', 'line'],
        ['chart:circle', 'pie'],
        ['chart:ring', 'doughnut'],
        ['chart:area', 'area'],
        ['chart:scatter', 'scatter'],
        ['chart:radar', 'radar'],
        ['chart:filled-radar', 'radar'],
        ['chart:bubble', 'bubble'],
      ];
      for (const [odfClass, expected] of classes) {
        const xml = `<office:document-content ${NS}><office:automatic-styles><style:style style:name="p1" style:family="chart"><style:chart-properties chart:angle-offset="90" chart:treat-empty-cells="leave-gap"/></style:style></office:automatic-styles><office:body><office:chart><chart:chart chart:class="${odfClass}"><chart:plot-area chart:style-name="p1"/></chart:chart></office:chart></office:body></office:document-content>`;
        const c = parseOdfChart(xml);
        expect(c?.chartKind).toBe(expected);
        expect(c?.legendPosition).toBe('none');
        expect(c?.dispBlanksAs).toBe('gap');
        if (expected === 'pie' || expected === 'doughnut') {
          expect(c?.firstSliceAngleDeg).toBe(0);
        }
      }
    });
  });

  describe('Phase 3: ODF colors, gradients, shadows, and style scoping (styles.ts)', () => {
    it('isolates styles.xml and content.xml automatic styles while sharing office:styles and default-style', () => {
      const sheet = new OdfStyleSheet();
      const stylesXml = parseXml(
        `<office:document-styles ${NS}>
          <office:styles>
            <style:default-style style:family="paragraph"><style:text-properties fo:font-size="11pt"/></style:default-style>
            <style:style style:name="Base" style:family="paragraph"><style:text-properties fo:color="#111111"/></style:style>
          </office:styles>
          <office:automatic-styles>
            <style:style style:name="P1" style:family="paragraph" style:parent-style-name="Base"><style:text-properties fo:font-weight="bold"/></style:style>
          </office:automatic-styles>
        </office:document-styles>`,
        'styles.xml',
      );
      const contentXml = parseXml(
        `<office:document-content ${NS}>
          <office:automatic-styles>
            <style:style style:name="P1" style:family="paragraph" style:parent-style-name="Base"><style:text-properties fo:font-style="italic"/></style:style>
          </office:automatic-styles>
        </office:document-content>`,
        'content.xml',
      );
      sheet.parseStyles(stylesXml, 'styles');
      sheet.parseStyles(contentXml, 'content');

      const masterP1 = sheet.resolve('paragraph', 'P1', 'styles');
      const bodyP1 = sheet.resolve('paragraph', 'P1', 'content');
      expect(masterP1.text.set.bold).toBe(true);
      expect(masterP1.text.set.italic).toBeUndefined();
      expect(masterP1.text.set.color).toBe('#111111');
      expect(masterP1.text.set.fontSizePt).toBe(11);

      expect(bodyP1.text.set.italic).toBe(true);
      expect(bodyP1.text.set.bold).toBeUndefined();
      expect(bodyP1.text.set.color).toBe('#111111');
      expect(bodyP1.text.set.fontSizePt).toBe(11);
    });

    it('parses draw:gradient, multi-stop loext:gradient-stop, draw:opacity, draw:hatch, draw:fill-image, loext:theme, and graphic-properties', () => {
      const sheet = new OdfStyleSheet();
      const stylesXml = parseXml(
        `<office:document-styles ${NS}>
          <office:styles>
            <loext:theme loext:name="Office">
              <loext:theme-colors loext:name="Office">
                <loext:color loext:name="accent1" loext:color="#4472c4"/>
                <loext:color loext:name="accent2" loext:color="#ed7d31"/>
              </loext:theme-colors>
            </loext:theme>
            <draw:gradient draw:name="GradLinear" draw:style="linear" draw:start-color="#ff0000" draw:end-color="#0000ff" draw:start-intensity="50%" draw:angle="900"/>
            <draw:gradient draw:name="GradAxial" draw:style="axial" draw:start-color="#ffffff" draw:end-color="#000000" draw:angle="0"/>
            <draw:gradient draw:name="GradMulti" draw:style="radial" draw:cx="25%" draw:cy="75%">
              <loext:gradient-stop svg:offset="0" loext:color-type="theme" loext:color-value="accent1"/>
              <loext:gradient-stop svg:offset="1" loext:color-type="rgb" loext:color-value="#00ff00"/>
            </draw:gradient>
            <draw:opacity draw:name="OpFade" draw:start="80%" draw:end="20%" draw:style="linear"/>
            <draw:hatch draw:name="Hatch1" draw:style="double" draw:color="#333333" draw:distance="2mm" draw:rotation="450"/>
            <draw:fill-image draw:name="Tile1" xlink:href="Pictures/tile.png"/>
            <style:style style:name="G1" style:family="graphic">
              <style:graphic-properties
                draw:fill="gradient"
                draw:fill-gradient-name="GradMulti"
                draw:opacity-name="OpFade"
                draw:shadow="visible"
                draw:shadow-offset-x="3pt"
                draw:shadow-offset-y="4pt"
                draw:shadow-color="#112233"
                draw:shadow-opacity="50%"
                draw:textarea-vertical-align="middle"
                draw:textarea-horizontal-align="center"
                fo:padding-top="4pt"
                draw:fit-to-size="true"
                style:shrink-to-fit="true">
                <loext:fill-complex-color loext:color-type="theme" loext:color-value="accent2"/>
              </style:graphic-properties>
            </style:style>
          </office:styles>
        </office:document-styles>`,
        'styles.xml',
      );
      sheet.parseStyles(stylesXml, 'styles');

      expect(sheet.themeColors.get('accent1')).toBe('#4472c4');
      expect(sheet.gradients.get('GradLinear')?.css).toBe('linear-gradient(90deg, #800000 0%, #0000ff 100%)');
      expect(sheet.gradients.get('GradAxial')?.css).toBe('linear-gradient(0deg, #000000 0%, #ffffff 50%, #000000 100%)');
      expect(sheet.gradients.get('GradMulti')?.css).toBe('radial-gradient(at 25% 75%, #4472c4 0%, #00ff00 100%)');
      expect(sheet.opacities.get('OpFade')?.start).toBeCloseTo(0.8);
      expect(sheet.hatches.get('Hatch1')?.style).toBe('double');
      expect(sheet.fillImages.get('Tile1')?.href).toBe('Pictures/tile.png');

      const g1 = sheet.resolve('graphic', 'G1', 'content').graphic;
      expect(g1?.fill).toBe('gradient');
      expect(g1?.fillGradientName).toBe('GradMulti');
      expect(g1?.fillColor).toBe('#ed7d31');
      expect(g1?.shadowCss).toBe('drop-shadow(3pt 4pt 0pt rgba(17, 34, 51, 0.5))');
      expect(g1?.textareaVerticalAlign).toBe('middle');
      expect(g1?.textareaHorizontalAlign).toBe('center');
      expect(g1?.padding?.top).toBe(4);
      expect(g1?.fitToSize).toBe(true);
      expect(g1?.shrinkToFit).toBe(true);
    });
  });

  describe('Phase 5: ODT charts, foreign fallback, annotations, metadata, settings', () => {
    it('wires embedded chart over fallback draw:image, isolates annotations, handles foreign process-content, and reads meta/settings/version/protection', () => {
      const png1x1 = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
        0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
        0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
        0x44, 0xae, 0x42, 0x60, 0x82,
      ]);

      const contentXml = `<?xml version="1.0"?>
        <office:document-content ${NS} office:version="1.4">
          <office:body>
            <office:text>
              <text:section text:name="Locked" text:protected="true">
                <text:p>Hello <ext:keep>wrapped</ext:keep><ext:drop office:process-content="false">hidden</ext:drop><office:annotation office:name="c1"><dc:creator>Alice</dc:creator><dc:date>2026-01-01</dc:date><text:p>Review note</text:p></office:annotation> world<office:annotation-end office:name="c1"/>.</text:p>
              </text:section>
              <text:p>
                <draw:frame svg:width="240pt" svg:height="160pt">
                  <draw:object xlink:href="./Object 1"/>
                  <draw:image xlink:href="Pictures/fallback.png"/>
                </draw:frame>
              </text:p>
            </office:text>
          </office:body>
        </office:document-content>`;

      const metaXml = `<?xml version="1.0"?>
        <office:document-meta ${NS}>
          <office:meta>
            <dc:title>Quarterly Report</dc:title>
            <meta:generator>LibreOffice/24.2</meta:generator>
            <meta:document-statistic meta:page-count="3" meta:word-count="120"/>
            <meta:user-defined meta:name="Department" meta:value-type="string">Finance</meta:user-defined>
          </office:meta>
        </office:document-meta>`;

      const settingsXml = `<?xml version="1.0"?>
        <office:document-settings ${NS}>
          <office:settings>
            <config:config-item-set config:name="ooo:view-settings">
              <config:config-item config:name="ZoomFactor" config:type="short">125</config:config-item>
            </config:config-item-set>
          </office:settings>
        </office:document-settings>`;

      const bytes = zipSync({
        mimetype: strToU8('application/vnd.oasis.opendocument.text'),
        'content.xml': strToU8(contentXml),
        'meta.xml': strToU8(metaXml),
        'settings.xml': strToU8(settingsXml),
        'Object 1/content.xml': strToU8(CHART_XML),
        'Pictures/fallback.png': png1x1,
        'manifest.rdf': strToU8('<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>'),
        'META-INF/documentsignatures.xml': strToU8('<document-signatures/>'),
      });

      const doc: FlowDocumentIR = parseOdt(bytes, { strict: true });
      validateDocumentIR(doc);

      expect(doc.metadata.title).toBe('Quarterly Report');
      expect(doc.metadata.application).toBe('LibreOffice/24.2');
      expect(doc.metadata.officeVersion).toBe('1.4');
      expect(doc.metadata.statistics).toEqual({ pageCount: 3, wordCount: 120 });
      expect(doc.metadata.customProperties).toEqual({ Department: 'Finance' });
      expect(doc.metadata.protection?.enforced).toBe(true);
      expect(doc.zoomPercent).toBe(125);

      const blocks = doc.sections[0]?.blocks ?? [];
      const p0 = blocks[0];
      expect(p0?.kind).toBe('paragraph');
      if (p0?.kind === 'paragraph') {
        const text = p0.children.map((c) => (c.kind === 'text' ? c.text : '')).join('');
        expect(text).toBe('Hello wrapped world.');
        expect(text).not.toContain('hidden');
        expect(text).not.toContain('Review note');
      }
      expect(doc.comments?.c1?.text).toBe('Review note');

      const p1 = blocks[1];
      expect(p1?.kind).toBe('paragraph');
      if (p1?.kind === 'paragraph') {
        const chartNode = p1.children.find((c) => c.kind === 'chart');
        expect(chartNode?.kind).toBe('chart');
        if (chartNode?.kind === 'chart') {
          expect(chartNode.title).toBe('Sales Mix');
          expect(chartNode.widthPt).toBe(240);
        }
      }
    });
  });

  describe('Phase 5: ODP charts, shapes, transforms, layers, z-index, layouts, and headers/footers', () => {
    it('parses ODP slides with charts, custom/primitive shapes, transforms, hidden layers, z-index, layout placeholders, and header/footer decls', () => {
      const stylesXml = `<?xml version="1.0"?>
        <office:document-styles ${NS}>
          <office:styles>
            <draw:gradient draw:name="SkyGrad" draw:style="linear" draw:start-color="#87ceeb" draw:end-color="#1e90ff" draw:angle="1800"/>
            <style:style style:name="ShapeGrad" style:family="graphic">
              <style:graphic-properties draw:fill="gradient" draw:fill-gradient-name="SkyGrad" draw:shadow="visible" draw:shadow-offset-x="2pt" draw:shadow-offset-y="2pt" draw:shadow-color="#000000"/>
            </style:style>
            <style:style style:name="Master1-title" style:family="presentation">
              <style:text-properties fo:font-size="32pt" fo:font-weight="bold"/>
            </style:style>
            <style:presentation-page-layout style:name="TitleAndChart">
              <presentation:placeholder presentation:object="title" svg:x="10%" svg:y="10%" svg:width="80%" svg:height="15%"/>
            </style:presentation-page-layout>
          </office:styles>
          <office:automatic-styles>
            <style:page-layout style:name="PM1">
              <style:page-layout-properties fo:page-width="720pt" fo:page-height="405pt"/>
            </style:page-layout>
            <style:style style:name="dpMaster" style:family="drawing-page">
              <style:drawing-page-properties presentation:display-header="true" presentation:display-footer="true"/>
            </style:style>
          </office:automatic-styles>
          <office:master-styles>
            <draw:layer-set>
              <draw:layer draw:name="layout" draw:display="always"/>
              <draw:layer draw:name="hiddenLayer" draw:display="none"/>
            </draw:layer-set>
            <style:master-page style:name="Master1" style:page-layout-name="PM1" draw:style-name="dpMaster"/>
          </office:master-styles>
        </office:document-styles>`;

      const contentXml = `<?xml version="1.0"?>
        <office:document-content ${NS} office:version="1.3">
          <office:body>
            <office:presentation>
              <presentation:header-decl presentation:name="hdr1">Confidential</presentation:header-decl>
              <presentation:footer-decl presentation:name="ftr1">Acme Corp</presentation:footer-decl>
              <draw:page draw:name="Slide1" draw:master-page-name="Master1" presentation:presentation-page-layout-name="TitleAndChart" presentation:use-header-name="hdr1" presentation:use-footer-name="ftr1">
                <draw:frame presentation:class="title" presentation:style-name="Master1-title">
                  <draw:text-box><text:p>Q3 Deck</text:p></draw:text-box>
                </draw:frame>
                <draw:frame presentation:class="outline" presentation:placeholder="true" svg:x="10pt" svg:y="10pt" svg:width="100pt" svg:height="50pt">
                  <draw:text-box><text:p>Click to add text</text:p></draw:text-box>
                </draw:frame>
                <draw:rect draw:layer="hiddenLayer" svg:x="0pt" svg:y="0pt" svg:width="50pt" svg:height="50pt"/>
                <draw:rect draw:layer="layout" draw:z-index="10" draw:style-name="ShapeGrad" draw:corner-radius="6pt" svg:width="100pt" svg:height="50pt" draw:transform="rotate(0.5) translate(1in 2in)"/>
                <draw:custom-shape draw:z-index="2" svg:x="20pt" svg:y="80pt" svg:width="120pt" svg:height="60pt">
                  <draw:enhanced-geometry draw:type="right-arrow" svg:viewBox="0 0 21600 21600"/>
                </draw:custom-shape>
                <draw:frame draw:z-index="5" svg:x="300pt" svg:y="80pt" svg:width="350pt" svg:height="240pt">
                  <draw:object xlink:href="./Object 1"/>
                </draw:frame>
              </draw:page>
            </office:presentation>
          </office:body>
        </office:document-content>`;

      const bytes = zipSync({
        mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
        'styles.xml': strToU8(stylesXml),
        'content.xml': strToU8(contentXml),
        'Object 1/content.xml': strToU8(CHART_XML),
      });

      const pres: PresentationIR = parseOdp(bytes, { strict: true });
      validateDocumentIR(pres);

      expect(pres.metadata.officeVersion).toBe('1.3');
      const slide = pres.slides[0];
      expect(slide?.title).toBe('Q3 Deck');

      // Title inherited geometry from presentation-page-layout (10% of 720 = 72pt, 10% of 405 = 40.5pt)
      const titleEl = slide?.elements.find((e) => e.content.type === 'text' && e.content.blocks.some((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text === 'Q3 Deck')));
      expect(titleEl?.xPt).toBeCloseTo(72);
      expect(titleEl?.yPt).toBeCloseTo(40.5);
      if (titleEl?.content.type === 'text') {
        const p = titleEl.content.blocks[0];
        if (p?.kind === 'paragraph' && p.children[0]?.kind === 'text') {
          expect(p.children[0].style.fontSizePt).toBe(32);
          expect(p.children[0].style.bold).toBe(true);
        }
      }

      // Placeholder prompt suppressed, hiddenLayer rect suppressed
      const allText = slide?.elements
        .filter((e) => e.content.type === 'text')
        .flatMap((e) => (e.content.type === 'text' ? e.content.blocks : []))
        .map((b) => (b.kind === 'paragraph' ? b.children.map((c) => (c.kind === 'text' ? c.text : '')).join('') : ''))
        .join('|');
      expect(allText).not.toContain('Click to add text');
      expect(allText).toContain('Confidential');
      expect(allText).toContain('Acme Corp');

      // Explicit z-index attributes are preserved on elements for CSS stacking (custom-shape z=2, chart z=5, rect z=10)
      const zList = slide?.elements.map((e) => e.zIndex) ?? [];
      expect(zList).toContain(2);
      expect(zList).toContain(5);
      expect(zList).toContain(10);

      const rectEl = slide?.elements.find((e) => e.content.type === 'shape' && e.zIndex === 10);
      expect(rectEl?.xPt).toBeCloseTo(72);
      expect(rectEl?.yPt).toBeCloseTo(144);
      expect(rectEl?.rotationDeg).toBeCloseTo(-(0.5 * 180) / Math.PI, 1);
      expect(rectEl?.shadowCss).toContain('drop-shadow(');
      if (rectEl?.content.type === 'shape') {
        expect(rectEl.content.fillGradient).toContain('linear-gradient(');
      }

      const chartEl = slide?.elements.find((e) => e.content.type === 'chart');
      expect(chartEl?.content.type).toBe('chart');
    });
  });

  describe('Phase 5: MathML (mathml.ts)', () => {
    it('allows mlabeledtr and mspace width/height/depth while stripping semantics annotations', () => {
      const root = parseXml(
        `<math xmlns="http://www.w3.org/1998/Math/MathML">
          <semantics>
            <mtable>
              <mlabeledtr>
                <mtd><mtext>(1)</mtext></mtd>
                <mtd><mrow><mi>x</mi><mspace width="1em" height="2ex" depth="0.5ex"/><mi>y</mi></mrow></mtd>
              </mlabeledtr>
            </mtable>
            <annotation encoding="StarMath 5.0">x y</annotation>
            <annotation-xml encoding="MathML-Content"><apply/></annotation-xml>
          </semantics>
        </math>`,
        'Object 1/content.xml',
      );
      const node = sanitizeOdfMathMl(root);
      expect(node).toBeDefined();
      expect(node?.mathml).toContain('<mlabeledtr>');
      expect(node?.mathml).toContain('width="1em"');
      expect(node?.mathml).toContain('height="2ex"');
      expect(node?.mathml).toContain('depth="0.5ex"');
      expect(node?.mathml).not.toContain('annotation');
      expect(node?.fallbackText).toBe('x y');
    });
  });
});
