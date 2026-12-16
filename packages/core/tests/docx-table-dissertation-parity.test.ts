import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, type FlowDocumentIR, type TableBlock } from '../src/index.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

function makeDocx(pkg: { body: string; styles?: string }): FlowDocumentIR {
  const overrides = [
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
  ];
  const rels: string[] = [];
  const parts: Record<string, Uint8Array> = {};
  if (pkg.styles !== undefined) {
    overrides.push(
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    );
    rels.push(`<Relationship Id="rId1" Type="${R}/styles" Target="styles.xml"/>`);
    parts['word/styles.xml'] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${W}">${pkg.styles}</w:styles>`,
    );
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${pkg.body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1418" w:right="1418" w:bottom="1418" w:left="1418"/></w:sectPr></w:body></w:document>`;
  const bytes = zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`,
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}">${rels.join('')}</Relationships>`,
    ),
    ...parts,
  });
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error('expected flow');
  return doc;
}

function firstTable(doc: FlowDocumentIR): TableBlock {
  const table = doc.sections[0]?.blocks.find((b): b is TableBlock => b.kind === 'table');
  if (table === undefined) throw new Error('no table');
  return table;
}

const cell = (text: string, tcPr = ''): string =>
  `<w:tc><w:tcPr>${tcPr}</w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;

describe('DOCX dissertation table parity (ECMA-376 §17.4 / §17.7)', () => {
  it('keeps an absolute w:tblW that overflows the text column together with tblGrid (§17.4.63 / §17.4.57)', () => {
    // zenodo-21299013: contentWidth 453.5pt, tblW 9493 twips = 474.65pt, grid 846+8647.
    const doc = makeDocx({
      body: `<w:tbl>
        <w:tblPr>
          <w:tblW w:w="9493" w:type="dxa"/>
          <w:tblLayout w:type="fixed"/>
          <w:tblCellMar><w:left w:w="70" w:type="dxa"/><w:right w:w="70" w:type="dxa"/></w:tblCellMar>
        </w:tblPr>
        <w:tblGrid><w:gridCol w:w="846"/><w:gridCol w:w="8647"/></w:tblGrid>
        <w:tr>${cell('S 0.0', '<w:tcW w:w="846" w:type="dxa"/>')}${cell('AUGU', '<w:tcW w:w="8647" w:type="dxa"/>')}</w:tr>
      </w:tbl>`,
    });
    const table = firstTable(doc);
    expect(table.widthPt).toBeCloseTo(474.65, 5);
    expect(table.widthPct).toBeUndefined();
    expect(table.layout).toBe('fixed');
    expect(table.columnWidthsPt).toEqual([42.3, 432.35]);
    expect(table.rows[0]?.cells[0]?.paddingPt).toMatchObject({ left: 3.5, right: 3.5 });
    expect(table.rows[0]?.cells[0]?.widthPt).toBeCloseTo(42.3, 5);
    expect(table.rows[0]?.cells[1]?.widthPt).toBeCloseTo(432.35, 5);
  });

  it('parses a signed negative w:tblInd hanging into the left margin (§17.4.51)', () => {
    const doc = makeDocx({
      body: `<w:tbl>
        <w:tblPr><w:tblW w:w="5000" w:type="dxa"/><w:tblInd w:w="-420" w:type="dxa"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="5000"/></w:tblGrid>
        <w:tr>${cell('hang')}</w:tr>
      </w:tbl>`,
    });
    expect(firstTable(doc).indentPt).toBe(-21);
  });

  it('lets a direct w:tblInd of 0 cancel an inherited table-style indent (§17.4.51 / §17.7.6)', () => {
    const doc = makeDocx({
      styles: `<w:style w:type="table" w:styleId="Indented">
        <w:name w:val="Indented"/>
        <w:tblPr><w:tblInd w:w="720" w:type="dxa"/></w:tblPr>
      </w:style>`,
      body: `<w:tbl>
        <w:tblPr><w:tblStyle w:val="Indented"/><w:tblInd w:w="0" w:type="dxa"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid>
        <w:tr>${cell('zero')}</w:tr>
      </w:tbl>`,
    });
    expect(firstTable(doc).indentPt).toBeUndefined();
  });

  it('inherits tblPr indent, alignment, and width from the table style when omitted on the table (§17.7.6)', () => {
    const doc = makeDocx({
      styles: `<w:style w:type="table" w:styleId="Wide">
        <w:name w:val="Wide"/>
        <w:tblPr>
          <w:tblW w:w="4000" w:type="dxa"/>
          <w:jc w:val="center"/>
          <w:tblInd w:w="-240" w:type="dxa"/>
          <w:tblCellSpacing w:w="40" w:type="dxa"/>
        </w:tblPr>
      </w:style>`,
      body: `<w:tbl>
        <w:tblPr><w:tblStyle w:val="Wide"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
        <w:tr>${cell('a')}${cell('b')}</w:tr>
      </w:tbl>`,
    });
    const table = firstTable(doc);
    expect(table.widthPt).toBe(200);
    expect(table.alignment).toBe('center');
    expect(table.indentPt).toBe(-12);
    expect(table.cellSpacingPt).toBe(2);
  });

  it('does not inherit a style width when the table writes w:tblW type=auto (§17.4.63)', () => {
    const doc = makeDocx({
      styles: `<w:style w:type="table" w:styleId="Wide">
        <w:name w:val="Wide"/>
        <w:tblPr><w:tblW w:w="8000" w:type="dxa"/></w:tblPr>
      </w:style>`,
      body: `<w:tbl>
        <w:tblPr><w:tblStyle w:val="Wide"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="442"/><w:gridCol w:w="1063"/><w:gridCol w:w="803"/></w:tblGrid>
        <w:tr>${cell('Y')}${cell('Time')}${cell('Group')}</w:tr>
      </w:tbl>`,
    });
    const table = firstTable(doc);
    expect(table.widthPt).toBeUndefined();
    expect(table.widthPct).toBeUndefined();
    expect(table.columnWidthsPt.map((w) => Math.round(w * 100) / 100)).toEqual([22.1, 53.15, 40.15]);
  });

  it('applies style-level w:tcPr shading and borders as the whole-table cell default (§17.7.6)', () => {
    const doc = makeDocx({
      styles: `<w:style w:type="table" w:styleId="Shaded">
        <w:name w:val="Shaded"/>
        <w:tblPr><w:tblBorders><w:insideH w:val="single" w:sz="4" w:color="000000"/></w:tblBorders></w:tblPr>
        <w:tcPr>
          <w:tcBorders><w:top w:val="single" w:sz="8" w:color="FF0000"/></w:tcBorders>
          <w:shd w:val="clear" w:fill="CCCCCC"/>
          <w:tcMar><w:left w:w="80" w:type="dxa"/></w:tcMar>
        </w:tcPr>
      </w:style>`,
      body: `<w:tbl>
        <w:tblPr><w:tblStyle w:val="Shaded"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid>
        <w:tr>${cell('fill')}</w:tr>
      </w:tbl>`,
    });
    const c = firstTable(doc).rows[0]?.cells[0];
    expect(c?.backgroundColor).toMatch(/cccccc/i);
    expect(c?.borders?.top?.color?.toLowerCase()).toContain('ff0000');
    expect(c?.paddingPt?.left).toBe(4);
  });

  it('applies the default table style cell margins when w:tblStyle is omitted (§17.7.4 / §17.4.29)', () => {
    const doc = makeDocx({
      styles: `<w:style w:type="table" w:default="1" w:styleId="NormaleTabelle">
        <w:name w:val="Normal Table"/>
        <w:tblPr>
          <w:tblInd w:w="0" w:type="dxa"/>
          <w:tblCellMar>
            <w:top w:w="0" w:type="dxa"/>
            <w:left w:w="200" w:type="dxa"/>
            <w:bottom w:w="40" w:type="dxa"/>
            <w:right w:w="200" w:type="dxa"/>
          </w:tblCellMar>
        </w:tblPr>
      </w:style>`,
      body: `<w:tbl>
        <w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid>
        <w:tr>${cell('plain')}</w:tr>
      </w:tbl>`,
    });
    expect(firstTable(doc).rows[0]?.cells[0]?.paddingPt).toMatchObject({ top: 0, left: 10, bottom: 2, right: 10 });
  });

  it('keeps w:gridAfter as a trailing spacer so auto 13-col grids stay aligned (§17.4.14)', () => {
    // zenodo-17538602: 12 data cells + gridAfter=1 on a 13-column tblGrid.
    const doc = makeDocx({
      body: `<w:tbl>
        <w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblCellMar><w:top w:w="15" w:type="dxa"/></w:tblCellMar></w:tblPr>
        <w:tblGrid>${[442, 1063, 803, 2028, 278, 566, 527, 527, 527, 809, 809, 752, 219].map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>
        <w:tr>
          <w:trPr><w:gridAfter w:val="1"/><w:trHeight w:val="300"/></w:trPr>
          ${cell('Year')}${cell('Time')}${cell('Group')}${cell('Treatment')}${cell('n')}${cell('Median')}${cell('Q1')}${cell('Q3')}${cell('IQR')}${cell('Rank')}${cell('H')}${cell('P')}
        </w:tr>
      </w:tbl>`,
    });
    const table = firstTable(doc);
    expect(table.columnWidthsPt).toHaveLength(13);
    expect(table.rows[0]?.cells).toHaveLength(13);
    expect(table.rows[0]?.cells[12]?.blocks).toEqual([]);
    expect(table.rows[0]?.cells[12]?.widthPt).toBeCloseTo(10.95, 5);
    expect(table.rows[0]?.heightPt).toBe(15);
    expect(table.rows[0]?.cells[0]?.paddingPt?.top).toBe(0.75);
  });

  it('ignores w:tcMar / w:tblCellMar ST_TblWidth pct and auto (§17.4.9 / §17.18.90)', () => {
    const doc = makeDocx({
      body: `<w:tbl>
        <w:tblPr>
          <w:tblCellMar>
            <w:left w:w="108" w:type="dxa"/>
            <w:right w:w="5000" w:type="pct"/>
            <w:top w:w="0" w:type="auto"/>
          </w:tblCellMar>
        </w:tblPr>
        <w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid>
        <w:tr>${cell('m', '<w:tcMar><w:left w:w="80" w:type="dxa"/><w:bottom w:w="100" w:type="auto"/></w:tcMar>')}</w:tr>
      </w:tbl>`,
    });
    const pad = firstTable(doc).rows[0]?.cells[0]?.paddingPt;
    expect(pad?.left).toBe(4);
    expect(pad?.right).toBe(5.4);
    expect(pad?.top).toBe(0);
    expect(pad?.bottom).toBe(0);
  });
});
