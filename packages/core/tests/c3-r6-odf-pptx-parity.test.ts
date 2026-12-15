import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseOdp, parseOdt } from '../src/formats/odf/index.js';
import { parsePptx } from '../src/formats/pptx/index.js';
import { validateDocumentIR, type FlowDocumentIR, type ParagraphBlock, type PresentationIR } from '../src/index.js';

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
].join(' ');

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49,
  0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb4,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const FIXTURES = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../apps/viewer/public/test-documents');

function makeOdt(contentXml: string, stylesXml?: string): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(contentXml),
  };
  if (stylesXml !== undefined) files['styles.xml'] = strToU8(stylesXml);
  return zipSync(files);
}

function makeOdp(contentXml: string, stylesXml?: string, pictures?: Record<string, Uint8Array>): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(contentXml),
  };
  if (stylesXml !== undefined) files['styles.xml'] = strToU8(stylesXml);
  if (pictures !== undefined) Object.assign(files, pictures);
  return zipSync(files);
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return doc.sections.flatMap((s) => s.blocks).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
}

const THEME = `<a:theme xmlns:a="${A}" name="t"><a:themeElements>
  <a:clrScheme name="c">
    <a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="EEEEEE"/></a:lt1>
    <a:dk2><a:srgbClr val="222222"/></a:dk2><a:lt2><a:srgbClr val="DDDDDD"/></a:lt2>
    <a:accent1><a:srgbClr val="336699"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2>
    <a:accent3><a:srgbClr val="0000FF"/></a:accent3><a:accent4><a:srgbClr val="123456"/></a:accent4>
    <a:accent5><a:srgbClr val="654321"/></a:accent5><a:accent6><a:srgbClr val="ABCDEF"/></a:accent6>
    <a:hlink><a:srgbClr val="0000EE"/></a:hlink><a:folHlink><a:srgbClr val="551A8B"/></a:folHlink>
  </a:clrScheme>
  <a:fontScheme name="f"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme>
  <a:fmtScheme name="fm">
    <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
    <a:lnStyleLst><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
    <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
    <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
  </a:fmtScheme>
</a:themeElements></a:theme>`;

function makeThemedPptx(slideShapes: string): Uint8Array {
  const nv = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(
      `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    ),
    'ppt/presentation.xml': strToU8(
      `<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="${R}/theme" Target="theme/theme1.xml"/></Relationships>`,
    ),
    'ppt/theme/theme1.xml': strToU8(THEME),
    'ppt/slideMasters/slideMaster1.xml': strToU8(
      `<?xml version="1.0"?><p:sldMaster xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree>${nv}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
    ),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(
      `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${R}/theme" Target="../theme/theme1.xml"/></Relationships>`,
    ),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(
      `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree>${nv}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    ),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': strToU8(
      `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    ),
    'ppt/slides/slide1.xml': strToU8(
      `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree>${nv}${slideShapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
    ),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(
      `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
    ),
  });
}

describe('C3 R6 ODF bitmap page fill (ODF 1.3 §16.40.15 / §19.166 / §20.341)', () => {
  it('tiles draw:fill="bitmap" with original image size when fill-image-width/height is 0', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <draw:fill-image draw:name="Tile1" xlink:href="Pictures/tile.png"/>
      </office:styles>
      <office:automatic-styles>
        <style:page-layout style:name="PM1">
          <style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm"/>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Default" style:page-layout-name="PM1"/>
      </office:master-styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="dp1" style:family="drawing-page">
          <style:drawing-page-properties draw:fill="bitmap" draw:fill-color="#069a2e" draw:fill-image-name="Tile1"
            draw:fill-image-width="0cm" draw:fill-image-height="0cm" style:repeat="repeat" draw:fill-image-ref-point="center"/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:presentation>
        <draw:page draw:name="S1" draw:style-name="dp1" draw:master-page-name="Default"/>
      </office:presentation></office:body>
    </office:document-content>`;
    const pres = parseOdp(makeOdp(content, styles, { 'Pictures/tile.png': PNG_1X1 }));
    validateDocumentIR(pres);
    const slide = pres.slides[0];
    expect(slide?.backgroundColor).toBe('#069a2e');
    expect(slide?.backgroundImageAssetId).toBeDefined();
    expect(slide?.backgroundImageRepeat).toBe('repeat');
    expect(slide?.backgroundImagePosition).toBe('center');
    expect(slide?.backgroundImageSizePt).toEqual({ widthPt: 0.75, heightPt: 0.75 });
    expect(pres.assets[slide!.backgroundImageAssetId!]?.mimeType).toBe('image/png');
  });

  it('parses lo-odp-tile-background.odp bathroom-tile bitmap fill', () => {
    const path = resolve(FIXTURES, 'lo-odp-tile-background.odp');
    expect(existsSync(path)).toBe(true);
    const pres = parseOdp(new Uint8Array(readFileSync(path))) as PresentationIR;
    validateDocumentIR(pres);
    const slide = pres.slides[0];
    expect(slide?.backgroundImageRepeat).toBe('repeat');
    expect(slide?.backgroundImageAssetId).toBeDefined();
    expect(slide?.backgroundColor).toBe('#069a2e');
    expect(slide?.backgroundImagePosition).toBe('center');
    expect(slide?.backgroundImageSizePt?.widthPt).toBeGreaterThan(1);
    expect(slide?.backgroundImageSizePt?.heightPt).toBeGreaterThan(1);
    // Bathroom-tile JPEG is 512×512 at JFIF 300 dpi → 122.88pt (ODF 1.3 §19.166 original size).
    expect(slide?.backgroundImageSizePt?.widthPt).toBeCloseTo(122.88, 2);
    expect(slide?.backgroundImageSizePt?.heightPt).toBeCloseTo(122.88, 2);
  });
});

describe('C3 R6 ODF contextual-spacing (ODF 1.3 §20.251)', () => {
  it('zeros margins between consecutive paragraphs that share a named parent style', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:style style:name="contextualspacing" style:family="paragraph">
          <style:paragraph-properties fo:margin-top="1cm" fo:margin-bottom="1cm" style:contextual-spacing="true"/>
        </style:style>
      </office:styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="P1" style:family="paragraph" style:parent-style-name="contextualspacing">
          <style:paragraph-properties fo:margin-top="2cm" fo:margin-bottom="2cm" style:contextual-spacing="true"/>
        </style:style>
        <style:style style:name="P2" style:family="paragraph" style:parent-style-name="contextualspacing">
          <style:paragraph-properties fo:margin-top="2cm" fo:margin-bottom="2cm" style:contextual-spacing="true"/>
        </style:style>
        <style:style style:name="Other" style:family="paragraph">
          <style:paragraph-properties fo:margin-top="2cm" fo:margin-bottom="2cm" style:contextual-spacing="true"/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:text>
        <text:p text:style-name="P1">a</text:p>
        <text:p text:style-name="P1">b</text:p>
        <text:p text:style-name="P2">c</text:p>
        <text:p text:style-name="Other">d</text:p>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(makeOdt(content, styles));
    validateDocumentIR(doc);
    const paras = paragraphs(doc);
    expect(paras[0]?.style.spaceAfterPt).toBe(0);
    expect(paras[1]?.style.spaceBeforePt).toBe(0);
    expect(paras[1]?.style.spaceAfterPt).toBe(0);
    expect(paras[2]?.style.spaceBeforePt).toBe(0);
    expect(paras[2]?.style.spaceAfterPt).not.toBe(0);
    expect(paras[3]?.style.spaceBeforePt).not.toBe(0);
  });

  it('does not collapse across a text:section content-area boundary', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:style style:name="contextualspacing" style:family="paragraph">
          <style:paragraph-properties fo:margin-top="1cm" fo:margin-bottom="1cm" style:contextual-spacing="true"/>
        </style:style>
      </office:styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="P1" style:family="paragraph" style:parent-style-name="contextualspacing">
          <style:paragraph-properties fo:margin-top="2cm" fo:margin-bottom="2cm" style:contextual-spacing="true"/>
        </style:style>
        <style:style style:name="Sect1" style:family="section"/>
      </office:automatic-styles>
      <office:body><office:text>
        <text:section text:style-name="Sect1" text:name="Section1">
          <text:p text:style-name="P1">inside</text:p>
        </text:section>
        <text:p text:style-name="P1">outside</text:p>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(makeOdt(content, styles));
    const paras = paragraphs(doc);
    expect(paras).toHaveLength(2);
    expect(paras[0]?.style.spaceAfterPt).not.toBe(0);
    expect(paras[1]?.style.spaceBeforePt).not.toBe(0);
  });
});

describe('C3 R6 ODF floating wrap (ODF 1.3 §19.6 / §20.393)', () => {
  it('maps style:wrap="dynamic" on a char-anchored frame to square float layout', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:style style:name="Graphics" style:family="graphic">
          <style:graphic-properties style:wrap="dynamic" style:horizontal-pos="center"/>
        </style:style>
      </office:styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="fr1" style:family="graphic" style:parent-style-name="Graphics">
          <style:graphic-properties style:horizontal-pos="center"/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:text>
        <text:p>Hello <draw:frame draw:style-name="fr1" text:anchor-type="char" svg:width="1cm" svg:height="1cm">
          <draw:image xlink:href="Pictures/tile.png" xlink:type="simple"/>
        </draw:frame> world</text:p>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(zipSync({
      mimetype: strToU8('application/vnd.oasis.opendocument.text'),
      'content.xml': strToU8(content),
      'styles.xml': strToU8(styles),
      'Pictures/tile.png': PNG_1X1,
    }));
    const img = paragraphs(doc)[0]?.children.find((c) => c.kind === 'image');
    expect(img?.kind).toBe('image');
    if (img?.kind !== 'image') return;
    expect(img.layout?.wrap).toBe('square');
    expect(img.layout?.align).toBe('center');
  });

  it('parses lo-odt-floating-wrap.odt char-anchored wrap=dynamic as square', () => {
    const path = resolve(FIXTURES, 'lo-odt-floating-wrap.odt');
    expect(existsSync(path)).toBe(true);
    const doc = parseOdt(new Uint8Array(readFileSync(path)));
    const images = doc.footnotes
      ? Object.values(doc.footnotes).flatMap((n) =>
          n.blocks.flatMap((b) => (b.kind === 'paragraph' ? b.children.filter((c) => c.kind === 'image') : [])),
        )
      : [];
    const bodyImages = paragraphs(doc).flatMap((p) => p.children.filter((c) => c.kind === 'image'));
    const img = [...images, ...bodyImages][0];
    expect(img?.kind).toBe('image');
    if (img?.kind !== 'image') return;
    expect(img.layout?.wrap).toBe('square');
  });

  it('parses lo-odt-contextual-sections.odt same-parent P1/P2 collapse', () => {
    const path = resolve(FIXTURES, 'lo-odt-contextual-sections.odt');
    expect(existsSync(path)).toBe(true);
    const doc = parseOdt(new Uint8Array(readFileSync(path)));
    const paras = paragraphs(doc);
    expect(paras.length).toBeGreaterThanOrEqual(5);
    expect(paras[0]?.style.contextualSpacing).toBe(true);
    expect(paras[1]?.style.contextualSpacing).toBe(true);
    expect(paras[0]?.style.spaceAfterPt).toBe(0);
    expect(paras[1]?.style.spaceBeforePt).toBe(0);
  });
});

describe('C3 R6 PPTX fillRef + stripedRightArrow (ECMA-376 §19.3.1.46 / ST_ShapeType)', () => {
  it('fills a shape from p:style/a:fillRef when spPr omits a fill', () => {
    const shape = `<p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Arrow"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3143272" cy="841822"/></a:xfrm>
        <a:prstGeom prst="stripedRightArrow"><a:avLst/></a:prstGeom></p:spPr>
      <p:style>
        <a:lnRef idx="1"><a:schemeClr val="accent1"/></a:lnRef>
        <a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>
        <a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef>
        <a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef>
      </p:style>
    </p:sp>`;
    const doc = parsePptx(makeThemedPptx(shape)) as PresentationIR;
    const el = doc.slides[0]?.elements.find((e) => e.content.type === 'shape');
    expect(el?.content.type).toBe('shape');
    if (el?.content.type !== 'shape') return;
    expect(el.content.fill).toBe('#336699');
    expect(el.content.svgPath).toContain('M ');
    expect(el.widthPt).toBeGreaterThan(10);
  });

  it('maps a:rPr a:gradFill to the last stop color and a:ln to textEffect outline', () => {
    const shape = `<p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2000000" cy="800000"/></a:xfrm>
        <a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r>
        <a:rPr lang="en-US" sz="2400">
          <a:gradFill><a:gsLst>
            <a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs>
            <a:gs pos="100000"><a:srgbClr val="00AA55"/></a:gs>
          </a:gsLst><a:lin ang="5400000"/></a:gradFill>
          <a:ln w="12700"><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln>
        </a:rPr>
        <a:t>Hi</a:t>
      </a:r></a:p></p:txBody>
    </p:sp>`;
    const doc = parsePptx(makeThemedPptx(shape)) as PresentationIR;
    const el = doc.slides[0]?.elements.find((e) => e.content.type === 'text');
    expect(el?.content.type).toBe('text');
    if (el?.content.type !== 'text') return;
    const run = el.content.blocks.flatMap((b) => (b.kind === 'paragraph' ? b.children : [])).find((c) => c.kind === 'text');
    expect(run?.kind).toBe('text');
    if (run?.kind !== 'text') return;
    expect(run.style.color?.toLowerCase()).toBe('#00aa55');
    expect(run.style.textEffect).toBe('outline');
  });

  it('poi-chart-picture-bg.pptx parses major gridlines and category axis strokes', async () => {
    const path = resolve(FIXTURES, 'poi-chart-picture-bg.pptx');
    expect(existsSync(path)).toBe(true);
    const { parseDocument } = await import('../src/index.js');
    const doc = (await parseDocument(new Uint8Array(readFileSync(path)), {
      fileName: 'poi-chart-picture-bg.pptx',
    })) as PresentationIR;
    const chart = doc.slides[0]?.elements.find((e) => e.content.type === 'chart');
    expect(chart?.content.type).toBe('chart');
    if (chart?.content.type !== 'chart') return;
    const node = chart.content.chart;
    expect(node.valueGridColor).toMatch(/^#[0-9a-f]{6}$/i);
    expect(node.valueGridWidthPt).toBeCloseTo(0.75, 2);
    expect(node.categoryAxisLineColor).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('parses poi-keyframes-shapes.pptx slide 1 stripedRightArrow with a theme fill', () => {
    const path = resolve(FIXTURES, 'poi-keyframes-shapes.pptx');
    expect(existsSync(path)).toBe(true);
    const doc = parsePptx(new Uint8Array(readFileSync(path))) as PresentationIR;
    expect(doc.slides).toHaveLength(28);
    const slide1 = doc.slides[0];
    const arrows = (slide1?.elements ?? []).filter(
      (e) => e.content.type === 'shape' && e.widthPt > 50 && (e.content.fill !== undefined || e.content.fillGradient !== undefined),
    );
    expect(arrows.length).toBeGreaterThanOrEqual(1);
    const arrow = arrows.find((e) => e.content.type === 'shape' && e.content.svgPath.includes('Z'));
    expect(arrow).toBeDefined();
  });
});
