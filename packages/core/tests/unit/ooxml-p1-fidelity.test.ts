import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, type BlockNode, type FlowDocumentIR, type ImageNode, type InlineNode, type PresentationIR } from '../../src/index.js';
import { applyDrawingColorTransforms } from '../../src/formats/ooxml/theme.js';
import { parseXml } from '../../src/xml/parser.js';

const CORPUS_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus');

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

// ---------------------------------------------------------------------------
// DOCX helpers
// ---------------------------------------------------------------------------

function makeDocx(bodyInner: string, sectPrInner = '', withImage = false): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}">
  <w:body>
    ${bodyInner}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
      ${sectPrInner}
    </w:sectPr>
  </w:body>
</w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">${withImage ? `<Relationship Id="rId9" Type="${R}/image" Target="media/image1.png"/>` : ''}</Relationships>`;
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(docRels),
    ...(withImage ? { 'word/media/image1.png': PNG_1X1 } : {}),
  });
}

function flow(bytes: Uint8Array): FlowDocumentIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error('expected flow document');
  return doc;
}

function inlines(blocks: readonly BlockNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const b of blocks) {
    if (b.kind === 'paragraph') out.push(...b.children);
    else if (b.kind === 'table') for (const row of b.rows) for (const c of row.cells) out.push(...inlines(c.blocks));
  }
  return out;
}

function allImages(doc: FlowDocumentIR): ImageNode[] {
  return doc.sections.flatMap((s) => inlines(s.blocks)).filter((n): n is ImageNode => n.kind === 'image');
}

function textsOf(doc: FlowDocumentIR): string[] {
  return doc.sections.flatMap((s) => inlines(s.blocks)).flatMap((n) => (n.kind === 'text' ? [n.text] : []));
}

function pictureRun(srcRect: string): string {
  return `<w:p><w:r><w:drawing>
    <wp:inline xmlns:wp="${WP}" distT="0" distB="0" distL="0" distR="0">
      <wp:extent cx="1270000" cy="635000"/>
      <wp:docPr id="1" name="Picture 1" descr="cropped"/>
      <a:graphic xmlns:a="${A}">
        <a:graphicData uri="${PIC}">
          <pic:pic xmlns:pic="${PIC}">
            <pic:nvPicPr><pic:cNvPr id="0" name="p.png"/><pic:cNvPicPr/></pic:nvPicPr>
            <pic:blipFill><a:blip r:embed="rId9"/>${srcRect}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>
            <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm></pic:spPr>
          </pic:pic>
        </a:graphicData>
      </a:graphic>
    </wp:inline>
  </w:drawing></w:r></w:p>`;
}

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

describe('DOCX a:srcRect image cropping', () => {
  it('maps srcRect (1/1000 %) to ImageNode.crop percentages', () => {
    const doc = flow(makeDocx(pictureRun('<a:srcRect l="25000" t="10000" r="5000" b="50000"/>'), '', true));
    const img = allImages(doc)[0];
    expect(img?.crop).toEqual({ leftPct: 25, topPct: 10, rightPct: 5, bottomPct: 50 });
  });

  it('treats missing sides as 0 and clamps to 0..95', () => {
    const doc = flow(makeDocx(pictureRun('<a:srcRect l="99000" t="-5000"/>'), '', true));
    expect(allImages(doc)[0]?.crop).toEqual({ leftPct: 95, topPct: 0, rightPct: 0, bottomPct: 0 });
  });

  it('omits crop when srcRect is absent or empty', () => {
    expect(allImages(flow(makeDocx(pictureRun(''), '', true)))[0]?.crop).toBeUndefined();
    expect(allImages(flow(makeDocx(pictureRun('<a:srcRect/>'), '', true)))[0]?.crop).toBeUndefined();
  });

  it('parses test1.docx without crash and keeps any crop within bounds', () => {
    const path = resolve(CORPUS_DIR, 'test1.docx');
    if (!existsSync(path)) return;
    const doc = flow(new Uint8Array(readFileSync(path)));
    for (const img of allImages(doc)) {
      if (img.crop === undefined) continue;
      for (const v of Object.values(img.crop)) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(95);
      }
    }
  });
});

describe('DOCX w:sym symbol runs', () => {
  const sym = (font: string, ch: string): string => `<w:p><w:r><w:sym w:font="${font}" w:char="${ch}"/></w:r></w:p>`;

  it('decodes Symbol F0B7 to a bullet and F061 to alpha', () => {
    expect(textsOf(flow(makeDocx(sym('Symbol', 'F0B7'))))).toEqual(['•']);
    expect(textsOf(flow(makeDocx(sym('Symbol', 'F061'))))).toEqual(['α']);
  });

  it('decodes Wingdings F0FC to a check mark', () => {
    expect(textsOf(flow(makeDocx(sym('Wingdings', 'F0FC'))))).toEqual(['✓']);
  });

  it('falls back to the plain Unicode code point', () => {
    expect(textsOf(flow(makeDocx(sym('Arial', '00E9'))))).toEqual(['é']);
  });

  it('splices the symbol inline with surrounding text (same-style runs merge)', () => {
    const body = `<w:p><w:r><w:t>a</w:t><w:sym w:font="Symbol" w:char="F061"/><w:t>b</w:t></w:r></w:p>`;
    expect(textsOf(flow(makeDocx(body)))).toEqual(['aαb']);
  });
});

describe('DOCX columns and continuous sections', () => {
  it('parses column gap, rule and continuous section type', () => {
    const doc = flow(makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', '<w:type w:val="continuous"/><w:cols w:num="2" w:space="720" w:sep="1"/>'));
    const ps = doc.sections[0]?.pageSetup;
    expect(ps?.columns).toBe(2);
    expect(ps?.columnGapPt).toBe(36);
    expect(ps?.columnRule).toBe(true);
    expect(ps?.continuous).toBe(true);
  });

  it('leaves the new fields unset by default', () => {
    const doc = flow(makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', '<w:cols w:num="2" w:sep="0"/>'));
    const ps = doc.sections[0]?.pageSetup;
    expect(ps?.columnGapPt).toBeUndefined();
    expect(ps?.columnRule).toBeUndefined();
    expect(ps?.continuous).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// DrawingML color transforms
// ---------------------------------------------------------------------------

describe('applyDrawingColorTransforms', () => {
  const clr = (inner: string) => parseXml(`<a:srgbClr xmlns:a="${A}" val="4472C4">${inner}</a:srgbClr>`, 'c.xml');

  it('returns lowercase hex with no modifiers', () => {
    expect(applyDrawingColorTransforms('4472C4', clr(''))).toBe('#4472c4');
  });

  it('lumMod darkens and lumOff lightens', () => {
    expect(applyDrawingColorTransforms('FF0000', clr('<a:lumMod val="50000"/>'))).toBe('#800000');
    expect(applyDrawingColorTransforms('FF0000', clr('<a:lumMod val="50000"/><a:lumOff val="50000"/>'))).toBe('#ff8080');
    expect(applyDrawingColorTransforms('808080', clr('<a:lumMod val="75000"/>'))).not.toBe('#808080');
  });

  it('satMod scales saturation', () => {
    expect(applyDrawingColorTransforms('FF0000', clr('<a:satMod val="0"/>'))).toBe('#808080');
  });

  it('tint lightens and shade darkens', () => {
    const tinted = applyDrawingColorTransforms('FF0000', clr('<a:tint val="50000"/>'));
    const shaded = applyDrawingColorTransforms('FF0000', clr('<a:shade val="50000"/>'));
    expect(tinted).toBe('#ff8080');
    expect(shaded).toBe('#800000');
  });

  it('alpha < 100% yields rgba, 100% yields hex', () => {
    expect(applyDrawingColorTransforms('FF0000', clr('<a:alpha val="50000"/>'))).toBe('rgba(255, 0, 0, 0.5)');
    expect(applyDrawingColorTransforms('FF0000', clr('<a:alpha val="100000"/>'))).toBe('#ff0000');
  });
});

// ---------------------------------------------------------------------------
// PPTX
// ---------------------------------------------------------------------------

function makePptx(slideXml: string, withImage = false): Uint8Array {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`;
  const presentation = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`;
  const presRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`;
  const slideRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">${withImage ? `<Relationship Id="rId7" Type="${R}/image" Target="../media/image1.png"/>` : ''}</Relationships>`;
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'ppt/presentation.xml': strToU8(presentation),
    'ppt/_rels/presentation.xml.rels': strToU8(presRels),
    'ppt/slides/slide1.xml': strToU8(slideXml),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(slideRels),
    ...(withImage ? { 'ppt/media/image1.png': PNG_1X1 } : {}),
  });
}

function slideXml(bg: string, shapes: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:cSld>
    ${bg}
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      ${shapes}
    </p:spTree>
  </p:cSld>
</p:sld>`;
}

function pres(bytes: Uint8Array): PresentationIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'presentation') throw new Error('expected presentation');
  return doc;
}

const RECT = (id: number, spPrInner: string): string => `<p:sp>
  <p:nvSpPr><p:cNvPr id="${id}" name="S${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
  <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${spPrInner}</p:spPr>
</p:sp>`;

describe('PPTX gradients, backgrounds and lines', () => {
  it('parses gradFill slide background into a linear-gradient', () => {
    const bg = `<p:bg><p:bgPr><a:gradFill><a:gsLst>
      <a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs>
      <a:gs pos="100000"><a:srgbClr val="0000FF"><a:alpha val="50000"/></a:srgbClr></a:gs>
    </a:gsLst><a:lin ang="5400000" scaled="0"/></a:gradFill></p:bgPr></p:bg>`;
    const slide = pres(makePptx(slideXml(bg, ''))).slides[0];
    expect(slide?.backgroundGradient).toBe('linear-gradient(180deg, #ff0000 0%, rgba(0, 0, 255, 0.5) 100%)');
  });

  it('parses shape gradFill into fillGradient', () => {
    const fill = `<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="00FF00"/></a:gs><a:gs pos="100000"><a:srgbClr val="000000"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>`;
    const el = pres(makePptx(slideXml('', RECT(2, fill)))).slides[0]?.elements[0];
    expect(el?.content.type).toBe('shape');
    if (el?.content.type === 'shape') expect(el.content.fillGradient).toBe('linear-gradient(90deg, #00ff00 0%, #000000 100%)');
  });

  it('resolves a blipFill slide background into backgroundImageAssetId', () => {
    const bg = `<p:bg><p:bgPr><a:blipFill><a:blip r:embed="rId7"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></p:bgPr></p:bg>`;
    const doc = pres(makePptx(slideXml(bg, ''), true));
    const id = doc.slides[0]?.backgroundImageAssetId;
    expect(id).toBeDefined();
    expect(doc.assets[id ?? '']?.mimeType).toBe('image/png');
  });

  it('parses a:ln width and dash style on shapes and connectors', () => {
    const ln = (dash: string): string => `<a:ln w="25400"><a:solidFill><a:srgbClr val="112233"/></a:solidFill><a:prstDash val="${dash}"/></a:ln>`;
    const cxn = `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="9" name="c"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom>${ln('sysDot')}</p:spPr></p:cxnSp>`;
    const slide = pres(makePptx(slideXml('', RECT(2, ln('lgDash')) + cxn))).slides[0];
    const shapes = (slide?.elements ?? []).map((e) => e.content).filter((c) => c.type === 'shape');
    expect(shapes).toHaveLength(2);
    const [rect, line] = shapes;
    expect(rect).toMatchObject({ stroke: '#112233', strokeWidthPt: 2, strokeDash: 'dashed' });
    expect(line).toMatchObject({ strokeWidthPt: 2, strokeDash: 'dotted' });
  });

  it('applies color modifiers to solidFill', () => {
    const fill = `<a:solidFill><a:srgbClr val="FF0000"><a:lumMod val="50000"/></a:srgbClr></a:solidFill>`;
    const el = pres(makePptx(slideXml('', RECT(2, fill)))).slides[0]?.elements[0];
    if (el?.content.type === 'shape') expect(el.content.fill).toBe('#800000');
    else throw new Error('expected shape');
  });
});
