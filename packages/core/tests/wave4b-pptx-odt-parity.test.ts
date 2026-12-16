/**
 * Wave 4 Track 4B — PPTX `a:bodyPr`/`a:lnSpc` line-height and DrawingML text-effect IR,
 * plus the ODT header-anchored float measurement that html.ts (Track 4C) has to paint.
 *
 * Spec anchors:
 * - ECMA-376 §21.1.2.2.5 omitted `a:lnSpc` is 100% of the font line.
 * - ECMA-376 §21.1.2.1.1 `a:spAutoFit` sizes the shape to that natural box.
 * - ECMA-376 CT_TextCharacterProperties: `a:ln` outline only when a solid fill resolves;
 *   `a:rPr/a:gradFill` is a text fill; `a:outerShdw` is a drop-shadow.
 * - ODF 1.3 §19.6 / §20.393: a header-anchored `style:wrap="dynamic"` frame takes no header
 *   flow height, so its `svg:y` + height can extend into the body.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseOdt } from '../src/formats/odf/index.js';
import { parsePptx } from '../src/formats/pptx/index.js';
import { validateDocumentIR, type FlowDocumentIR, type ParagraphBlock, type PresentationIR } from '../src/index.js';

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const CM = 72 / 2.54;

const FIXTURES = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../apps/viewer/public/test-documents');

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

function textFrame(doc: PresentationIR, pred: (text: string) => boolean) {
  return doc.slides[0]?.elements.find(
    (e) =>
      e.content.type === 'text' &&
      e.content.blocks.some(
        (b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && pred(c.text)),
      ),
  );
}

function firstTextRun(doc: PresentationIR, pred?: (text: string) => boolean) {
  for (const el of doc.slides[0]?.elements ?? []) {
    if (el.content.type !== 'text') continue;
    for (const b of el.content.blocks) {
      if (b.kind !== 'paragraph') continue;
      for (const c of b.children) {
        if (c.kind === 'text' && (pred === undefined || pred(c.text))) return c;
      }
    }
  }
  return undefined;
}

function loadPublic(name: string): Uint8Array | undefined {
  const path = resolve(FIXTURES, name);
  return existsSync(path) ? new Uint8Array(readFileSync(path)) : undefined;
}

function shapeWithBody(bodyPrInner: string, rPrInner: string, text: string): string {
  return `<p:sp>
    <p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4000000" cy="1200000"/></a:xfrm>
      <a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
    <p:txBody><a:bodyPr>${bodyPrInner}</a:bodyPr><a:lstStyle/><a:p><a:r>
      <a:rPr lang="en-US" sz="5400">${rPrInner}</a:rPr>
      <a:t>${text}</a:t>
    </a:r></a:p></p:txBody>
  </p:sp>`;
}

describe('Wave 4B PPTX a:spAutoFit / omitted a:lnSpc (ECMA-376 §21.1.2.2.5)', () => {
  it('leaves omitted a:lnSpc unset in IR for both spAutoFit and independently-sized frames', () => {
    const auto = parsePptx(makeThemedPptx(shapeWithBody('<a:spAutoFit/>', '<a:solidFill><a:srgbClr val="111111"/></a:solidFill>', 'Fit'))) as PresentationIR;
    const noFit = parsePptx(makeThemedPptx(shapeWithBody('', '<a:solidFill><a:srgbClr val="111111"/></a:solidFill>', 'Loose'))) as PresentationIR;
    const autoPara = textFrame(auto, (t) => t === 'Fit');
    const noFitPara = textFrame(noFit, (t) => t === 'Loose');
    expect(autoPara?.content.type).toBe('text');
    expect(noFitPara?.content.type).toBe('text');
    if (autoPara?.content.type !== 'text' || noFitPara?.content.type !== 'text') return;
    const autoStyle = autoPara.content.blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph')?.style;
    const noFitStyle = noFitPara.content.blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph')?.style;
    expect(autoStyle?.lineHeight).toBeUndefined();
    expect(noFitStyle?.lineHeight).toBeUndefined();
  });

  it('keeps explicit a:lnSpc over the spAutoFit 100% default', () => {
    const doc = parsePptx(
      makeThemedPptx(
        shapeWithBody(
          '<a:spAutoFit/>',
          '<a:solidFill><a:srgbClr val="111111"/></a:solidFill>',
          'Spaced',
        ).replace('<a:p>', '<a:p><a:pPr><a:lnSpc><a:spcPct val="150000"/></a:lnSpc></a:pPr>'),
      ),
    ) as PresentationIR;
    const el = textFrame(doc, (t) => t === 'Spaced');
    expect(el?.content.type).toBe('text');
    if (el?.content.type !== 'text') return;
    const para = el.content.blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph');
    expect(para?.style.lineHeight).toBeCloseTo(1.5, 5);
  });

  it('poi-keyframes-shapes.pptx slide-1 title is 54pt in a box that two 1.5 line boxes overflow', () => {
    const bytes = loadPublic('poi-keyframes-shapes.pptx');
    expect(bytes).toBeDefined();
    const doc = parsePptx(bytes!) as PresentationIR;
    validateDocumentIR(doc);
    const title = textFrame(doc, (t) => t.includes('Selamat'));
    expect(title?.content.type).toBe('text');
    if (title?.content.type !== 'text') return;
    const para = title.content.blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph');
    expect(para?.style.lineHeight).toBeUndefined();
    const run = para?.children.find((c) => c.kind === 'text' && c.text.includes('Selamat'));
    expect(run?.kind).toBe('text');
    if (run?.kind !== 'text') return;
    expect(run.style.fontSizePt).toBe(54);
    const insets = title.content.insetsPt;
    const contentH = title.heightPt - (insets?.top ?? 0) - (insets?.bottom ?? 0);
    expect(2 * 54 * 1.5).toBeGreaterThan(contentH);
  });

  it('poi-comments-deck.pptx title fits two 1.5 line boxes in its frame', () => {
    const bytes = loadPublic('poi-comments-deck.pptx');
    expect(bytes).toBeDefined();
    const doc = parsePptx(bytes!) as PresentationIR;
    validateDocumentIR(doc);
    const title = textFrame(doc, (t) => t.includes('Removing financing'));
    expect(title?.content.type).toBe('text');
    if (title?.content.type !== 'text') return;
    const para = title.content.blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph');
    expect(para?.style.lineHeight).toBeUndefined();
    const run = para?.children.find((c) => c.kind === 'text' && c.text.includes('Removing'));
    const font = run?.kind === 'text' ? (run.style.fontSizePt ?? 44) : 44;
    const insets = title.content.insetsPt;
    const contentH = title.heightPt - (insets?.top ?? 0) - (insets?.bottom ?? 0);
    expect(2 * font * 1.5).toBeLessThanOrEqual(contentH);
  });
});

describe('Wave 4B PPTX a:rPr gradFill / a:ln / a:outerShdw', () => {
  it('does not treat a gradient a:ln fill as a solid outline', () => {
    const shape = shapeWithBody(
      '',
      `<a:ln w="31550"><a:gradFill><a:gsLst>
        <a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs>
        <a:gs pos="100000"><a:srgbClr val="00AA55"/></a:gs>
      </a:gsLst><a:lin ang="5400000"/></a:gradFill></a:ln>
      <a:solidFill><a:srgbClr val="336699"/></a:solidFill>
      <a:effectLst><a:outerShdw blurRad="50800" dist="38100" dir="2700000"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>`,
      'Hi',
    );
    const doc = parsePptx(makeThemedPptx(shape)) as PresentationIR;
    const run = firstTextRun(doc, (t) => t === 'Hi');
    expect(run?.kind).toBe('text');
    if (run?.kind !== 'text') return;
    expect(run.style.textEffect).toBe('shadow');
    expect(run.style.textOutlineColor?.toLowerCase()).toMatch(/^#[0-9a-f]{6,8}$/);
    expect(run.style.textShadowCss).toMatch(/drop-shadow\(/);
    expect(run.style.color?.toLowerCase()).toBe('#336699');
  });

  it('maps a:rPr a:gradFill and a solid a:ln onto textFillGradient + outline color', () => {
    const shape = shapeWithBody(
      '',
      `<a:ln w="12700"><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln>
      <a:gradFill><a:gsLst>
        <a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs>
        <a:gs pos="100000"><a:srgbClr val="00AA55"/></a:gs>
      </a:gsLst><a:lin ang="5400000"/></a:gradFill>
      <a:effectLst><a:outerShdw blurRad="38100" dist="38100" dir="2700000"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>`,
      'Grad',
    );
    const doc = parsePptx(makeThemedPptx(shape)) as PresentationIR;
    const run = firstTextRun(doc, (t) => t === 'Grad');
    expect(run?.kind).toBe('text');
    if (run?.kind !== 'text') return;
    expect(run.style.textFillGradient).toMatch(/linear-gradient\(/);
    expect(run.style.color?.toLowerCase()).toBe('#00aa55');
    expect(run.style.textEffect).toBe('outline');
    expect(run.style.textOutlineColor?.toLowerCase()).toBe('#0000ff');
    expect(run.style.textOutlineWidthPt).toBeCloseTo(1, 2);
    expect(run.style.textShadowCss).toMatch(/drop-shadow\(/);
  });

  it('poi-keyframes-shapes.pptx slide-1 title has shadow, not a currentColor outline', () => {
    const bytes = loadPublic('poi-keyframes-shapes.pptx');
    expect(bytes).toBeDefined();
    const doc = parsePptx(bytes!) as PresentationIR;
    const run = firstTextRun(doc, (t) => t.includes('Selamat'));
    expect(run?.kind).toBe('text');
    if (run?.kind !== 'text') return;
    expect(run.style.textOutlineColor).toMatch(/^#[0-9a-fA-F]{6,8}$/);
    expect(run.style.textEffect).not.toBe('outline');
    expect(run.style.textShadowCss).toMatch(/drop-shadow\(/);
  });
});

describe('Wave 4B ODT header-anchored wrap-dynamic float (ODF 1.3 §19.6 / §20.393)', () => {
  const wrapBytes = loadPublic('lo-odt-floating-wrap.odt');
  const itWrap = wrapBytes === undefined ? it.skip : it;

  itWrap('keeps Mfr1 in the header with square wrap and a negative svg:y, without growing header flow height', () => {
    const doc = parseOdt(wrapBytes!) as FlowDocumentIR;
    validateDocumentIR(doc);
    const section = doc.sections[0]!;
    const header = section.header?.defaultBlocks?.[0];
    expect(header?.kind).toBe('paragraph');
    const img = header?.kind === 'paragraph' ? header.children.find((c) => c.kind === 'image') : undefined;
    expect(img?.kind).toBe('image');
    if (img?.kind !== 'image') return;
    expect(img.layout?.wrap).toBe('square');
    expect(img.heightPt).toBeCloseTo(6.77 * CM, 1);
    const ext = img.layout as { offsetYPt?: number; offsetXPt?: number };
    expect(ext.offsetYPt).toBeCloseTo(-0.173 * CM, 2);
    expect(ext.offsetXPt).toBeCloseTo(0.268 * CM, 2);
    const headerDistance = section.pageSetup.headerDistancePt;
    const bodyTop = section.pageSetup.marginsPt.top;
    const floatBottomFromPage = headerDistance + (ext.offsetYPt ?? 0) + (img.heightPt ?? 0);
    // The circle extends well below the body origin (~6.8cm figure vs ~2cm margin + one header line).
    expect(floatBottomFromPage).toBeGreaterThan(bodyTop + 50);
    // Floating frames still take no header flow height (body origin stays near the 2cm margin).
    expect(bodyTop).toBeLessThan(2 * CM + 2 * CM);
  });
});
