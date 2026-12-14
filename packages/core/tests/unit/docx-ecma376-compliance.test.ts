import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  computeDocumentIntegrity,
  parseDocument,
  parseStyles,
  resolveRunStyle,
  type BlockNode,
  type ChartNode,
  type FlowDocumentIR,
  type FootnoteRefNode,
  type ImageNode,
  type InlineNode,
  type MathNode,
  type ParagraphBlock,
  type TableBlock,
  type TextRunNode,
} from '../../src/index.js';
import { normalizeRelationshipType } from '../../src/archive/opc.js';
import { collectIgnorableNamespaces } from '../../src/formats/docx/index.js';
import { formatNumber } from '../../src/formats/docx/numbering.js';
import { canonicalNamespace, parseXml } from '../../src/xml/parser.js';

// ---------------------------------------------------------------------------
// Namespace sets: ECMA-376 Transitional vs ISO/IEC 29500 Strict
// ---------------------------------------------------------------------------

interface NsSet {
  readonly w: string;
  readonly r: string;
  readonly a: string;
  readonly wp: string;
  readonly c: string;
  readonly pic: string;
  readonly m: string;
  /** Relationship type prefix (without trailing slash). */
  readonly rt: string;
}

const TRANSITIONAL: NsSet = {
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  c: 'http://schemas.openxmlformats.org/drawingml/2006/chart',
  pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture',
  m: 'http://schemas.openxmlformats.org/officeDocument/2006/math',
  rt: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
};

const STRICT: NsSet = {
  w: 'http://purl.oclc.org/ooxml/wordprocessingml/main',
  r: 'http://purl.oclc.org/ooxml/officeDocument/relationships',
  a: 'http://purl.oclc.org/ooxml/drawingml/main',
  wp: 'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing',
  c: 'http://purl.oclc.org/ooxml/drawingml/chart',
  pic: 'http://purl.oclc.org/ooxml/drawingml/picture',
  m: 'http://purl.oclc.org/ooxml/officeDocument/math',
  rt: 'http://purl.oclc.org/ooxml/officeDocument/relationships',
};

const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

// ---------------------------------------------------------------------------
// Package builder
// ---------------------------------------------------------------------------

interface Pkg {
  readonly ns?: NsSet;
  readonly body: string;
  /** Extra children of the final `w:sectPr`. */
  readonly sectPrInner?: string;
  /** Extra attributes on `w:document` (e.g. `mc:Ignorable`, extra `xmlns:*`). */
  readonly rootAttrs?: string;
  /** `w:style` elements. */
  readonly styles?: string;
  /** `w:abstractNum` / `w:num` elements. */
  readonly numbering?: string;
  /** Children of `w:settings`. */
  readonly settings?: string;
  /** Footnote ids to generate in `footnotes.xml` / endnote ids in `endnotes.xml`. */
  readonly footnoteIds?: readonly number[];
  readonly endnoteIds?: readonly number[];
  readonly comments?: string;
  readonly chart?: string;
  readonly theme?: boolean;
  readonly image?: boolean;
}

function makeDocx(pkg: Pkg): Uint8Array {
  const ns = pkg.ns ?? TRANSITIONAL;
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${ns.w}" xmlns:r="${ns.r}" xmlns:a="${ns.a}" xmlns:wp="${ns.wp}" xmlns:c="${ns.c}" xmlns:pic="${ns.pic}" xmlns:m="${ns.m}" xmlns:mc="${MC}" ${pkg.rootAttrs ?? ''}>
  <w:body>${pkg.body}<w:sectPr>${pkg.sectPrInner ?? ''}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body>
</w:document>`;

  const noteXml = (kind: 'footnote' | 'endnote', ids: readonly number[]): string =>
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${kind}s xmlns:w="${ns.w}">${ids
      .map((id) => `<w:${kind} w:id="${id}"><w:p><w:r><w:t>Note ${id}</w:t></w:r></w:p></w:${kind}>`)
      .join('')}</w:${kind}s>`;

  const overrides: string[] = [
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`,
  ];
  const rels: string[] = [];
  const parts: Record<string, Uint8Array> = {};
  const add = (partName: string, relType: string, target: string, contentType: string, xml: string | Uint8Array, relId?: string): void => {
    overrides.push(`<Override PartName="/${partName}" ContentType="${contentType}"/>`);
    rels.push(`<Relationship Id="${relId ?? `rId${rels.length + 1}`}" Type="${ns.rt}/${relType}" Target="${target}"/>`);
    parts[partName] = typeof xml === 'string' ? strToU8(xml) : xml;
  };
  const wrap = (root: string, inner: string): string =>
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${root} xmlns:w="${ns.w}" xmlns:r="${ns.r}">${inner}</w:${root}>`;

  if (pkg.styles !== undefined) add('word/styles.xml', 'styles', 'styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml', wrap('styles', pkg.styles));
  if (pkg.numbering !== undefined) add('word/numbering.xml', 'numbering', 'numbering.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml', wrap('numbering', pkg.numbering));
  if (pkg.settings !== undefined) add('word/settings.xml', 'settings', 'settings.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml', wrap('settings', pkg.settings));
  if (pkg.footnoteIds !== undefined) add('word/footnotes.xml', 'footnotes', 'footnotes.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml', noteXml('footnote', pkg.footnoteIds));
  if (pkg.endnoteIds !== undefined) add('word/endnotes.xml', 'endnotes', 'endnotes.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml', noteXml('endnote', pkg.endnoteIds));
  if (pkg.comments !== undefined) add('word/comments.xml', 'comments', 'comments.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml', wrap('comments', pkg.comments));
  if (pkg.theme === true) {
    add(
      'word/theme/theme1.xml',
      'theme',
      'theme/theme1.xml',
      'application/vnd.openxmlformats-officedocument.theme+xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="${ns.a}" name="t"><a:themeElements><a:clrScheme name="t">
        <a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
        <a:accent1><a:srgbClr val="1F4E79"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>
        <a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>
        <a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
      </a:clrScheme></a:themeElements></a:theme>`,
    );
  }
  if (pkg.chart !== undefined) add('word/charts/chart1.xml', 'chart', 'charts/chart1.xml', 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml', pkg.chart, 'rIdChart');
  if (pkg.image === true) {
    rels.push(`<Relationship Id="rIdImg" Type="${ns.rt}/image" Target="media/image1.png"/>`);
    parts['word/media/image1.png'] = PNG_1X1;
  }

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>${overrides.join('')}</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${ns.rt}/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">${rels.join('')}</Relationships>`;

  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(docRels),
    ...parts,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function flow(bytes: Uint8Array): FlowDocumentIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error('expected flow document');
  return doc;
}

const parse = (pkg: Pkg): FlowDocumentIR => flow(makeDocx(pkg));

function blocksOf(doc: FlowDocumentIR): BlockNode[] {
  return doc.sections.flatMap((s) => [...s.blocks]);
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return blocksOf(doc).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
}

function firstTable(doc: FlowDocumentIR): TableBlock {
  const t = blocksOf(doc).find((b): b is TableBlock => b.kind === 'table');
  if (!t) throw new Error('no table');
  return t;
}

function allInlines(doc: FlowDocumentIR): InlineNode[] {
  return paragraphs(doc).flatMap((p) => [...p.children]);
}

const textRuns = (p: ParagraphBlock | undefined): TextRunNode[] => (p?.children ?? []).filter((n): n is TextRunNode => n.kind === 'text');
const markers = (doc: FlowDocumentIR, kind: 'footnote' | 'endnote'): string[] =>
  allInlines(doc)
    .filter((n): n is FootnoteRefNode => n.kind === 'footnoteRef' && n.noteKind === kind)
    .map((n) => n.marker);

const para = (text: string, pPr = '', rPr = ''): string =>
  `<w:p>${pPr === '' ? '' : `<w:pPr>${pPr}</w:pPr>`}<w:r>${rPr === '' ? '' : `<w:rPr>${rPr}</w:rPr>`}<w:t>${text}</w:t></w:r></w:p>`;
const cell = (text: string, tcPr = ''): string => `<w:tc><w:tcPr>${tcPr}</w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
const cellText = (c: TableBlock['rows'][number]['cells'][number]): string =>
  c.blocks.flatMap((b) => (b.kind === 'paragraph' ? b.children : [])).map((n) => (n.kind === 'text' ? n.text : '')).join('');
const fnRef = (id: number): string => `<w:r><w:footnoteReference w:id="${id}"/></w:r>`;
const enRef = (id: number): string => `<w:r><w:endnoteReference w:id="${id}"/></w:r>`;
const refPara = (...refs: string[]): string => `<w:p>${refs.join('')}</w:p>`;

// ===========================================================================
// WAVE 14A
// ===========================================================================

describe('Wave 14A: w:sdt around table rows and cells', () => {
  it('unwraps rows and cells inside nested sdt / ins / customXml wrappers', () => {
    const body = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
      <w:tr>${cell('r1c1')}${cell('r1c2')}</w:tr>
      <w:sdt><w:sdtPr/><w:sdtContent>
        <w:tr><w:sdt><w:sdtContent>${cell('r2c1')}</w:sdtContent></w:sdt><w:sdt><w:sdtContent><w:sdt><w:sdtContent>${cell('r2c2')}</w:sdtContent></w:sdt></w:sdtContent></w:sdt></w:tr>
        <w:sdt><w:sdtContent><w:tr><w:customXml w:element="x">${cell('r3c1')}</w:customXml><w:ins w:id="1" w:author="a">${cell('r3c2')}</w:ins></w:tr></w:sdtContent></w:sdt>
      </w:sdtContent></w:sdt></w:tbl>`;
    const table = firstTable(parse({ body }));
    expect(table.rows.map((r) => r.cells.map(cellText))).toEqual([
      ['r1c1', 'r1c2'],
      ['r2c1', 'r2c2'],
      ['r3c1', 'r3c2'],
    ]);
  });
});

describe('Wave 14A: w:ptab positional tabs', () => {
  const tabs = (xml: string): InlineNode[] => (paragraphs(parse({ body: `<w:p>${xml}</w:p>` }))[0]?.children ?? []).filter((n) => n.kind === 'tab');

  it('carries alignment and leader, mapping middleDot→dot and heavy→underscore', () => {
    expect(tabs('<w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="dot"/><w:ptab w:alignment="center" w:leader="middleDot"/><w:ptab w:alignment="left" w:leader="heavy"/></w:r>')).toEqual([
      { kind: 'tab', alignment: 'right', leader: 'dot' },
      { kind: 'tab', alignment: 'center', leader: 'dot' },
      { kind: 'tab', alignment: 'left', leader: 'underscore' },
    ]);
  });

  it('leaves a plain w:tab bare', () => {
    expect(tabs('<w:r><w:tab/></w:r>')).toEqual([{ kind: 'tab' }]);
  });
});

describe('Wave 14A: a:xfrm flipH / flipV', () => {
  const picture = (xfrmAttrs: string): string => `<w:p><w:r><w:drawing>
    <wp:inline><wp:extent cx="1270000" cy="635000"/><wp:docPr id="1" name="P" descr="alt"/>
      <a:graphic><a:graphicData uri="${TRANSITIONAL.pic}"><pic:pic>
        <pic:nvPicPr><pic:cNvPr id="0" name="p.png"/><pic:cNvPicPr/></pic:nvPicPr>
        <pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
        <pic:spPr><a:xfrm ${xfrmAttrs}><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm></pic:spPr>
      </pic:pic></a:graphicData></a:graphic>
    </wp:inline></w:drawing></w:r></w:p>`;
  const imageOf = (attrs: string): ImageNode =>
    allInlines(parse({ body: picture(attrs), image: true })).find((n): n is ImageNode => n.kind === 'image') as ImageNode;

  it('sets the flags for "1"/"true" and omits them otherwise', () => {
    expect(imageOf('flipH="1" flipV="true"')).toMatchObject({ flipH: true, flipV: true });
    const none = imageOf('flipH="0" flipV="false"');
    expect(none.flipH).toBeUndefined();
    expect(none.flipV).toBeUndefined();
  });
});

describe('Wave 14A: diagonal cell borders', () => {
  it('maps w:tl2br / w:tr2bl and drops "nil" diagonals', () => {
    const body = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid><w:tr>
      ${cell('a', '<w:tcBorders><w:tl2br w:val="single" w:sz="8" w:color="FF0000"/><w:tr2bl w:val="dashed" w:sz="4" w:color="0000FF"/></w:tcBorders>')}
      ${cell('b', '<w:tcBorders><w:tl2br w:val="nil"/></w:tcBorders>')}</w:tr></w:tbl>`;
    const [a, b] = firstTable(parse({ body })).rows[0]?.cells ?? [];
    expect(a?.diagonalDown).toMatchObject({ style: 'single', widthPt: 1, color: '#ff0000' });
    expect(a?.diagonalUp).toMatchObject({ style: 'dashed', widthPt: 0.5, color: '#0000ff' });
    expect(b?.diagonalDown).toBeUndefined();
    expect(b?.diagonalUp).toBeUndefined();
  });
});

describe('Wave 14A: list markerStyle / start', () => {
  const numbering = `<w:abstractNum w:abstractNumId="0">
      <w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:rPr><w:b/><w:color w:val="C00000"/></w:rPr></w:lvl>
      <w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/><w:lvlText w:val="&#xF0B7;"/></w:lvl>
    </w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
  const item = (ilvl: number): string => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`;

  it('exposes the level rPr as markerStyle and the counter value as start (ordered only)', () => {
    const [first, second, bullet] = paragraphs(parse({ body: item(0) + item(0) + item(1), numbering })).map((p) => p.list);
    expect(first).toMatchObject({ ordered: true, markerText: '3.', start: 3, markerStyle: { bold: true, color: '#c00000' } });
    expect(second).toMatchObject({ markerText: '4.', start: 4 });
    expect(bullet?.start).toBeUndefined();
    expect(bullet?.markerStyle).toBeUndefined();
  });
});

describe('Wave 14A: w:link paired styles', () => {
  const styles = `<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:link w:val="QuoteChar"/></w:style>
    <w:style w:type="character" w:styleId="QuoteChar"><w:name w:val="Quote Char"/><w:link w:val="Quote"/><w:rPr><w:i/><w:color w:val="336699"/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="Own"><w:name w:val="Own"/><w:link w:val="OwnChar"/><w:rPr><w:color w:val="112233"/></w:rPr></w:style>
    <w:style w:type="character" w:styleId="OwnChar"><w:name w:val="Own Char"/><w:link w:val="Own"/><w:rPr><w:b/><w:color w:val="ABCDEF"/></w:rPr></w:style>`;
  const sheet = parseStyles(`<w:styles xmlns:w="${TRANSITIONAL.w}">${styles}</w:styles>`, undefined);

  it('parses w:link and lets the linked style fill gaps while the style’s own properties win', () => {
    expect(sheet.styles.get('Quote')?.link).toBe('QuoteChar');
    expect(resolveRunStyle(sheet, { paragraphStyleId: 'Quote' }).style).toMatchObject({ italic: true, color: '#336699' });
    const own = resolveRunStyle(sheet, { paragraphStyleId: 'Own' }).style;
    expect(own.color).toBe('#112233');
    expect(own.bold).toBe(true);
  });

  it('resolves an rStyle naming a paragraph style through its linked character style', () => {
    const doc = parse({ body: para('q', '', '<w:rStyle w:val="Quote"/>'), styles });
    expect(textRuns(paragraphs(doc)[0])[0]).toMatchObject({ style: { italic: true, color: '#336699' } });
  });
});

// ===========================================================================
// WAVE 14B §1: ISO/IEC 29500 Strict OOXML
// ===========================================================================

describe('Wave 14B: Strict OOXML namespace and relationship normalization', () => {
  it('canonicalNamespace maps every Strict URI to its Transitional twin and passes others through', () => {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ['http://purl.oclc.org/ooxml/wordprocessingml/main', 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'],
      ['http://purl.oclc.org/ooxml/officeDocument/relationships', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'],
      ['http://purl.oclc.org/ooxml/drawingml/main', 'http://schemas.openxmlformats.org/drawingml/2006/main'],
      ['http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing', 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'],
      ['http://purl.oclc.org/ooxml/drawingml/chart', 'http://schemas.openxmlformats.org/drawingml/2006/chart'],
      ['http://purl.oclc.org/ooxml/drawingml/diagram', 'http://schemas.openxmlformats.org/drawingml/2006/diagram'],
      ['http://purl.oclc.org/ooxml/drawingml/picture', 'http://schemas.openxmlformats.org/drawingml/2006/picture'],
      ['http://purl.oclc.org/ooxml/officeDocument/math', 'http://schemas.openxmlformats.org/officeDocument/2006/math'],
      ['http://purl.oclc.org/ooxml/presentationml/main', 'http://schemas.openxmlformats.org/presentationml/2006/main'],
      ['http://purl.oclc.org/ooxml/spreadsheetml/main', 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'],
    ];
    for (const [strict, transitional] of pairs) expect(canonicalNamespace(strict)).toBe(transitional);
    expect(canonicalNamespace('urn:schemas-microsoft-com:vml')).toBe('urn:schemas-microsoft-com:vml');
    expect(canonicalNamespace(TRANSITIONAL.w)).toBe(TRANSITIONAL.w);
  });

  it('parseXml resolves Strict element AND attribute namespaces to Transitional URIs (and leaves xmlns declarations alone)', () => {
    const root = parseXml(`<w:p xmlns:w="${STRICT.w}" xmlns:r="${STRICT.r}" r:id="x"><w:r/></w:p>`);
    expect(root.ns).toBe(TRANSITIONAL.w);
    expect(root.attrs.find((a) => a.localName === 'id')?.ns).toBe(TRANSITIONAL.r);
    expect(root.attrs.find((a) => a.prefix === 'xmlns' && a.localName === 'w')?.value).toBe(STRICT.w);
    const child = root.children.find((c) => c.type === 'element');
    expect(child?.type === 'element' ? child.ns : undefined).toBe(TRANSITIONAL.w);
  });

  it('normalizeRelationshipType rewrites only the Strict officeDocument relationship prefix', () => {
    expect(normalizeRelationshipType('http://purl.oclc.org/ooxml/officeDocument/relationships/styles')).toBe(`${TRANSITIONAL.r}/styles`);
    expect(normalizeRelationshipType('http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument')).toBe(`${TRANSITIONAL.r}/officeDocument`);
    expect(normalizeRelationshipType(`${TRANSITIONAL.r}/theme`)).toBe(`${TRANSITIONAL.r}/theme`);
    expect(normalizeRelationshipType('http://example.com/custom')).toBe('http://example.com/custom');
  });

  describe('a complete Strict .docx', () => {
    const body = `
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Strict Heading</w:t></w:r></w:p>
      <w:p><w:r><w:rPr><w:b w:val="true"/></w:rPr><w:t>Bold strict text</w:t></w:r><w:r><w:t xml:space="preserve"> and plain.</w:t></w:r>${fnRef(1)}</w:p>
      <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:ind w:start="720" w:end="360"/></w:pPr><w:r><w:t>Listed</w:t></w:r></w:p>
      <w:p><w:r><w:drawing><wp:inline><wp:extent cx="5486400" cy="3200400"/><wp:docPr id="1" name="Chart 1"/>
        <a:graphic><a:graphicData uri="${STRICT.c}"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
      <w:p><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath></w:p>
      <w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Commented</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>`;
    const chart = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <c:chartSpace xmlns:c="${STRICT.c}" xmlns:a="${STRICT.a}" xmlns:r="${STRICT.r}"><c:chart><c:plotArea><c:layout/>
        <c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/>
          <c:tx><c:strRef><c:f>S!$A$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Revenue</c:v></c:pt></c:strCache></c:strRef></c:tx>
          <c:cat><c:strRef><c:f>S!$A$2</c:f><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>N</c:v></c:pt><c:pt idx="1"><c:v>S</c:v></c:pt></c:strCache></c:strRef></c:cat>
          <c:val><c:numRef><c:f>S!$B$2</c:f><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt></c:numCache></c:numRef></c:val>
        </c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`;
    const strictDoc = (): FlowDocumentIR =>
      parse({
        ns: STRICT,
        body,
        theme: true,
        chart,
        footnoteIds: [1],
        comments: `<w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>Nice</w:t></w:r></w:p></w:comment>`,
        styles: `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
          <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext w:val="true"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b w:val="true"/><w:color w:val="1F4E79"/></w:rPr></w:style>`,
        numbering: `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`,
      });

    it('parses cleanly: verified grade, zero warnings/errors, headings, bold, list, chart, math, note and comment', () => {
      const doc = strictDoc();
      const integrity = computeDocumentIntegrity(doc);
      expect(integrity.grade).toBe('verified');
      expect(doc.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
      expect(integrity.counts.headings).toBe(1);
      expect(integrity.counts.equations).toBe(1);

      const paras = paragraphs(doc);
      expect(paras[0]).toMatchObject({ headingLevel: 1, styleId: 'Heading1' });
      expect(textRuns(paras[0])[0]?.style).toMatchObject({ bold: true, color: '#1f4e79' });
      expect(textRuns(paras[1])[0]).toMatchObject({ text: 'Bold strict text', style: { bold: true } });
      expect(textRuns(paras[1])[1]?.style.bold).toBeUndefined();

      expect(paras[2]?.list).toMatchObject({ ordered: true, markerText: '1.' });
      expect(paras[2]?.style).toMatchObject({ indentLeftPt: 36, indentRightPt: 18 });

      const chartNode = allInlines(doc).find((n): n is ChartNode => n.kind === 'chart');
      expect(chartNode?.chartKind).toBe('column');
      expect(chartNode?.series[0]?.name).toBe('Revenue');
      expect(chartNode?.categories).toEqual(['N', 'S']);

      const math = allInlines(doc).find((n): n is MathNode => n.kind === 'math');
      expect(math?.fallbackText).toContain('x=1');

      expect(markers(doc, 'footnote')).toEqual(['1']);
      expect(doc.footnotes['fn1']?.blocks.length).toBeGreaterThan(0);
      expect(doc.comments?.['0']).toMatchObject({ author: 'Ann', text: 'Nice' });
      const commented = textRuns(paras[5])[0];
      expect(commented?.commentIds).toEqual(['0']);
    });

    it('yields the same IR as the equivalent Transitional package', () => {
      const strict = strictDoc();
      const transitional = parse({
        ns: TRANSITIONAL,
        body: body.replaceAll(STRICT.c, TRANSITIONAL.c),
        theme: true,
        chart: chart.replaceAll(STRICT.c, TRANSITIONAL.c).replaceAll(STRICT.a, TRANSITIONAL.a).replaceAll(STRICT.r, TRANSITIONAL.r),
        footnoteIds: [1],
        comments: `<w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>Nice</w:t></w:r></w:p></w:comment>`,
        styles: `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
          <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext w:val="true"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b w:val="true"/><w:color w:val="1F4E79"/></w:rPr></w:style>`,
        numbering: `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`,
      });
      expect(strict.sections).toEqual(transitional.sections);
      expect(strict.footnotes).toEqual(transitional.footnotes);
      expect(strict.comments).toEqual(transitional.comments);
    });
  });

  it('an inline image relationship with a Strict `/image` type resolves', () => {
    const doc = parse({
      ns: STRICT,
      image: true,
      body: `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1270000" cy="635000"/><wp:docPr id="1" name="P" descr="alt"/>
        <a:graphic><a:graphicData uri="${STRICT.pic}"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="p.png"/><pic:cNvPicPr/></pic:nvPicPr>
        <pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic>
        </wp:inline></w:drawing></w:r></w:p>`,
    });
    const image = allInlines(doc).find((n): n is ImageNode => n.kind === 'image');
    expect(image).toBeDefined();
    expect(Object.keys(doc.assets).length).toBe(1);
    expect(doc.diagnostics.filter((d) => d.severity === 'warning' || d.severity === 'error')).toEqual([]);
  });
});

// ===========================================================================
// WAVE 14B §2.1: w:contextualSpacing
// ===========================================================================

describe('Wave 14B: §17.3.1.9 w:contextualSpacing', () => {
  const styles = `
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:before="100" w:after="200"/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="ListPara"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="100" w:after="200"/><w:contextualSpacing/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="Child"><w:name w:val="Child"/><w:basedOn w:val="ListPara"/></w:style>
    <w:style w:type="paragraph" w:styleId="Other"><w:name w:val="Other"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="100" w:after="200"/><w:contextualSpacing/></w:pPr></w:style>`;
  const sp = (id: string, text: string, extra = ''): string => para(text, `<w:pStyle w:val="${id}"/>${extra}`);

  it('stores contextualSpacing on ParagraphStyle and inherits it down the style chain', () => {
    const [list, child, normal] = paragraphs(parse({ body: sp('ListPara', 'a') + sp('Child', 'b') + sp('Normal', 'c'), styles }));
    expect(list?.style.contextualSpacing).toBe(true);
    expect(child?.style.contextualSpacing).toBe(true);
    expect(normal?.style.contextualSpacing).toBeUndefined();
  });

  it('collapses spaceAfter/spaceBefore between consecutive paragraphs of the SAME style', () => {
    const [a, b, c] = paragraphs(parse({ body: sp('ListPara', 'a') + sp('ListPara', 'b') + sp('ListPara', 'c'), styles }));
    expect(a?.style).toMatchObject({ spaceBeforePt: 5, spaceAfterPt: 0 });
    expect(b?.style).toMatchObject({ spaceBeforePt: 0, spaceAfterPt: 0 });
    expect(c?.style).toMatchObject({ spaceBeforePt: 0, spaceAfterPt: 10 });
  });

  it('does NOT collapse across different styles, even when both set contextualSpacing', () => {
    const [a, b, c] = paragraphs(parse({ body: sp('ListPara', 'a') + sp('Other', 'b') + sp('Child', 'c'), styles }));
    expect(a?.style).toMatchObject({ spaceBeforePt: 5, spaceAfterPt: 10 });
    expect(b?.style).toMatchObject({ spaceBeforePt: 5, spaceAfterPt: 10 });
    expect(c?.style).toMatchObject({ spaceBeforePt: 5, spaceAfterPt: 10 });
  });

  it('collapses only the matching neighbour pair in a mixed run', () => {
    const [a, b, c] = paragraphs(parse({ body: sp('ListPara', 'a') + sp('ListPara', 'b') + sp('Normal', 'c'), styles }));
    expect(a?.style.spaceAfterPt).toBe(0);
    expect(b?.style).toMatchObject({ spaceBeforePt: 0, spaceAfterPt: 10 });
    expect(c?.style.spaceBeforePt).toBe(5);
  });

  it('does not collapse when the toggle is switched off or absent on one side', () => {
    const [a, b] = paragraphs(parse({ body: sp('ListPara', 'a') + sp('ListPara', 'b', '<w:contextualSpacing w:val="0"/>'), styles }));
    expect(a?.style.spaceAfterPt).toBe(10);
    expect(b?.style).toMatchObject({ spaceBeforePt: 5 });
    expect(b?.style.contextualSpacing).toBeUndefined();
  });

  it('applies inside table cells', () => {
    const body = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr/>${sp('ListPara', 'x')}${sp('ListPara', 'y')}</w:tc></w:tr></w:tbl>`;
    const [x, y] = (firstTable(parse({ body, styles })).rows[0]?.cells[0]?.blocks ?? []) as ParagraphBlock[];
    expect(x?.style.spaceAfterPt).toBe(0);
    expect(y?.style.spaceBeforePt).toBe(0);
  });
});

// ===========================================================================
// WAVE 14B §2.2: w:ind start / end
// ===========================================================================

describe('Wave 14B: §17.3.1.12 w:ind @w:start / @w:end', () => {
  const ind = (attrs: string): ParagraphBlock['style'] => (paragraphs(parse({ body: para('x', `<w:ind ${attrs}/>`) }))[0] as ParagraphBlock).style;

  it('reads w:start / w:end as the logical left / right indents', () => {
    expect(ind('w:start="720" w:end="360"')).toMatchObject({ indentLeftPt: 36, indentRightPt: 18 });
  });

  it('supports hanging and firstLine alongside start/end', () => {
    expect(ind('w:start="720" w:hanging="360"')).toMatchObject({ indentLeftPt: 36, firstLineIndentPt: -18 });
    expect(ind('w:start="720" w:firstLine="240"')).toMatchObject({ indentLeftPt: 36, firstLineIndentPt: 12 });
  });

  it('prefers w:start / w:end over legacy w:left / w:right when both spellings are present (ECMA-376 §17.3.1.12)', () => {
    expect(ind('w:left="200" w:start="720" w:right="100" w:end="360"')).toMatchObject({ indentLeftPt: 36, indentRightPt: 18 });
  });

  it('start/end inherit from styles like left/right', () => {
    const styles = `<w:style w:type="paragraph" w:styleId="Indented"><w:name w:val="Indented"/><w:pPr><w:ind w:start="1440" w:end="720"/></w:pPr></w:style>`;
    const p = paragraphs(parse({ body: para('x', '<w:pStyle w:val="Indented"/>'), styles }))[0];
    expect(p?.style).toMatchObject({ indentLeftPt: 72, indentRightPt: 36 });
  });
});

// ===========================================================================
// WAVE 14B §2.3: ST_Border nil / none
// ===========================================================================

describe('Wave 14B: §17.18.10 ST_Border "nil" / "none" explicit suppression', () => {
  const styles = `<w:style w:type="table" w:styleId="Grid"><w:name w:val="Grid"/><w:tblPr><w:tblBorders>
      <w:top w:val="single" w:sz="8" w:color="FF0000"/><w:left w:val="single" w:sz="8" w:color="FF0000"/><w:bottom w:val="single" w:sz="8" w:color="FF0000"/>
      <w:right w:val="single" w:sz="8" w:color="FF0000"/><w:insideH w:val="single" w:sz="8" w:color="FF0000"/><w:insideV w:val="single" w:sz="8" w:color="FF0000"/>
    </w:tblBorders></w:tblPr></w:style>
    <w:style w:type="paragraph" w:styleId="Boxed"><w:name w:val="Boxed"/><w:pPr><w:pBdr><w:top w:val="single" w:sz="4" w:color="00FF00"/><w:bottom w:val="single" w:sz="4" w:color="00FF00"/></w:pBdr></w:pPr></w:style>`;
  const table = (tblPrExtra: string, row1: string, row2 = ''): string =>
    `<w:tbl><w:tblPr><w:tblStyle w:val="Grid"/>${tblPrExtra}</w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${row1}</w:tr>${row2 === '' ? '' : `<w:tr>${row2}</w:tr>`}</w:tbl>`;

  it('a tcBorders nil edge wins over the inherited table-style edge and is not a visible border', () => {
    const t = firstTable(parse({ body: table('', `${cell('a', '<w:tcBorders><w:top w:val="nil"/><w:right w:val="none"/></w:tcBorders>')}${cell('b')}`), styles }));
    const [a, b] = t.rows[0]?.cells ?? [];
    expect(a?.borders?.top).toMatchObject({ style: 'none', widthPt: 0 });
    expect(a?.borders?.top?.color).toBeUndefined();
    expect(a?.borders?.right?.style).toBe('none');
    // untouched edges keep the inherited style border
    expect(a?.borders?.left).toMatchObject({ style: 'single', color: '#ff0000' });
    expect(a?.borders?.bottom).toMatchObject({ style: 'single', color: '#ff0000' });
    // neighbouring cell keeps its own inherited top edge
    expect(b?.borders?.top).toMatchObject({ style: 'single', color: '#ff0000' });
  });

  it('a direct tblBorders insideH "nil" suppresses the interior style edge between rows', () => {
    const t = firstTable(parse({ body: table('<w:tblBorders><w:insideH w:val="nil"/></w:tblBorders>', cell('a') + cell('b'), cell('c') + cell('d')), styles }));
    expect(t.rows[0]?.cells[0]?.borders?.bottom?.style).toBe('none');
    expect(t.rows[1]?.cells[0]?.borders?.top?.style).toBe('none');
    expect(t.rows[0]?.cells[0]?.borders?.top).toMatchObject({ style: 'single', color: '#ff0000' });
  });

  it('a direct tblBorders outer "nil" suppresses that edge of the table', () => {
    const t = firstTable(parse({ body: table('<w:tblBorders><w:left w:val="nil"/></w:tblBorders>', cell('a') + cell('b')), styles }));
    expect(t.rows[0]?.cells[0]?.borders?.left?.style).toBe('none');
    expect(t.borders?.top).toMatchObject({ style: 'single' });
  });

  it('a paragraph pBdr nil edge cancels the inherited style border and is never emitted', () => {
    const [plain, suppressed, all] = paragraphs(
      parse({
        styles,
        body:
          para('plain', '<w:pStyle w:val="Boxed"/>') +
          para('suppressed', '<w:pStyle w:val="Boxed"/><w:pBdr><w:bottom w:val="nil"/></w:pBdr>') +
          para('all', '<w:pStyle w:val="Boxed"/><w:pBdr><w:top w:val="none"/><w:bottom w:val="nil"/></w:pBdr>'),
      }),
    );
    expect(plain?.style.borders).toMatchObject({ top: { style: 'single', color: '#00ff00' }, bottom: { style: 'single', color: '#00ff00' } });
    expect(suppressed?.style.borders?.top).toMatchObject({ style: 'single' });
    expect(suppressed?.style.borders?.bottom).toBeUndefined();
    expect(all?.style.borders).toBeUndefined();
  });
});

// ===========================================================================
// WAVE 14B §2.4: footnotePr / endnotePr, chicago, lowerGreek
// ===========================================================================

describe('Wave 14B: §17.18.59 chicago / lowerGreek number formats', () => {
  it('chicago cycles * † ‡ § then doubles, triples', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13].map((n) => formatNumber(n, 'chicago'))).toEqual([
      '*', '†', '‡', '§', '**', '††', '‡‡', '§§', '***', '§§§', '****',
    ]);
  });

  it('lowerGreek is α…ω (24 letters) and repeats past ω', () => {
    expect([1, 2, 3].map((n) => formatNumber(n, 'lowerGreek'))).toEqual(['α', 'β', 'γ']);
    expect(formatNumber(17, 'lowerGreek')).toBe('ρ');
    expect(formatNumber(18, 'lowerGreek')).toBe('σ');
    expect(formatNumber(24, 'lowerGreek')).toBe('ω');
    expect(formatNumber(25, 'lowerGreek')).toBe('αα');
    expect([...Array.from({ length: 24 }, (_, i) => formatNumber(i + 1, 'lowerGreek'))].join('')).toBe('αβγδεζηθικλμνξοπρστυφχψω');
  });

  it('is usable as a list level numFmt', () => {
    const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="lowerGreek"/><w:lvlText w:val="%1)"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
    const item = `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`;
    expect(paragraphs(parse({ body: item + item, numbering })).map((p) => p.list?.markerText)).toEqual(['α)', 'β)']);
  });
});

describe('Wave 14B: §17.11 w:footnotePr / w:endnotePr', () => {
  it('keeps decimal footnotes and lowerRoman endnotes by default', () => {
    const doc = parse({ body: refPara(fnRef(1), fnRef(2), enRef(1), enRef(2)), footnoteIds: [1, 2], endnoteIds: [1, 2] });
    expect(markers(doc, 'footnote')).toEqual(['1', '2']);
    expect(markers(doc, 'endnote')).toEqual(['i', 'ii']);
  });

  it('applies settings.xml numFmt: chicago footnotes and lowerGreek endnotes', () => {
    const doc = parse({
      body: refPara(fnRef(1), fnRef(2), fnRef(3), fnRef(4), fnRef(5), enRef(1), enRef(2), enRef(3)),
      footnoteIds: [1, 2, 3, 4, 5],
      endnoteIds: [1, 2, 3],
      settings: `<w:footnotePr><w:numFmt w:val="chicago"/></w:footnotePr><w:endnotePr><w:numFmt w:val="lowerGreek"/></w:endnotePr>`,
    });
    expect(markers(doc, 'footnote')).toEqual(['*', '†', '‡', '§', '**']);
    expect(markers(doc, 'endnote')).toEqual(['α', 'β', 'γ']);
    expect(computeDocumentIntegrity(doc).grade).toBe('verified');
  });

  it('applies numStart to both footnotes and endnotes', () => {
    const doc = parse({
      body: refPara(fnRef(1), fnRef(2), enRef(1), enRef(2)),
      footnoteIds: [1, 2],
      endnoteIds: [1, 2],
      settings: `<w:footnotePr><w:numStart w:val="5"/></w:footnotePr><w:endnotePr><w:numFmt w:val="decimal"/><w:numStart w:val="3"/></w:endnotePr>`,
    });
    expect(markers(doc, 'footnote')).toEqual(['5', '6']);
    expect(markers(doc, 'endnote')).toEqual(['3', '4']);
  });

  it('numRestart="eachSect" restarts the numbering at every section break', () => {
    const sectBreak = `<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr>${fnRef(2)}</w:p>`;
    const body = refPara(fnRef(1)) + sectBreak + refPara(fnRef(3), fnRef(4));
    const restart = parse({ body, footnoteIds: [1, 2, 3, 4], settings: `<w:footnotePr><w:numRestart w:val="eachSect"/></w:footnotePr>` });
    expect(restart.sections).toHaveLength(2);
    expect(markers(restart, 'footnote')).toEqual(['1', '2', '1', '2']);

    const continuous = parse({ body, footnoteIds: [1, 2, 3, 4], settings: `<w:footnotePr><w:numRestart w:val="continuous"/></w:footnotePr>` });
    expect(markers(continuous, 'footnote')).toEqual(['1', '2', '3', '4']);
  });

  it('eachSect combines with numStart', () => {
    const sectBreak = `<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr></w:p>`;
    const doc = parse({
      body: refPara(fnRef(1), fnRef(2)) + sectBreak + refPara(fnRef(3)),
      footnoteIds: [1, 2, 3],
      settings: `<w:footnotePr><w:numFmt w:val="lowerGreek"/><w:numStart w:val="2"/><w:numRestart w:val="eachSect"/></w:footnotePr>`,
    });
    expect(markers(doc, 'footnote')).toEqual(['β', 'γ', 'β']);
  });

  it('section-level w:sectPr/w:footnotePr overrides the settings.xml defaults for that section only', () => {
    const sectBreak = `<w:p><w:pPr><w:sectPr><w:footnotePr><w:numFmt w:val="chicago"/></w:footnotePr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr></w:p>`;
    const doc = parse({
      body: refPara(fnRef(1), fnRef(2)) + sectBreak + refPara(fnRef(3), fnRef(4)),
      sectPrInner: `<w:footnotePr><w:numFmt w:val="lowerGreek"/></w:footnotePr>`,
      footnoteIds: [1, 2, 3, 4],
      settings: `<w:footnotePr><w:numFmt w:val="decimal"/></w:footnotePr>`,
    });
    // Footnotes keep counting document-wide (continuous), but each section uses its own format.
    expect(markers(doc, 'footnote')).toEqual(['*', '†', 'γ', 'δ']);
  });

  it('section-level endnotePr applies to endnote references of that section', () => {
    const doc = parse({
      body: refPara(enRef(1)),
      sectPrInner: `<w:endnotePr><w:numFmt w:val="upperRoman"/><w:numStart w:val="4"/></w:endnotePr>`,
      endnoteIds: [1],
    });
    expect(markers(doc, 'endnote')).toEqual(['IV']);
  });
});

// ===========================================================================
// WAVE 14B §2.5: w:position, w:framePr dropCap, w:defaultTabStop
// ===========================================================================

describe('Wave 14B: §17.3.2.24 w:position baseline shift', () => {
  const run = (rPr: string, styles?: string, pPr = ''): TextRunNode =>
    textRuns(paragraphs(parse({ body: para('x', pPr, rPr), ...(styles !== undefined ? { styles } : {}) }))[0])[0] as TextRunNode;

  it('maps half-points to pt (raised and lowered)', () => {
    expect(run('<w:position w:val="6"/>').style.baselineShiftPt).toBe(3);
    expect(run('<w:position w:val="-4"/>').style.baselineShiftPt).toBe(-2);
  });

  it('omits zero or absent shifts', () => {
    expect(run('<w:position w:val="0"/>').style.baselineShiftPt).toBeUndefined();
    expect(run('<w:b/>').style.baselineShiftPt).toBeUndefined();
  });

  it('inherits from a paragraph style and is cancelled by a direct zero', () => {
    const styles = `<w:style w:type="paragraph" w:styleId="Raised"><w:name w:val="Raised"/><w:rPr><w:position w:val="10"/></w:rPr></w:style>`;
    expect(run('', styles, '<w:pStyle w:val="Raised"/>').style.baselineShiftPt).toBe(5);
    expect(run('<w:position w:val="0"/>', styles, '<w:pStyle w:val="Raised"/>').style.baselineShiftPt).toBeUndefined();
    expect(run('<w:position w:val="-2"/>', styles, '<w:pStyle w:val="Raised"/>').style.baselineShiftPt).toBe(-1);
  });

  it('does not coalesce adjacent runs whose shifts differ', () => {
    const body = `<w:p><w:r><w:rPr><w:position w:val="4"/></w:rPr><w:t>a</w:t></w:r><w:r><w:t>b</w:t></w:r><w:r><w:t>c</w:t></w:r></w:p>`;
    const runs = textRuns(paragraphs(parse({ body }))[0]);
    expect(runs.map((r) => [r.text, r.style.baselineShiftPt])).toEqual([
      ['a', 2],
      ['bc', undefined],
    ]);
  });
});

describe('Wave 14B: §17.3.1.11 w:framePr drop caps', () => {
  const lines = (framePr: string): number | undefined =>
    paragraphs(parse({ body: para('D', `<w:framePr ${framePr}/>`) }))[0]?.style.dropCapLines;

  it('reads @w:lines for drop and margin drop caps', () => {
    expect(lines('w:dropCap="drop" w:lines="2" w:wrap="around" w:vAnchor="text" w:hAnchor="text"')).toBe(2);
    expect(lines('w:dropCap="margin" w:lines="4"')).toBe(4);
  });

  it('defaults to 3 lines when @w:lines is absent or invalid', () => {
    expect(lines('w:dropCap="drop"')).toBe(3);
    expect(lines('w:dropCap="drop" w:lines="0"')).toBe(3);
  });

  it('ignores dropCap="none" and frames that are not drop caps', () => {
    expect(lines('w:dropCap="none" w:lines="3"')).toBeUndefined();
    expect(lines('w:w="2000" w:h="1000" w:hRule="exact"')).toBeUndefined();
  });

  it('inherits through the paragraph style chain', () => {
    const styles = `<w:style w:type="paragraph" w:styleId="DropCap"><w:name w:val="Drop Cap"/><w:pPr><w:framePr w:dropCap="drop" w:lines="3"/></w:pPr></w:style>`;
    expect(paragraphs(parse({ body: para('D', '<w:pStyle w:val="DropCap"/>'), styles }))[0]?.style.dropCapLines).toBe(3);
  });
});

describe('Wave 14B: §17.15.1.25 w:defaultTabStop', () => {
  it('reads settings.xml twips onto every section’s PageSetup.defaultTabStopPt', () => {
    const sectBreak = `<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr></w:p>`;
    const doc = parse({ body: para('a') + sectBreak + para('b'), settings: `<w:defaultTabStop w:val="720"/>` });
    expect(doc.sections).toHaveLength(2);
    expect(doc.sections.map((s) => s.pageSetup.defaultTabStopPt)).toEqual([36, 36]);
  });

  it('is absent without the setting, without settings.xml, or for non-positive values', () => {
    expect(parse({ body: para('a'), settings: `<w:zoom w:percent="100"/>` }).sections[0]?.pageSetup.defaultTabStopPt).toBeUndefined();
    expect(parse({ body: para('a') }).sections[0]?.pageSetup.defaultTabStopPt).toBeUndefined();
    expect(parse({ body: para('a'), settings: `<w:defaultTabStop w:val="0"/>` }).sections[0]?.pageSetup.defaultTabStopPt).toBeUndefined();
  });
});

// ===========================================================================
// WAVE 14B §2.6: Part 3 §10 mc:Ignorable
// ===========================================================================

describe('Wave 14B: Part 3 §10 mc:Ignorable', () => {
  const rootAttrs = `xmlns:foo="urn:example:foo" xmlns:w14x="urn:example:w14x" xmlns:bar="urn:example:bar" mc:Ignorable="foo w14x"`;

  it('collectIgnorableNamespaces resolves prefixes through xmlns declarations (and skips undeclared ones)', () => {
    const root = parseXml(
      `<w:document xmlns:w="${TRANSITIONAL.w}" xmlns:mc="${MC}" xmlns:foo="urn:example:foo" xmlns:w14="urn:w14" mc:Ignorable="w14  foo  ghost"/>`,
    );
    expect([...collectIgnorableNamespaces(root)].sort()).toEqual(['urn:example:foo', 'urn:w14']);
    expect(collectIgnorableNamespaces(parseXml(`<w:document xmlns:w="${TRANSITIONAL.w}"/>`)).size).toBe(0);
  });

  it('does not emit UNSUPPORTED_ELEMENT for block or inline elements in ignorable namespaces', () => {
    const body = `<foo:ext/><w:p><foo:inline/><w14x:thing/><w:r><w:t>Hello</w:t></w:r></w:p>`;
    const doc = parse({ body, rootAttrs });
    expect(paragraphs(doc)[0]?.children.map((n) => n.kind)).toEqual(['text']);
    expect(doc.diagnostics.filter((d) => d.code === 'UNSUPPORTED_ELEMENT')).toEqual([]);
  });

  it('still reports unknown elements from namespaces that are NOT ignorable', () => {
    const body = `<foo:ext/><bar:block/><w:p><bar:inline/><w:r><w:t>Hello</w:t></w:r></w:p>`;
    const doc = parse({ body, rootAttrs });
    const qnames = doc.diagnostics.filter((d) => d.code === 'UNSUPPORTED_ELEMENT').map((d) => d.qname);
    expect(qnames.sort()).toEqual(['bar:block', 'bar:inline']);
  });

  it('without mc:Ignorable every unknown extension element is reported', () => {
    const doc = parse({ body: `<foo:ext xmlns:foo="urn:example:foo"/><w:p><w:r><w:t>x</w:t></w:r></w:p>` });
    expect(doc.diagnostics.some((d) => d.code === 'UNSUPPORTED_ELEMENT' && d.qname === 'foo:ext')).toBe(true);
  });
});
