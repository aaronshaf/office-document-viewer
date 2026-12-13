import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  parseStyles,
  resolveRunStyle,
  type BlockNode,
  type FlowDocumentIR,
  type ImageNode,
  type InlineNode,
  type ParagraphBlock,
  type TableBlock,
} from '../../src/index.js';
import { collectTableChildren } from '../../src/formats/docx/table.js';
import { parseXml } from '../../src/xml/parser.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

interface Parts {
  readonly styles?: string;
  readonly numbering?: string;
  readonly image?: boolean;
}

function makeDocx(bodyInner: string, parts: Parts = {}): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <w:body>${bodyInner}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body>
</w:document>`;
  const overrides = [
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`,
    parts.styles ? `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` : '',
    parts.numbering ? `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>` : '',
  ].join('');
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>${overrides}</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">${parts.image ? `<Relationship Id="rId9" Type="${R}/image" Target="media/image1.png"/>` : ''}${
    parts.styles ? `<Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/>` : ''
  }${parts.numbering ? `<Relationship Id="rId3" Type="${R}/numbering" Target="numbering.xml"/>` : ''}</Relationships>`;
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(docRels),
    ...(parts.styles ? { 'word/styles.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="${W}">${parts.styles}</w:styles>`) } : {}),
    ...(parts.numbering ? { 'word/numbering.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:numbering xmlns:w="${W}">${parts.numbering}</w:numbering>`) } : {}),
    ...(parts.image ? { 'word/media/image1.png': PNG_1X1 } : {}),
  });
}

function flow(bytes: Uint8Array): FlowDocumentIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error('expected flow document');
  return doc;
}

function blocksOf(doc: FlowDocumentIR): BlockNode[] {
  return doc.sections.flatMap((s) => [...s.blocks]);
}

function firstTable(doc: FlowDocumentIR): TableBlock {
  const t = blocksOf(doc).find((b): b is TableBlock => b.kind === 'table');
  if (!t) throw new Error('no table');
  return t;
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return blocksOf(doc).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
}

const cell = (text: string, tcPr = ''): string => `<w:tc><w:tcPr>${tcPr}</w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
const textOfCell = (c: TableBlock['rows'][number]['cells'][number]): string =>
  c.blocks.flatMap((b) => (b.kind === 'paragraph' ? b.children : [])).map((n) => (n.kind === 'text' ? n.text : '')).join('');

describe('w:sdt (and friends) wrapping table rows and cells', () => {
  it('unwraps rows and cells inside sdt/sdtContent, including nested sdt, w:ins and customXml', () => {
    const body = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
      <w:tr>${cell('r1c1')}${cell('r1c2')}</w:tr>
      <w:sdt><w:sdtPr/><w:sdtContent>
        <w:tr>
          <w:sdt><w:sdtContent>${cell('r2c1')}</w:sdtContent></w:sdt>
          <w:sdt><w:sdtContent><w:sdt><w:sdtContent>${cell('r2c2')}</w:sdtContent></w:sdt></w:sdtContent></w:sdt>
        </w:tr>
        <w:sdt><w:sdtContent><w:tr><w:customXml w:element="x">${cell('r3c1')}</w:customXml><w:ins w:id="1" w:author="a">${cell('r3c2')}</w:ins></w:tr></w:sdtContent></w:sdt>
      </w:sdtContent></w:sdt>
    </w:tbl>`;
    const table = firstTable(flow(makeDocx(body)));
    expect(table.rows).toHaveLength(3);
    expect(table.rows.map((r) => r.cells.map(textOfCell))).toEqual([
      ['r1c1', 'r1c2'],
      ['r2c1', 'r2c2'],
      ['r3c1', 'r3c2'],
    ]);
  });

  it('collectTableChildren picks the mc:AlternateContent branch and ignores non-matching siblings', () => {
    const mc = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
    const tbl = parseXml(
      `<w:tbl xmlns:w="${W}" xmlns:mc="${mc}"><w:tblPr/><mc:AlternateContent><mc:Choice Requires="w14"><w:tr><w:tc/></w:tr></mc:Choice><mc:Fallback><w:tr><w:tc/><w:tc/></w:tr></mc:Fallback></mc:AlternateContent><w:tr><w:tc/></w:tr></w:tbl>`,
      'test.xml',
    );
    const rows = collectTableChildren(tbl, 'tr');
    expect(rows).toHaveLength(2);
    expect(collectTableChildren(rows[0] as (typeof rows)[number], 'tc').length).toBeGreaterThanOrEqual(1);
    expect(collectTableChildren(tbl, 'tc')).toHaveLength(0);
  });
});

describe('table cell spacing and diagonal borders', () => {
  it('reads w:tblCellSpacing (dxa) as cellSpacingPt and ignores non-dxa / zero', () => {
    const tbl = (spacing: string): string =>
      `<w:tbl><w:tblPr>${spacing}</w:tblPr><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr>${cell('x')}</w:tr></w:tbl>`;
    expect(firstTable(flow(makeDocx(tbl('<w:tblCellSpacing w:w="40" w:type="dxa"/>')))).cellSpacingPt).toBe(2);
    expect(firstTable(flow(makeDocx(tbl('<w:tblCellSpacing w:w="0" w:type="dxa"/>')))).cellSpacingPt).toBeUndefined();
    expect(firstTable(flow(makeDocx(tbl('<w:tblCellSpacing w:w="40" w:type="pct"/>')))).cellSpacingPt).toBeUndefined();
    expect(firstTable(flow(makeDocx(tbl('')))).cellSpacingPt).toBeUndefined();
  });

  it('maps w:tl2br / w:tr2bl to diagonalDown / diagonalUp (and drops "nil" edges)', () => {
    const body = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid><w:tr>
      ${cell('a', '<w:tcBorders><w:tl2br w:val="single" w:sz="8" w:color="FF0000"/><w:tr2bl w:val="dashed" w:sz="4" w:color="0000FF"/></w:tcBorders>')}
      ${cell('b', '<w:tcBorders><w:tl2br w:val="nil"/></w:tcBorders>')}
    </w:tr></w:tbl>`;
    const [a, b] = firstTable(flow(makeDocx(body))).rows[0]!.cells;
    expect(a?.diagonalDown).toMatchObject({ style: 'single', widthPt: 1, color: '#ff0000' });
    expect(a?.diagonalUp).toMatchObject({ style: 'dashed', widthPt: 0.5, color: '#0000ff' });
    expect(b?.diagonalDown).toBeUndefined();
    expect(b?.diagonalUp).toBeUndefined();
  });
});

describe('w:ptab positional tabs', () => {
  const tabs = (xml: string): InlineNode[] => {
    const p = paragraphs(flow(makeDocx(`<w:p>${xml}</w:p>`)))[0] as ParagraphBlock;
    return p.children.filter((n) => n.kind === 'tab');
  };

  it('carries alignment and leader', () => {
    expect(tabs('<w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="dot"/></w:r>')).toEqual([
      { kind: 'tab', alignment: 'right', leader: 'dot' },
    ]);
  });

  it('maps middleDot→dot, heavy→underscore, and ignores unknown values', () => {
    expect(tabs('<w:r><w:ptab w:alignment="center" w:leader="middleDot"/><w:ptab w:alignment="left" w:leader="heavy"/><w:ptab w:alignment="bogus" w:leader="hyphen"/><w:ptab w:leader="none"/></w:r>')).toEqual([
      { kind: 'tab', alignment: 'center', leader: 'dot' },
      { kind: 'tab', alignment: 'left', leader: 'underscore' },
      { kind: 'tab', leader: 'hyphen' },
      { kind: 'tab', leader: 'none' },
    ]);
  });

  it('leaves a plain w:tab untouched', () => {
    expect(tabs('<w:r><w:tab/></w:r>')).toEqual([{ kind: 'tab' }]);
  });
});

describe('a:xfrm image flips', () => {
  const picture = (xfrmAttrs: string): string => `<w:p><w:r><w:drawing>
    <wp:inline xmlns:wp="${WP}"><wp:extent cx="1270000" cy="635000"/><wp:docPr id="1" name="P" descr="alt"/>
      <a:graphic xmlns:a="${A}"><a:graphicData uri="${PIC}"><pic:pic xmlns:pic="${PIC}">
        <pic:nvPicPr><pic:cNvPr id="0" name="p.png"/><pic:cNvPicPr/></pic:nvPicPr>
        <pic:blipFill><a:blip r:embed="rId9"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
        <pic:spPr><a:xfrm ${xfrmAttrs}><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm></pic:spPr>
      </pic:pic></a:graphicData></a:graphic>
    </wp:inline></w:drawing></w:r></w:p>`;
  const imageOf = (xfrmAttrs: string): ImageNode => {
    const p = paragraphs(flow(makeDocx(picture(xfrmAttrs), { image: true })))[0] as ParagraphBlock;
    return p.children.find((n): n is ImageNode => n.kind === 'image') as ImageNode;
  };

  it('sets flipH and flipV for "1" and "true"', () => {
    expect(imageOf('flipH="1" flipV="1"')).toMatchObject({ flipH: true, flipV: true });
    expect(imageOf('flipH="true"')).toMatchObject({ flipH: true });
    expect(imageOf('flipH="true"').flipV).toBeUndefined();
  });

  it('omits the flags when absent or false', () => {
    const img = imageOf('flipH="0" flipV="false"');
    expect(img.flipH).toBeUndefined();
    expect(img.flipV).toBeUndefined();
    expect(imageOf('').flipH).toBeUndefined();
  });
});

describe('list marker styling and start value', () => {
  const numbering = `
    <w:abstractNum w:abstractNumId="0">
      <w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/>
        <w:rPr><w:b/><w:color w:val="C00000"/></w:rPr></w:lvl>
      <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="&#xF0B7;"/></w:lvl>
    </w:abstractNum>
    <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
  const item = (ilvl: number): string => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`;

  it('carries the level rPr as markerStyle and the counter as start', () => {
    const doc = flow(makeDocx(item(0) + item(0) + item(1), { numbering }));
    const [first, second, bullet] = paragraphs(doc).map((p) => p.list);
    expect(first).toMatchObject({ ordered: true, markerText: '3.', start: 3, markerStyle: { bold: true, color: '#c00000' } });
    expect(second).toMatchObject({ markerText: '4.', start: 4 });
    expect(bullet?.ordered).toBe(false);
    expect(bullet?.start).toBeUndefined();
    expect(bullet?.markerStyle).toBeUndefined();
  });
});

describe('w:link paired styles', () => {
  const styles = `
    <w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:link w:val="QuoteChar"/></w:style>
    <w:style w:type="character" w:styleId="QuoteChar"><w:name w:val="Quote Char"/><w:link w:val="Quote"/><w:rPr><w:i/><w:color w:val="336699"/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="Own"><w:name w:val="Own"/><w:link w:val="OwnChar"/><w:rPr><w:color w:val="112233"/></w:rPr></w:style>
    <w:style w:type="character" w:styleId="OwnChar"><w:name w:val="Own Char"/><w:link w:val="Own"/><w:rPr><w:b/><w:color w:val="ABCDEF"/></w:rPr></w:style>`;

  it('parses w:link on StyleDef', () => {
    const sheet = parseStyles(`<w:styles xmlns:w="${W}">${styles}</w:styles>`, undefined);
    expect(sheet.styles.get('Quote')?.link).toBe('QuoteChar');
    expect(sheet.styles.get('QuoteChar')?.link).toBe('Quote');
  });

  it('a paragraph style with no run formatting of its own inherits the linked character style', () => {
    const sheet = parseStyles(`<w:styles xmlns:w="${W}">${styles}</w:styles>`, undefined);
    const r = resolveRunStyle(sheet, { paragraphStyleId: 'Quote' });
    expect(r.style).toMatchObject({ italic: true, color: '#336699' });
  });

  it("the style's own properties win over its link; the link only fills gaps", () => {
    const sheet = parseStyles(`<w:styles xmlns:w="${W}">${styles}</w:styles>`, undefined);
    const r = resolveRunStyle(sheet, { paragraphStyleId: 'Own' });
    expect(r.style.color).toBe('#112233');
    expect(r.style.bold).toBe(true);
  });

  it('an rStyle that names a paragraph style resolves through its linked character style', () => {
    const doc = flow(makeDocx(`<w:p><w:r><w:rPr><w:rStyle w:val="Quote"/></w:rPr><w:t>q</w:t></w:r></w:p>`, { styles }));
    const run = paragraphs(doc)[0]?.children.find((n) => n.kind === 'text');
    expect(run).toMatchObject({ kind: 'text', style: { italic: true, color: '#336699' } });
  });

  it('tolerates a dangling or self-referential link', () => {
    const sheet = parseStyles(
      `<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="A"><w:link w:val="Missing"/><w:rPr><w:b/></w:rPr></w:style><w:style w:type="character" w:styleId="B"><w:link w:val="B"/><w:rPr><w:i/></w:rPr></w:style></w:styles>`,
      undefined,
    );
    expect(resolveRunStyle(sheet, { paragraphStyleId: 'A' }).style.bold).toBe(true);
    expect(resolveRunStyle(sheet, { characterStyleId: 'B' }).style.italic).toBe(true);
  });
});
