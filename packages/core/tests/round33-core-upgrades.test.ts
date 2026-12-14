import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { FlowDocumentIR, ImageNode } from '../src/index.js';
import { parseDocument } from '../src/index.js';
import { OdfStyleSheet } from '../src/formats/odf/styles.js';
import { parseXml } from '../src/xml/parser.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);

function makeDocx(body: string, sectPr = '<w:sectPr/>'): FlowDocumentIR {
  const bytes = zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId5" Type="${R}/image" Target="media/pic.png"/></Relationships>`),
    'word/media/pic.png': PNG,
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}"><w:body>${body}${sectPr}</w:body></w:document>`,
    ),
  });
  return parseDocument(bytes) as FlowDocumentIR;
}

function anchored(wrapXml: string, attrs = ''): string {
  return `<w:p><w:r><w:drawing><wp:anchor behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1" simplePos="0" relativeHeight="1"${attrs}><wp:simplePos x="0" y="0"/>${wrapXml}<wp:extent cx="1270000" cy="635000"/><wp:docPr id="1" name="Pic" descr="fig"/><a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`;
}

function firstImage(doc: FlowDocumentIR): ImageNode {
  for (const b of doc.sections[0]?.blocks ?? []) {
    if (b.kind !== 'paragraph') continue;
    const img = b.children.find((n): n is ImageNode => n.kind === 'image');
    if (img !== undefined) return img;
  }
  throw new Error('no image');
}

describe('round33: ODF numeric orphans/widows', () => {
  const NS =
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"';
  const sheet = new OdfStyleSheet();
  sheet.parseStyles(
    parseXml(
      `<office:document-styles ${NS}><office:styles>
        <style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:orphans="3" fo:widows="4"/></style:style>
        <style:style style:name="P0" style:family="paragraph"><style:paragraph-properties fo:orphans="0" fo:widows="0"/></style:style>
        <style:style style:name="PB" style:family="paragraph"><style:paragraph-properties fo:orphans="99" fo:widows="2"/></style:style>
      </office:styles></office:document-styles>`,
      'styles.xml',
    ),
    'styles',
  );

  it('populates numeric orphans/widows', () => {
    const p = sheet.resolve('paragraph', 'P1', 'content').para.pagination;
    expect(p.orphans).toBe(3);
    expect(p.widows).toBe(4);
    expect(p.widowControl).toBe(true);
  });

  it('does not set 0', () => {
    const p = sheet.resolve('paragraph', 'P0', 'content').para.pagination;
    expect(p.orphans).toBeUndefined();
    expect(p.widows).toBeUndefined();
    expect(p.widowControl).toBe(false);
  });

  it('clamps to 16', () => {
    const p = sheet.resolve('paragraph', 'PB', 'content').para.pagination;
    expect(p.orphans).toBe(16);
    expect(p.widows).toBe(2);
  });
});

describe('round33: DOCX wrap polygon / distance / cols', () => {
  it('wrapTight + wrapPolygon + distL normalizes polygon and distance', () => {
    const poly = `<wp:wrapTight wrapText="bothSides"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/><wp:lineTo x="21600" y="0"/><wp:lineTo x="10800" y="21600"/><wp:lineTo x="0" y="0"/></wp:wrapPolygon></wp:wrapTight>`;
    const layout = firstImage(makeDocx(anchored(poly, ' distL="114300" distR="0"'))).layout!;
    expect(layout.wrap).toBe('tight');
    expect(layout.wrapPolygon).toEqual([
      [0, 0],
      [1, 0],
      [0.5, 1],
      [0, 0],
    ]);
    expect(layout.wrapDistancePt).toBe(9);
  });

  it('clamps out-of-range polygon coordinates to [0,1]', () => {
    const poly = `<wp:wrapTight><wp:wrapPolygon><wp:start x="-5" y="0"/><wp:lineTo x="30000" y="0"/><wp:lineTo x="0" y="21600"/></wp:wrapPolygon></wp:wrapTight>`;
    const layout = firstImage(makeDocx(anchored(poly))).layout!;
    expect(layout.wrapPolygon).toEqual([
      [0, 0],
      [1, 0],
      [0, 1],
    ]);
  });

  it('wrapThrough parses cleanly', () => {
    const through = `<wp:wrapThrough wrapText="bothSides"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/><wp:lineTo x="21600" y="0"/><wp:lineTo x="21600" y="21600"/></wp:wrapPolygon></wp:wrapThrough>`;
    const doc = makeDocx(anchored(through));
    const layout = firstImage(doc).layout!;
    expect(['tight', 'through']).toContain(layout.wrap);
    expect(layout.wrapPolygon).toHaveLength(3);
    expect(doc.diagnostics.filter((d) => d.severity === 'warning' || d.severity === 'error')).toEqual([]);
  });

  it('behindDoc="1" is recorded as behindText', () => {
    const layout = firstImage(makeDocx(anchored('<wp:wrapSquare wrapText="bothSides"/>').replace('behindDoc="0"', 'behindDoc="1"'))).layout!;
    expect(layout.behindText).toBe(true);
  });

  it.each([
    ['60', 45],
    ['0', 1],
    ['3', 3],
  ])('w:cols w:num=%s → %i columns', (num, expected) => {
    const doc = makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', `<w:sectPr><w:cols w:num="${num}"/></w:sectPr>`);
    expect(doc.sections[0]!.pageSetup.columns).toBe(expected);
  });
});
