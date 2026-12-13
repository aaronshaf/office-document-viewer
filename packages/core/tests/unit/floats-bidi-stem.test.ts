import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  computeDocumentIntegrity,
  parseDocument,
  type BlockNode,
  type FlowDocumentIR,
  type ImageNode,
  type InlineNode,
  type OfficeDocumentIR,
  type TextRunNode,
} from '../../src/index.js';

const ACADEMIC_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus/academic');

function loadCorpus(name: string): OfficeDocumentIR {
  return parseDocument(new Uint8Array(readFileSync(resolve(ACADEMIC_DIR, name))));
}

function flatten(blocks: readonly BlockNode[] | undefined): BlockNode[] {
  const out: BlockNode[] = [];
  for (const b of blocks ?? []) {
    out.push(b);
    if (b.kind === 'table') for (const row of b.rows) for (const cell of row.cells) out.push(...flatten(cell.blocks));
  }
  return out;
}

function inlines(nodes: readonly InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.kind === 'hyperlink') out.push(...inlines(n.children));
    else if (n.kind === 'ruby') out.push(...inlines(n.base));
  }
  return out;
}

function flowInlines(doc: OfficeDocumentIR): InlineNode[] {
  if (doc.kind !== 'flow') throw new Error('expected a flow document');
  return doc.sections.flatMap((s) => flatten(s.blocks)).flatMap((b) => (b.kind === 'paragraph' ? inlines(b.children) : []));
}

const textRuns = (doc: OfficeDocumentIR): TextRunNode[] => flowInlines(doc).filter((n): n is TextRunNode => n.kind === 'text');
const images = (doc: OfficeDocumentIR): ImageNode[] => flowInlines(doc).filter((n): n is ImageNode => n.kind === 'image');

// ---------------------------------------------------------------------------
// Synthetic DOCX builder
// ---------------------------------------------------------------------------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

/** 1×1 transparent PNG. */
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);

function makeDocx(body: string): FlowDocumentIR {
  const bytes = zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId5" Type="${R}/image" Target="media/pic.png"/></Relationships>`),
    'word/media/pic.png': PNG,
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}"><w:body>${body}</w:body></w:document>`,
    ),
  });
  return parseDocument(bytes) as FlowDocumentIR;
}

function drawing(container: 'anchor' | 'inline', inner: string): string {
  const attrs = container === 'anchor' ? ' behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1" simplePos="0" relativeHeight="1"' : '';
  const simplePos = container === 'anchor' ? '<wp:simplePos x="0" y="0"/>' : '';
  return `<w:p><w:r><w:drawing><wp:${container}${attrs}>${simplePos}${inner}<wp:extent cx="1270000" cy="635000"/><wp:docPr id="1" name="Pic" descr="a figure"/><a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="pic.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:${container}></w:drawing></w:r></w:p>`;
}

const posH = (align: string): string => `<wp:positionH relativeFrom="column"><wp:align>${align}</wp:align></wp:positionH>`;
const posHOffset = '<wp:positionH relativeFrom="column"><wp:posOffset>100</wp:posOffset></wp:positionH>';
const posV = '<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>';

// ---------------------------------------------------------------------------
// 1. Floating figure layout
// ---------------------------------------------------------------------------

describe('wp:anchor floating-figure layout', () => {
  it('pandoc-image-textbox-caption.docx: anchored picture is a centered top-and-bottom figure', () => {
    const doc = loadCorpus('pandoc-image-textbox-caption.docx');
    const imgs = images(doc);
    expect(imgs.length).toBeGreaterThanOrEqual(1);
    expect(imgs[0]!.layout).toEqual({ wrap: 'topAndBottom', align: 'center' });
  });

  it('wrapSquare + align=right → { wrap: square, align: right }', () => {
    const doc = makeDocx(drawing('anchor', `${posH('right')}${posV}<wp:wrapSquare wrapText="bothSides"/>`));
    expect(images(doc)[0]!.layout).toEqual({ wrap: 'square', align: 'right' });
    expect(doc.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
  });

  it.each(['wrapTight', 'wrapThrough'])('%s maps to square wrapping', (wrapEl) => {
    const doc = makeDocx(drawing('anchor', `${posH('left')}${posV}<wp:${wrapEl} wrapText="bothSides"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/></wp:wrapPolygon></wp:${wrapEl}>`));
    expect(images(doc)[0]!.layout).toEqual({ wrap: 'square', align: 'left' });
  });

  it('wrapTopAndBottom without an alignment has no align', () => {
    const doc = makeDocx(drawing('anchor', `${posHOffset}${posV}<wp:wrapTopAndBottom/>`));
    expect(images(doc)[0]!.layout).toEqual({ wrap: 'topAndBottom' });
  });

  it('wrapNone with a centered alignment is treated as a block-level (top-and-bottom) figure', () => {
    const doc = makeDocx(drawing('anchor', `${posH('center')}${posV}<wp:wrapNone/>`));
    expect(images(doc)[0]!.layout).toEqual({ wrap: 'topAndBottom', align: 'center' });
  });

  it('wrapNone with an offset-only position carries no layout metadata', () => {
    const doc = makeDocx(drawing('anchor', `${posHOffset}${posV}<wp:wrapNone/>`));
    expect(images(doc)[0]!.layout).toBeUndefined();
  });

  it('ignores an unknown alignment value', () => {
    const doc = makeDocx(drawing('anchor', `${posH('inside')}${posV}<wp:wrapSquare wrapText="bothSides"/>`));
    expect(images(doc)[0]!.layout).toEqual({ wrap: 'square' });
  });

  it('plain wp:inline images never get a layout', () => {
    const doc = makeDocx(drawing('inline', ''));
    const [img] = images(doc);
    expect(img).toBeDefined();
    expect(img!.layout).toBeUndefined();
    expect('layout' in img!).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. w:dir / w:bdo bidirectional containers
// ---------------------------------------------------------------------------

describe('w:dir and w:bdo inline containers', () => {
  it('pandoc-dir-bdo-ruby.docx: dir→rtl, bdo→ltr + bidiOverride, surrounding text untouched', () => {
    const runs = textRuns(loadCorpus('pandoc-dir-bdo-ruby.docx'));
    const inDir = runs.find((r) => r.text === 'in dir ')!;
    const inBdo = runs.find((r) => r.text === 'in bdo ')!;
    expect(inDir.style.direction).toBe('rtl');
    expect(inDir.style.bidiOverride).toBeUndefined();
    expect(inBdo.style.direction).toBe('ltr');
    expect(inBdo.style.bidiOverride).toBe(true);
    const start = runs.find((r) => r.text === 'Start ')!;
    expect(start.style.direction).toBeUndefined();
    expect(start.style.bidiOverride).toBeUndefined();
    const end = runs.find((r) => r.text === 'end.')!;
    expect(end.style.direction).toBeUndefined();
  });

  it('w:bdo rtl forces rtl + override; w:dir ltr forces ltr without override', () => {
    const doc = makeDocx(
      `<w:p><w:bdo w:val="rtl"><w:r><w:t>aaa</w:t></w:r></w:bdo><w:dir w:val="ltr"><w:r><w:t>bbb</w:t></w:r></w:dir></w:p>`,
    );
    const [a, b] = textRuns(doc);
    expect(a!.style).toMatchObject({ direction: 'rtl', bidiOverride: true });
    expect(b!.style.direction).toBe('ltr');
    expect(b!.style.bidiOverride).toBeUndefined();
  });

  it('recurses into hyperlinks and nested containers (inner container wins)', () => {
    const doc = makeDocx(
      `<w:p><w:dir w:val="rtl"><w:hyperlink w:anchor="x"><w:r><w:t>link</w:t></w:r></w:hyperlink><w:bdo w:val="ltr"><w:r><w:t>inner</w:t></w:r></w:bdo><w:r><w:t>tail</w:t></w:r></w:dir></w:p>`,
    );
    const runs = textRuns(doc);
    expect(runs.map((r) => [r.text, r.style.direction, r.style.bidiOverride])).toEqual([
      ['link', 'rtl', undefined],
      ['inner', 'ltr', true],
      ['tail', 'rtl', undefined],
    ]);
  });

  it('ignores a container without a valid w:val but still keeps its text', () => {
    const doc = makeDocx(`<w:p><w:bdo w:val="weird"><w:r><w:t>keep</w:t></w:r></w:bdo><w:dir><w:r><w:t>me</w:t></w:r></w:dir></w:p>`);
    const runs = textRuns(doc);
    expect(runs.map((r) => r.text).join('')).toBe('keepme');
    for (const r of runs) {
      expect(r.style.direction).toBeUndefined();
      expect(r.style.bidiOverride).toBeUndefined();
    }
  });

  it('does not coalesce adjacent runs that differ only in bidiOverride', () => {
    const doc = makeDocx(
      `<w:p><w:dir w:val="rtl"><w:r><w:t>one</w:t></w:r></w:dir><w:bdo w:val="rtl"><w:r><w:t>two</w:t></w:r></w:bdo><w:bdo w:val="rtl"><w:r><w:t>three</w:t></w:r></w:bdo></w:p>`,
    );
    const runs = textRuns(doc);
    expect(runs.map((r) => [r.text, r.style.bidiOverride])).toEqual([
      ['one', undefined],
      ['twothree', true],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3. LibreOffice STEM / ODP fixtures (MPL-2.0)
// ---------------------------------------------------------------------------

describe('LibreOffice STEM & ODP corpus fixtures', () => {
  interface Expected {
    readonly kind: 'flow' | 'presentation';
    readonly equations?: number;
    readonly tables?: number;
    readonly figures?: number;
    readonly footnotes?: number;
    readonly slides?: number;
  }
  const FIXTURES: Readonly<Record<string, Expected>> = {
    'lo-equation-captions.docx': { kind: 'flow', equations: 2 },
    'lo-equation-scientific-numbering.docx': { kind: 'flow', equations: 1 },
    'lo-footnote.docx': { kind: 'flow', footnotes: 1 },
    'lo-math-accents.docx': { kind: 'flow', equations: 1 },
    'lo-math-delimiters.docx': { kind: 'flow', equations: 9 },
    'lo-math-escaping.docx': { kind: 'flow', equations: 1 },
    'lo-table-captions.docx': { kind: 'flow', tables: 1 },
    'lo-slides-16-9.odp': { kind: 'presentation', slides: 1 },
    'lo-slides-background.odp': { kind: 'presentation', slides: 1 },
    'lo-slides-cellspan.odp': { kind: 'presentation', slides: 1, tables: 1 },
    'lo-slides-svg-image.odp': { kind: 'presentation', slides: 1, figures: 1 },
    'lo-slides-table-fill.odp': { kind: 'presentation', slides: 1, tables: 1 },
  };

  it('covers all 12 fixtures', () => {
    expect(Object.keys(FIXTURES)).toHaveLength(12);
  });

  it.each(Object.entries(FIXTURES))('%s parses cleanly and is graded verified', (name, expected) => {
    const doc = loadCorpus(name);
    expect(doc.kind).toBe(expected.kind);
    expect(doc.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
    const report = computeDocumentIntegrity(doc);
    expect(report.grade).toBe('verified');
    expect(report.warningCount).toBe(0);
    expect(report.errorCount).toBe(0);
    expect(report.irViolationCount).toBe(0);
    expect(report.counts.equations).toBe(expected.equations ?? 0);
    expect(report.counts.tables).toBe(expected.tables ?? 0);
    expect(report.counts.figures).toBe(expected.figures ?? 0);
    expect(report.counts.footnotes).toBe(expected.footnotes ?? 0);
    expect(report.counts.slides).toBe(expected.slides ?? 0);
  });

  it('lo-slides-svg-image.odp loads its SVG as an image asset', () => {
    const doc = loadCorpus('lo-slides-svg-image.odp');
    expect(Object.values(doc.assets).some((a) => a.mimeType === 'image/svg+xml')).toBe(true);
  });
});
