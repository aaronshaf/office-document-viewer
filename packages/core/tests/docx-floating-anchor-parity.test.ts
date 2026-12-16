import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, type FlowDocumentIR, type ImageNode, type ParagraphBlock } from '../src/index.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const WPG = 'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeDocx(body: string): FlowDocumentIR {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}" xmlns:wpg="${WPG}">
<w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;
  return parseDocument(
    zipSync({
      '[Content_Types].xml': strToU8(
        `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
      ),
      '_rels/.rels': strToU8(
        `<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
      ),
      'word/document.xml': strToU8(documentXml),
      'word/_rels/document.xml.rels': strToU8(
        `<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId5" Type="${R}/image" Target="media/pic.png"/></Relationships>`,
      ),
      'word/media/pic.png': PNG_1X1,
    }),
  ) as FlowDocumentIR;
}

function pictureXml(): string {
  return `<wp:extent cx="1270000" cy="635000"/><wp:docPr id="1" name="Pic" descr="fig"/><a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic>`;
}

function anchored(inner: string, attrs = 'behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1" simplePos="0" relativeHeight="1"'): string {
  return `<w:p><w:r><w:drawing><wp:anchor ${attrs}><wp:simplePos x="0" y="0"/>${inner}${pictureXml()}</wp:anchor></w:drawing></w:r></w:p>`;
}

function firstImage(doc: FlowDocumentIR): ImageNode {
  const walkBlocks = (blocks: FlowDocumentIR['sections'][number]['blocks'] | undefined): ImageNode | undefined => {
    for (const b of blocks ?? []) {
      if (b.kind === 'paragraph') {
        const img = b.children.find((n): n is ImageNode => n.kind === 'image');
        if (img !== undefined) return img;
      } else if (b.kind === 'table') {
        for (const row of b.rows) for (const cell of row.cells) {
          const found = walkBlocks(cell.blocks);
          if (found !== undefined) return found;
        }
      }
    }
    return undefined;
  };
  const img = walkBlocks(doc.sections[0]?.blocks);
  if (img === undefined) throw new Error('no image');
  return img;
}

const floatingInlined = (doc: FlowDocumentIR): boolean =>
  doc.diagnostics.some((d) => d.code === 'FLOATING_IMAGE_INLINED' && d.severity === 'info');

describe('wp:anchor ECMA-376 §20.4.2.3 floating picture parity', () => {
  it('wrapNone + page/margin offsets become ImageNode.anchor and are not reported as inlined', () => {
    const doc = makeDocx(
      anchored(
        `<wp:positionH relativeFrom="page"><wp:posOffset>254000</wp:posOffset></wp:positionH><wp:positionV relativeFrom="margin"><wp:posOffset>127000</wp:posOffset></wp:positionV><wp:wrapNone/>`,
        'behindDoc="1" distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251658240"',
      ),
    );
    const img = firstImage(doc);
    expect(img.widthPt).toBe(0);
    expect(img.heightPt).toBe(0);
    expect(img.layout).toMatchObject({ wrap: 'none', behindText: true });
    expect(img.anchor).toMatchObject({
      widthPt: 100,
      heightPt: 50,
      horizontal: { relativeFrom: 'page', offsetPt: 20 },
      vertical: { relativeFrom: 'margin', offsetPt: 10 },
      behindText: true,
    });
    expect(floatingInlined(doc)).toBe(false);
  });

  it('maps relativeFrom=column to the margin box so wrapNone overlays with page-vertical offsets stay out of flow', () => {
    // zenodo-14265682: wrapNone picture, behindDoc=1, positionH column + positionV page.
    const doc = makeDocx(
      anchored(
        `<wp:positionH relativeFrom="column"><wp:posOffset>193040</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>4349115</wp:posOffset></wp:positionV><wp:wrapNone/>`,
        'behindDoc="1" distL="114300" distR="114300" simplePos="0" relativeHeight="251668992"',
      ),
    );
    const img = firstImage(doc);
    expect(img.anchor?.behindText).toBe(true);
    expect(img.anchor?.horizontal).toMatchObject({ relativeFrom: 'margin' });
    expect(img.anchor?.horizontal.offsetPt).toBeCloseTo(193040 / 12700, 5);
    expect(img.anchor?.vertical).toMatchObject({ relativeFrom: 'page' });
    expect(img.anchor?.vertical.offsetPt).toBeCloseTo(4349115 / 12700, 5);
    expect(img.layout).toMatchObject({ wrap: 'none', behindText: true });
    expect(floatingInlined(doc)).toBe(false);
  });

  it('simplePos="1" places a wrapNone picture on the page box', () => {
    const doc = makeDocx(
      `<w:p><w:r><w:drawing><wp:anchor behindDoc="0" simplePos="1" relativeHeight="1"><wp:simplePos x="127000" y="254000"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:wrapNone/>${pictureXml()}</wp:anchor></w:drawing></w:r></w:p>`,
    );
    expect(firstImage(doc).anchor).toMatchObject({
      horizontal: { relativeFrom: 'page', offsetPt: 10 },
      vertical: { relativeFrom: 'page', offsetPt: 20 },
      behindText: false,
    });
    expect(floatingInlined(doc)).toBe(false);
  });

  it('wrapNone + behindDoc with paragraph-relative V records wrap:none without ImageNode.anchor', () => {
    const doc = makeDocx(
      anchored(
        `<wp:positionH relativeFrom="column"><wp:posOffset>1546860</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>316230</wp:posOffset></wp:positionV><wp:wrapNone/>`,
        'behindDoc="1" distL="114300" distR="114300" simplePos="0" relativeHeight="1"',
      ),
    );
    const img = firstImage(doc);
    expect(img.anchor).toBeUndefined();
    expect(img.widthPt).toBe(100);
    expect(img.layout).toEqual({ wrap: 'none', behindText: true });
    expect(floatingInlined(doc)).toBe(false);
  });

  it('wrapNone offset-only in front of text still has no layout (inline fallback) and reports FLOATING_IMAGE_INLINED', () => {
    const doc = makeDocx(
      anchored(
        `<wp:positionH relativeFrom="column"><wp:posOffset>100</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:wrapNone/>`,
      ),
    );
    expect(firstImage(doc).layout).toBeUndefined();
    expect(firstImage(doc).anchor).toBeUndefined();
    expect(floatingInlined(doc)).toBe(true);
  });

  it('wrapNone with a centered alignment stays a block-level top-and-bottom figure', () => {
    const doc = makeDocx(
      anchored(
        `<wp:positionH relativeFrom="column"><wp:align>center</wp:align></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:wrapNone/>`,
      ),
    );
    expect(firstImage(doc).layout).toEqual({ wrap: 'topAndBottom', align: 'center' });
    expect(firstImage(doc).anchor).toBeUndefined();
  });

  it('wrapSquare + near-zero column posOffset is a left float with wrapDistance from distL/distR', () => {
    // zenodo-7715087: wrapSquare, posOffset=1 EMU from column, distL=distR=114300.
    const doc = makeDocx(
      anchored(
        `<wp:positionH relativeFrom="column"><wp:posOffset>1</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>111760</wp:posOffset></wp:positionV><wp:wrapSquare wrapText="bothSides" distT="0" distB="0" distL="114300" distR="114300"/>`,
        'behindDoc="0" distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251658240"',
      ),
    );
    const img = firstImage(doc);
    expect(img.layout).toMatchObject({ wrap: 'square', align: 'left', wrapDistancePt: 9, offsetYPt: 8.8 });
    expect(img.anchor).toBeUndefined();
    expect(floatingInlined(doc)).toBe(false);
  });

  it('wrapSquare posOffset between left/right thresholds keeps the offset as offsetXPt', () => {
    const doc = makeDocx(
      anchored(
        `<wp:positionH relativeFrom="column"><wp:posOffset>1905000</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:wrapSquare wrapText="bothSides"/>`,
      ),
    );
    const layout = firstImage(doc).layout as { wrap: string; align?: string; offsetXPt?: number };
    expect(layout.wrap).toBe('square');
    expect(layout.align).toBeUndefined();
    expect(layout.offsetXPt).toBe(150);
    expect(floatingInlined(doc)).toBe(false);
  });

  it('wrapTopAndBottom with a column posOffset is a block figure without inferred align', () => {
    const doc = makeDocx(
      anchored(
        `<wp:positionH relativeFrom="column"><wp:posOffset>-365125</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>189865</wp:posOffset></wp:positionV><wp:wrapTopAndBottom/>`,
        'behindDoc="0" distL="114300" distR="114300" simplePos="0" relativeHeight="1"',
      ),
    );
    expect(firstImage(doc).layout).toEqual({ wrap: 'topAndBottom' });
    expect(floatingInlined(doc)).toBe(false);
  });

  it('wrapTight without alignment or a polygon is still reported as inlined', () => {
    const doc = makeDocx(anchored('<wp:wrapTight wrapText="bothSides"/>'));
    expect(firstImage(doc).layout).toEqual({ wrap: 'tight' });
    expect(floatingInlined(doc)).toBe(true);
  });

  it('wrapThrough maps to tight wrapping with a wrapPolygon', () => {
    const doc = makeDocx(
      anchored(
        `<wp:positionH relativeFrom="column"><wp:align>left</wp:align></wp:positionH><wp:wrapThrough wrapText="bothSides"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/><wp:lineTo x="21600" y="0"/><wp:lineTo x="21600" y="21600"/></wp:wrapPolygon></wp:wrapThrough>`,
      ),
    );
    expect(firstImage(doc).layout).toMatchObject({ wrap: 'tight', align: 'left' });
    expect(firstImage(doc).layout?.wrapPolygon).toHaveLength(3);
    expect(floatingInlined(doc)).toBe(false);
  });

  it('wp:inline pictures never get layout, anchor, or FLOATING_IMAGE_INLINED', () => {
    const doc = makeDocx(`<w:p><w:r><w:drawing><wp:inline>${pictureXml()}</wp:inline></w:drawing></w:r></w:p>`);
    const img = firstImage(doc);
    expect(img.layout).toBeUndefined();
    expect(img.anchor).toBeUndefined();
    expect(floatingInlined(doc)).toBe(false);
  });

  it('copies wrapSquare layout onto pictures hoisted from a wpg:wgp inside wp:anchor', () => {
    const doc = makeDocx(
      `<w:p><w:r><w:drawing><wp:anchor behindDoc="0" simplePos="0" relativeHeight="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:align>right</wp:align></wp:positionH><wp:wrapSquare wrapText="bothSides"/><wp:extent cx="2000000" cy="1000000"/><wp:docPr id="1" name="Group"/><a:graphic><a:graphicData uri="${WPG}"><wpg:wgp><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2000000" cy="1000000"/><a:chOff x="0" y="0"/><a:chExt cx="2000000" cy="1000000"/></a:xfrm></wpg:grpSpPr><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm></pic:spPr></pic:pic></wpg:wgp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`,
    );
    const blocks = doc.sections[0]!.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph');
    const img = blocks.flatMap((b) => b.children).find((n): n is ImageNode => n.kind === 'image');
    expect(img?.layout).toEqual({ wrap: 'square', align: 'right' });
    expect(floatingInlined(doc)).toBe(false);
  });
});
