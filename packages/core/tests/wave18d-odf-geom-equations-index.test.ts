import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseOdfChart } from '../src/formats/odf/chart.js';
import {
  evalOdfEquation,
  evalOdfEquations,
  expandOdfEnhancedPath,
  odfTextAreaInsetsPt,
  resolveOdfViewBox,
} from '../src/formats/odf/enhancedGeometry.js';
import { parseOdp } from '../src/formats/odf/odp.js';
import { parseOdt, type OdfIndexCatalog } from '../src/formats/odf/odt.js';
import { validateDocumentIR, type BlockNode, type FlowDocumentIR, type PresentationIR } from '../src/index.js';

const CORPUS = resolve(import.meta.dirname, '../../../tools/validation/vendor/office-format-facts/corpus');

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
].join(' ');

function makeOdt(contentXml: string, stylesXml?: string): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(contentXml),
  };
  if (stylesXml !== undefined) files['styles.xml'] = strToU8(stylesXml);
  return zipSync(files);
}

function makeOdp(contentXml: string): Uint8Array {
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(contentXml),
  });
}

function paragraphText(block: BlockNode): string {
  if (block.kind !== 'paragraph') return '';
  return block.children
    .map((child) => (child.kind === 'text' ? child.text : child.kind === 'hyperlink' ? '' : ''))
    .join('');
}

function allParagraphText(doc: FlowDocumentIR): string[] {
  return doc.sections.flatMap((section) => section.blocks.map(paragraphText)).filter((text) => text !== '');
}

function indexCatalog(doc: FlowDocumentIR): OdfIndexCatalog | undefined {
  const diag = doc.diagnostics.find((entry) => entry.code === 'ODF_INDEX_CATALOG');
  if (diag === undefined) return undefined;
  return JSON.parse(diag.message) as OdfIndexCatalog;
}

const VIEWBOX = resolveOdfViewBox(undefined);

describe('ODF draw:equation evaluator (ODF 1.3 §19.171)', () => {
  it('selects the then-branch only when the condition is greater than zero', () => {
    expect(evalOdfEquation('if(5, 100, 200)')).toBe(100);
    expect(evalOdfEquation('if(0, 100, 200)')).toBe(200);
    expect(evalOdfEquation('if(-3, 100, 200)')).toBe(200);
    expect(evalOdfEquation('if($0-10800,10800,$0)', { modifiers: [5400] })).toBe(5400);
  });

  it('reads $N modifiers and chains ?name with a cycle guard', () => {
    expect(evalOdfEquation('$0', { modifiers: [42] })).toBe(42);
    expect(evalOdfEquation('$3', { modifiers: [1] })).toBe(0);
    const chained = evalOdfEquations(
      [
        { name: 'f0', formula: '10' },
        { name: 'f1', formula: '?f0+5' },
      ],
      [],
      VIEWBOX,
    );
    expect(chained.f0).toBe(10);
    expect(chained.f1).toBe(15);

    const cycle = evalOdfEquations(
      [
        { name: 'f0', formula: '?f1+1' },
        { name: 'f1', formula: '?f0+1' },
      ],
      [],
      VIEWBOX,
    );
    expect(cycle.f0).toBe(2);
    expect(cycle.f1).toBe(1);
    expect(evalOdfEquations([{ name: 'f0', formula: '?f0' }], [], VIEWBOX).f0).toBe(0);
  });

  it('evaluates arithmetic, built-ins, and safe division', () => {
    expect(evalOdfEquation('left+$0', { modifiers: [3600], left: 0 })).toBe(3600);
    expect(evalOdfEquation('width')).toBe(21600);
    expect(evalOdfEquation('pi')).toBeCloseTo(Math.PI, 10);
    expect(evalOdfEquation('1/0')).toBe(0);
    expect(evalOdfEquation('abs(-4)')).toBe(4);
    expect(evalOdfEquation('sqrt(9)')).toBe(3);
    expect(evalOdfEquation('min(3,1,2)')).toBe(1);
    expect(evalOdfEquation('max(3,1)')).toBe(3);
    expect(evalOdfEquation('$0 *sin(?f0 *(pi/180))', { modifiers: [3600], equations: { f0: 45 } })).toBeCloseTo(
      3600 * Math.sin(Math.PI / 4),
      6,
    );
  });
});

describe('ODF svg:viewBox (ODF 1.3 §19.145)', () => {
  it('replaces absent, zero, and negative spans with 21600×21600', () => {
    expect(resolveOdfViewBox(undefined)).toEqual({ minX: 0, minY: 0, width: 21600, height: 21600 });
    expect(resolveOdfViewBox('0 0 0 100')).toEqual({ minX: 0, minY: 0, width: 21600, height: 21600 });
    expect(resolveOdfViewBox('0 0 -10 100')).toEqual({ minX: 0, minY: 0, width: 21600, height: 21600 });
    expect(resolveOdfViewBox('not a box')).toEqual({ minX: 0, minY: 0, width: 21600, height: 21600 });
    expect(resolveOdfViewBox('10 20 43200 100')).toEqual({ minX: 10, minY: 20, width: 43200, height: 100 });
  });
});

describe('ODF draw:enhanced-path commands', () => {
  it('keeps numeric moveto/lineto paths and full U ellipses stable', () => {
    expect(expandOdfEnhancedPath('M 0 0 L 21600 0 21600 21600 0 21600 0 0 Z N')).toBe(
      'M 0 0 L 21600 0 21600 21600 0 21600 0 0 Z',
    );
    expect(expandOdfEnhancedPath('U 10800 10800 10800 10800 0 360 Z N')).toBe(
      'M 10800 0 A 10800 10800 0 1 0 10800 21600 A 10800 10800 0 1 0 10800 0 Z Z',
    );
  });

  it('resolves ?name and $N and expands A/W/V/X/Y/T/N/F/S into a safe SVG path', () => {
    const solved = evalOdfEquations([{ name: 'x0', formula: 'if($0-10800,10800,$0)' }], [5400], VIEWBOX);
    const resolved = expandOdfEnhancedPath('M ?x0 0 L 21600 0 21600 21600 0 21600 Z', {
      modifiers: [5400],
      equations: solved,
    });
    expect(resolved).toBe('M 5400 0 L 21600 0 21600 21600 0 21600 Z');

    const quadrant = expandOdfEnhancedPath('M 3600 0 X 0 3600 L 0 18000 Y 3600 21600 N F S');
    expect(quadrant).toMatch(/^M 3600 0 C /);
    expect(quadrant).toContain('L 0 18000');
    expect(quadrant).not.toMatch(/\b[XYNFS]\b/);

    const arc = expandOdfEnhancedPath('M 0 10800 A 0 0 21600 21600 0 10800 21600 10800');
    const clockwise = expandOdfEnhancedPath('W 0 0 21600 21600 0 10800 21600 10800');
    const arcOnly = expandOdfEnhancedPath('V 0 0 21600 21600 0 10800 21600 10800');
    for (const d of [arc, clockwise, arcOnly]) {
      expect(d).toMatch(/\bC /);
      expect(d).not.toMatch(/\b[ABWV]\b/);
    }
    expect(arc).not.toBe(clockwise);

    const angle = expandOdfEnhancedPath('T 10800 10800 4000 2000 0 90');
    expect(angle).toMatch(/^M /);
    expect(angle).toMatch(/\bA /);
    expect(angle).not.toMatch(/\bT\b/);
  });

  it('turns a text-areas quad into padding inside the shape box', () => {
    const insets = odfTextAreaInsetsPt('2160 1080 19440 20520', VIEWBOX, 100, 50);
    expect(insets).toEqual({ left: 10, top: 2.5, right: 10, bottom: 2.5 });
    expect(odfTextAreaInsetsPt('0 0 21600 21600', VIEWBOX, 100, 50)).toBeUndefined();
  });
});

describe('live ODF custom shapes, charts, and indexes', () => {
  it('parses custom-shape-equations-3d.odp with a resolved path and no IR violations', () => {
    const bytes = new Uint8Array(readFileSync(`${CORPUS}/odp/custom-shape-equations-3d.odp`));
    const pres = parseOdp(bytes) as PresentationIR;
    expect(() => validateDocumentIR(pres)).not.toThrow();
    expect(pres.diagnostics.filter((d) => d.code === 'IR_INVARIANT')).toEqual([]);
    const shape = pres.slides[0]?.elements.find((el) => el.content.type === 'shape');
    expect(shape?.content.type === 'shape' && shape.content.svgPath).toBe(
      'M 5400 0 L 21600 0 21600 21600 0 21600 Z',
    );
    expect(shape?.content.type === 'shape' && shape.content.svgViewBox).toBe('0 0 21600 21600');
    const text = pres.slides[0]?.elements.find((el) => el.content.type === 'text');
    expect(text?.content.type === 'text' && paragraphText(text.content.blocks[0]!)).toBe('Parametric');
  });

  it('applies text-areas as text insets and defaults a non-positive viewBox', () => {
    const content = `<?xml version="1.0"?>
<office:document-content ${NS} office:version="1.3">
  <office:body><office:presentation>
    <draw:page draw:name="p1">
      <draw:custom-shape svg:x="0" svg:y="0" svg:width="100pt" svg:height="50pt">
        <text:p>Inset</text:p>
        <draw:enhanced-geometry svg:viewBox="0 0 0 100" draw:type="rectangle" draw:modifiers="2160"
          draw:text-areas="?f0 0 19440 21600" draw:enhanced-path="M 0 0 L 10 0 L 10 10 Z">
          <draw:equation draw:name="f0" draw:formula="$0"/>
        </draw:enhanced-geometry>
      </draw:custom-shape>
    </draw:page>
  </office:presentation></office:body>
</office:document-content>`;
    const pres = parseOdp(makeOdp(content));
    expect(() => validateDocumentIR(pres)).not.toThrow();
    const shape = pres.slides[0]?.elements.find((el) => el.content.type === 'shape');
    expect(shape?.content.type === 'shape' && shape.content.svgViewBox).toBe('0 0 21600 21600');
    const text = pres.slides[0]?.elements.find((el) => el.content.type === 'text');
    expect(text?.content.type === 'text' && text.content.insetsPt).toEqual({ left: 10, top: 0, right: 10, bottom: 0 });
  });

  it('renders toc-index-body-and-bib.odt from the cached index body and records metadata', () => {
    const bytes = new Uint8Array(readFileSync(`${CORPUS}/odt/toc-index-body-and-bib.odt`));
    const doc = parseOdt(bytes);
    expect(() => validateDocumentIR(doc)).not.toThrow();
    expect(doc.diagnostics.filter((d) => d.code === 'IR_INVARIANT')).toEqual([]);
    expect(allParagraphText(doc)).toEqual([
      'Contents',
      '1. Introduction ... 1',
      '1. Introduction',
      'See specification [ODF13] for details.',
    ]);
    expect(doc.metadata.protection?.enforced).toBe(true);
    const catalog = indexCatalog(doc);
    expect(catalog?.indexes[0]).toMatchObject({
      kind: 'table-of-content',
      name: 'Table of Contents1',
      protected: true,
      hasIndexBody: true,
      indexBodyEmpty: false,
      source: {
        outlineLevel: 2,
        useOutlineLevel: true,
        titleTemplate: 'Contents',
        entryTemplates: [
          {
            outlineLevel: 1,
            styleName: 'Standard',
            tokens: [
              'index-entry-link-start',
              'index-entry-text',
              'index-entry-tab-stop',
              'index-entry-page-number',
              'index-entry-link-end',
            ],
          },
        ],
      },
    });
    expect(catalog?.bibliographyMarks[0]).toMatchObject({
      type: 'techreport',
      identifier: 'ODF13',
      author: 'OASIS',
      title: 'OpenDocument v1.3',
      year: '2021',
      text: '[ODF13]',
    });
  });

  it('does not regenerate an empty index body and records alphabetical and bibliography sources', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <text:bibliography-configuration text:prefix="[" text:suffix="]" text:numbered-entries="false" text:sort-by-position="true" fo:language="en" fo:country="US">
          <text:sort-key text:key="author" text:sort-ascending="true"/>
        </text:bibliography-configuration>
      </office:styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS} office:version="1.3">
      <office:body><office:text>
        <text:table-of-content text:name="EmptyToc">
          <text:table-of-content-source text:outline-level="2" text:use-outline-level="true" text:use-index-marks="true">
            <text:index-title-template>Should Not Render</text:index-title-template>
          </text:table-of-content-source>
        </text:table-of-content>
        <text:h text:outline-level="1">Only Heading</text:h>
        <text:alphabetical-index text:protected="true">
          <text:alphabetical-index-source text:ignore-case="true" text:combine-entries="true"/>
          <text:index-body><text:p>Alpha cached</text:p></text:index-body>
        </text:alphabetical-index>
        <text:bibliography>
          <text:bibliography-source text:sort-by-position="false"/>
          <text:index-body/>
        </text:bibliography>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(makeOdt(content, styles));
    expect(() => validateDocumentIR(doc)).not.toThrow();
    expect(allParagraphText(doc)).toEqual(['Only Heading', 'Alpha cached']);
    const catalog = indexCatalog(doc);
    expect(catalog?.indexes.map((entry) => entry.kind)).toEqual([
      'table-of-content',
      'alphabetical-index',
      'bibliography',
    ]);
    expect(catalog?.indexes[0]).toMatchObject({
      hasIndexBody: false,
      indexBodyEmpty: true,
      source: { outlineLevel: 2, useOutlineLevel: true, useIndexMarks: true, titleTemplate: 'Should Not Render' },
    });
    expect(catalog?.indexes[1]).toMatchObject({
      protected: true,
      hasIndexBody: true,
      indexBodyEmpty: false,
      source: { ignoreCase: true, combineEntries: true },
    });
    expect(catalog?.indexes[2]).toMatchObject({ hasIndexBody: true, indexBodyEmpty: true });
    expect(catalog?.bibliographyConfiguration).toMatchObject({
      prefix: '[',
      suffix: ']',
      numberedEntries: false,
      sortByPosition: true,
      language: 'en',
      country: 'US',
      sortKeys: [{ key: 'author', ascending: true }],
    });
  });

  it('parses chart:error-indicator and a linear chart:regression-curve', () => {
    const xml = `<?xml version="1.0"?>
<office:document-content ${NS} office:version="1.3">
  <office:body><office:chart>
    <chart:chart chart:class="chart:bar">
      <chart:plot-area>
        <chart:series chart:values-cell-range-address="local-table.B2:B4">
          <chart:error-indicator chart:error-category="percentage" chart:error-percentage="10"/>
          <chart:regression-curve chart:regression-type="linear"/>
        </chart:series>
        <chart:series chart:values-cell-range-address="local-table.C2:C4">
          <chart:error-indicator chart:error-category="constant" chart:error-upper-limit="1.5" chart:error-lower-limit="1.5"/>
          <chart:regression-curve chart:regression-type="none"/>
        </chart:series>
      </chart:plot-area>
      <table:table table:name="local-table">
        <table:table-header-rows><table:table-row>
          <table:table-cell/>
          <table:table-cell><text:p>Observed</text:p></table:table-cell>
          <table:table-cell><text:p>Steady</text:p></table:table-cell>
        </table:table-row></table:table-header-rows>
        <table:table-row>
          <table:table-cell><text:p>A</text:p></table:table-cell>
          <table:table-cell office:value="2"><text:p>2</text:p></table:table-cell>
          <table:table-cell office:value="4"><text:p>4</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>B</text:p></table:table-cell>
          <table:table-cell office:value="4"><text:p>4</text:p></table:table-cell>
          <table:table-cell office:value="4"><text:p>4</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>C</text:p></table:table-cell>
          <table:table-cell office:value="6"><text:p>6</text:p></table:table-cell>
          <table:table-cell office:value="4"><text:p>4</text:p></table:table-cell>
        </table:table-row>
      </table:table>
    </chart:chart>
  </office:chart></office:body>
</office:document-content>`;
    const chart = parseOdfChart(xml);
    expect(chart?.series[0]?.errorBars).toEqual([0.2, 0.4, 0.6]);
    expect(chart?.series[1]?.errorBars).toEqual([1.5, 1.5, 1.5]);
    expect(chart?.secondaryChartKind).toBe('line');
    expect(chart?.secondarySeries).toHaveLength(1);
    expect(chart?.secondarySeries?.[0]?.name).toBe('y = 2x + 2');
    expect(chart?.secondarySeries?.[0]?.values).toEqual([2, 4, 6]);
  });
});
