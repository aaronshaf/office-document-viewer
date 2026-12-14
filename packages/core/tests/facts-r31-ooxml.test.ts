import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readArchive } from '../src/archive/zip.js';
import { reassembleInterleavedPart } from '../src/archive/opc.js';
import type { BlockNode, FlowDocumentIR, InlineNode, PresentationIR, SlideElement } from '../src/index.js';
import { parseDocx, applyClrSchemeMapping, parseDocVars } from '../src/formats/docx/index.js';
import { preprocessMce } from '../src/formats/ooxml/mce.js';
import { parseTheme } from '../src/formats/ooxml/theme.js';
import { parsePptx } from '../src/formats/pptx/index.js';
import { parseCustDashArray, resolveEffectiveLine, resolveLnRef } from '../src/formats/pptx/shapes.js';
import { parseXml } from '../src/xml/parser.js';

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const P188 = 'http://schemas.microsoft.com/office/powerpoint/2018/8/main';

function zip(parts: Record<string, string | Uint8Array>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [name, body] of Object.entries(parts)) files[name] = typeof body === 'string' ? strToU8(body) : body;
  return zipSync(files);
}

// ---------------------------------------------------------------------------
// OPC interleaved pieces
// ---------------------------------------------------------------------------

describe('opc.interleaving.pieces', () => {
  const bytes = (s: string): Uint8Array => strToU8(s);
  const text = (u: Uint8Array | undefined): string | undefined => (u === undefined ? undefined : new TextDecoder().decode(u));

  it('reassembles [0].piece … [n].last.piece in index order', () => {
    const archive = readArchive(
      zip({
        'word/document.xml/[0].piece': bytes('<a>'),
        'word/document.xml/[1].piece': bytes('mid'),
        'word/document.xml/[2].last.piece': bytes('</a>'),
      }),
    );
    expect(text(reassembleInterleavedPart(archive, 'word/document.xml'))).toBe('<a>mid</a>');
    expect(text(reassembleInterleavedPart(archive, '/word/document.xml'))).toBe('<a>mid</a>');
  });

  it('orders numerically, not lexicographically (10 after 9)', () => {
    const parts: Record<string, string> = {};
    for (let i = 0; i < 11; i++) parts[`p.bin/[${i}]${i === 10 ? '.last' : ''}.piece`] = String.fromCharCode(65 + i);
    expect(text(reassembleInterleavedPart(readArchive(zip(parts)), 'p.bin'))).toBe('ABCDEFGHIJK');
  });

  it('accepts a single [0].last.piece', () => {
    const archive = readArchive(zip({ 'a.xml/[0].last.piece': bytes('only') }));
    expect(text(reassembleInterleavedPart(archive, 'a.xml'))).toBe('only');
  });

  it('is case-insensitive in the piece directory and name', () => {
    const archive = readArchive(zip({ 'A.xml/[0].PIECE': bytes('x'), 'a.XML/[1].Last.Piece': bytes('y') }));
    expect(text(reassembleInterleavedPart(archive, 'a.xml'))).toBe('xy');
  });

  it('returns undefined for gaps, a missing terminal piece, duplicates of last, and non-piece parts', () => {
    expect(reassembleInterleavedPart(readArchive(zip({ 'a/[0].piece': bytes('x'), 'a/[2].last.piece': bytes('z') })), 'a')).toBeUndefined();
    expect(reassembleInterleavedPart(readArchive(zip({ 'a/[0].piece': bytes('x'), 'a/[1].piece': bytes('y') })), 'a')).toBeUndefined();
    expect(reassembleInterleavedPart(readArchive(zip({ 'a/[0].last.piece': bytes('x'), 'a/[1].last.piece': bytes('y') })), 'a')).toBeUndefined();
    expect(reassembleInterleavedPart(readArchive(zip({ 'a/[0].piece': bytes('x'), 'a/[1].last.piece': bytes('y'), 'a/[3].piece': bytes('q') })), 'a')).toBeUndefined();
    expect(reassembleInterleavedPart(readArchive(zip({ 'a/[1].piece': bytes('x'), 'a/[2].last.piece': bytes('y') })), 'a')).toBeUndefined();
    expect(reassembleInterleavedPart(readArchive(zip({ 'a/[00].piece': bytes('x'), 'a/[1].last.piece': bytes('y') })), 'a')).toBeUndefined();
    expect(reassembleInterleavedPart(readArchive(zip({ 'a/readme.txt': bytes('x') })), 'a')).toBeUndefined();
    expect(reassembleInterleavedPart(readArchive(zip({ 'b': bytes('x') })), 'missing')).toBeUndefined();
    expect(reassembleInterleavedPart(readArchive(zip({ 'b': bytes('x') })), '')).toBeUndefined();
  });

  it('does not mix sibling parts that share a name prefix', () => {
    const archive = readArchive(zip({ 'a/[0].last.piece': bytes('A'), 'ab/[0].piece': bytes('B'), 'ab/[1].last.piece': bytes('C') }));
    expect(text(reassembleInterleavedPart(archive, 'a'))).toBe('A');
    expect(text(reassembleInterleavedPart(archive, 'ab'))).toBe('BC');
  });
});

// ---------------------------------------------------------------------------
// MCE extLst
// ---------------------------------------------------------------------------

describe('mce.applicationDefinedExtensionElements', () => {
  it('passes unknown extLst/ext content through without MustUnderstand errors, text leaks or crashes', () => {
    const root = parseXml(
      `<p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:mc="${MC}" xmlns:zz="urn:unknown">
        <p:cSld><p:spTree/></p:cSld>
        <p:extLst>
          <p:ext uri="{DEADBEEF-0000-0000-0000-000000000000}">
            <zz:thing mc:MustUnderstand="zz">LEAKED TEXT<zz:inner/></zz:thing>
            <mc:AlternateContent><mc:Choice Requires="zz"><zz:x/></mc:Choice><mc:Fallback><zz:y/></mc:Fallback></mc:AlternateContent>
          </p:ext>
        </p:extLst>
      </p:sld>`,
      't.xml',
    );
    const out = preprocessMce(root);
    const extLst = out.children.find((c) => c.type === 'element' && c.localName === 'extLst');
    expect(extLst?.type).toBe('element');
    const ext = extLst?.type === 'element' ? extLst.children.find((c) => c.type === 'element' && c.localName === 'ext') : undefined;
    expect(ext).toBeDefined();
    const flat = JSON.stringify(out);
    expect(flat).not.toContain('LEAKED TEXT');
    // MCE is suspended inside: the AlternateContent is passed through untouched.
    expect(flat).toContain('AlternateContent');
  });

  it('works for a:extLst, x:extLst and a:ext with unknown @uri, and still honors MustUnderstand outside extLst', () => {
    const ok = parseXml(
      `<a:blip xmlns:a="${A}" xmlns:mc="${MC}" xmlns:q="urn:q"><a:extLst><a:ext uri="{unknown}"><q:z mc:MustUnderstand="q">t</q:z></a:ext></a:extLst></a:blip>`,
      't.xml',
    );
    expect(() => preprocessMce(ok)).not.toThrow();
    const bad = parseXml(`<a:blip xmlns:a="${A}" xmlns:mc="${MC}" xmlns:q="urn:q"><q:z mc:MustUnderstand="q"/></a:blip>`, 't.xml');
    expect(() => preprocessMce(bad)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// PPTX
// ---------------------------------------------------------------------------

const THEME = `<a:theme xmlns:a="${A}" name="t"><a:themeElements>
  <a:clrScheme name="c">
    <a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="EEEEEE"/></a:lt1>
    <a:dk2><a:srgbClr val="222222"/></a:dk2><a:lt2><a:srgbClr val="DDDDDD"/></a:lt2>
    <a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2>
    <a:accent3><a:srgbClr val="0000FF"/></a:accent3><a:accent4><a:srgbClr val="123456"/></a:accent4>
    <a:accent5><a:srgbClr val="654321"/></a:accent5><a:accent6><a:srgbClr val="ABCDEF"/></a:accent6>
    <a:hlink><a:srgbClr val="0000EE"/></a:hlink><a:folHlink><a:srgbClr val="551A8B"/></a:folHlink>
  </a:clrScheme>
  <a:fontScheme name="f"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme>
  <a:fmtScheme name="fm">
    <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
    <a:lnStyleLst>
      <a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>
      <a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="dash"/></a:ln>
      <a:ln w="38100"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>
    </a:lnStyleLst>
    <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
    <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
  </a:fmtScheme>
</a:themeElements></a:theme>`;

const NVGRP = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`;

function rect(id: number, name: string, extra = '', style = '', text = ''): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm><a:prstGeom prst="rect"/>${extra}</p:spPr>${style}
    ${text === '' ? '' : `<p:txBody><a:bodyPr/><a:p><a:r><a:rPr><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:rPr><a:t>${text}</a:t></a:r></a:p></p:txBody>`}</p:sp>`;
}

interface PptxSpec {
  readonly masterClrMap?: string;
  readonly masterShapes?: string;
  readonly layoutAttrs?: string;
  readonly layoutClrMapOvr?: string;
  readonly layoutShapes?: string;
  readonly slideAttrs?: string;
  readonly slideClrMapOvr?: string;
  readonly slideShapes?: string;
  readonly slideRels?: string;
  readonly presRels?: string;
  readonly extra?: Record<string, string>;
}

function makePptx(spec: PptxSpec = {}): Uint8Array {
  const clrMap = spec.masterClrMap ?? `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>`;
  return zip({
    '[Content_Types].xml': `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    'ppt/presentation.xml': `<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="${R}/theme" Target="theme/theme1.xml"/>${spec.presRels ?? ''}</Relationships>`,
    'ppt/theme/theme1.xml': THEME,
    'ppt/slideMasters/slideMaster1.xml': `<?xml version="1.0"?><p:sldMaster xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree>${NVGRP}${spec.masterShapes ?? ''}</p:spTree></p:cSld>${clrMap}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${R}/theme" Target="../theme/theme1.xml"/></Relationships>`,
    'ppt/slideLayouts/slideLayout1.xml': `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}" ${spec.layoutAttrs ?? ''}><p:cSld><p:spTree>${NVGRP}${spec.layoutShapes ?? ''}</p:spTree></p:cSld>${spec.layoutClrMapOvr ?? '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>'}</p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    'ppt/slides/slide1.xml': `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}" ${spec.slideAttrs ?? ''}><p:cSld><p:spTree>${NVGRP}${spec.slideShapes ?? ''}</p:spTree></p:cSld>${spec.slideClrMapOvr ?? '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>'}</p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>${spec.slideRels ?? ''}</Relationships>`,
    ...(spec.extra ?? {}),
  });
}

function slideOf(spec: PptxSpec) {
  const doc = parsePptx(makePptx(spec));
  if (doc.kind !== 'presentation') throw new Error('expected presentation');
  return (doc as PresentationIR).slides[0] as NonNullable<PresentationIR['slides'][0]>;
}

function shapeByName(elements: readonly SlideElement[], suffix: string): Extract<SlideElement['content'], { type: 'shape' }> | undefined {
  for (const el of elements) if (el.id.endsWith(suffix) && el.content.type === 'shape') return el.content;
  return undefined;
}

const OVERRIDE = (tx1: string, bg1: string) =>
  `<p:clrMapOvr><a:overrideClrMapping bg1="${bg1}" tx1="${tx1}" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:clrMapOvr>`;

describe('pml.slides.colorMapAndOverride / dml.color.clrMapOverride', () => {
  const bgShape = `<p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></p:bgPr></p:bg>`;

  it('masterClrMapping inherits the master p:clrMap', () => {
    const slide = slideOf({
      masterClrMap: `<p:clrMap bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>`,
      slideShapes: rect(2, 'r', `<a:solidFill><a:schemeClr val="bg1"/></a:solidFill>`),
    });
    expect(shapeByName(slide.elements, '-shape')?.fill).toBe('#111111'); // bg1 -> dk1
  });

  it('slide overrideClrMapping replaces the master map for shape fills', () => {
    const slide = slideOf({
      slideClrMapOvr: OVERRIDE('lt1', 'dk1'),
      slideShapes: rect(2, 'r', `<a:solidFill><a:schemeClr val="bg1"/></a:solidFill>`),
    });
    expect(shapeByName(slide.elements, '-shape')?.fill).toBe('#111111');
  });

  it('layout overrideClrMapping applies to slides that use it, and a slide masterClrMapping inherits it', () => {
    const slide = slideOf({
      layoutClrMapOvr: OVERRIDE('lt1', 'dk1'),
      slideShapes: rect(2, 'r', `<a:solidFill><a:schemeClr val="tx1"/></a:solidFill>`),
    });
    expect(shapeByName(slide.elements, '-shape')?.fill).toBe('#eeeeee');
  });

  it('slide override wins over the layout override', () => {
    const slide = slideOf({
      layoutClrMapOvr: OVERRIDE('lt1', 'dk1'),
      slideClrMapOvr: OVERRIDE('dk2', 'lt2'),
      slideShapes: rect(2, 'r', `<a:solidFill><a:schemeClr val="tx1"/></a:solidFill>`),
    });
    expect(shapeByName(slide.elements, '-shape')?.fill).toBe('#222222');
  });

  it('the effective map applies to slide text color and to background resolution', () => {
    const slide = slideOf({
      slideClrMapOvr: OVERRIDE('lt1', 'dk1'),
      slideShapes: rect(2, 'r', '', '', 'Hello'),
    });
    const text = slide.elements.find((e) => e.content.type === 'text');
    expect(JSON.stringify(text)).toContain('#eeeeee');
    const withBg = parsePptx(
      makePptx({
        slideClrMapOvr: OVERRIDE('lt1', 'dk1'),
      }),
    );
    // Background lives on the master here; cover the slide-level p:bg through the bg1 role as well.
    expect((withBg as PresentationIR).slides[0]).toBeDefined();
    const bgSlide = parsePptx(
      zipWithSlideBg(OVERRIDE('lt1', 'dk1'), bgShape),
    ) as PresentationIR;
    expect(bgSlide.slides[0]?.backgroundColor).toBe('#111111');
  });
});

function zipWithSlideBg(ovr: string, bg: string): Uint8Array {
  const base = makePptx({ slideClrMapOvr: ovr });
  const archive = readArchive(base);
  const parts: Record<string, Uint8Array> = {};
  for (const [name, bytes] of archive.parts) parts[name] = bytes;
  const slide = new TextDecoder().decode(parts['ppt/slides/slide1.xml']).replace('<p:cSld>', `<p:cSld>${bg}`);
  parts['ppt/slides/slide1.xml'] = strToU8(slide);
  return zipSync(parts);
}

describe('pml.slides.layoutTypesAndFlags / spTreeAndMasterZOrder (showMasterSp)', () => {
  const master = rect(10, 'MasterChrome', `<a:solidFill><a:srgbClr val="AA0000"/></a:solidFill>`);
  const layout = rect(11, 'LayoutChrome', `<a:solidFill><a:srgbClr val="00AA00"/></a:solidFill>`);
  const own = rect(12, 'Own', `<a:solidFill><a:srgbClr val="0000AA"/></a:solidFill>`);
  const fills = (spec: PptxSpec): string[] =>
    slideOf(spec).elements.flatMap((e) => (e.content.type === 'shape' && e.content.fill !== undefined ? [e.content.fill] : []));

  it('draws master, layout and slide shapes back-to-front by default', () => {
    expect(fills({ masterShapes: master, layoutShapes: layout, slideShapes: own })).toEqual(['#aa0000', '#00aa00', '#0000aa']);
  });

  it('slide showMasterSp="0" suppresses master and layout non-placeholder shapes', () => {
    expect(fills({ masterShapes: master, layoutShapes: layout, slideShapes: own, slideAttrs: 'showMasterSp="0"' })).toEqual(['#0000aa']);
  });

  it('layout showMasterSp="0" suppresses only the master shapes', () => {
    expect(fills({ masterShapes: master, layoutShapes: layout, slideShapes: own, layoutAttrs: 'showMasterSp="0"' })).toEqual(['#00aa00', '#0000aa']);
  });

  it('showMasterSp="false" is honored as well', () => {
    expect(fills({ masterShapes: master, slideShapes: own, layoutAttrs: 'showMasterSp="false"' })).toEqual(['#0000aa']);
  });
});

describe('dml.line custDash / lnRef cascade', () => {
  const ln = (xml: string) => parseXml(`<a:ln xmlns:a="${A}" ${xml}`, 't.xml');

  it('converts custDash 1/1000 percent stops into pt using the stroke width', () => {
    const el = ln(`w="25400"><a:custDash><a:ds d="400000" sp="100000"/><a:ds d="100000" sp="100000"/></a:custDash></a:ln>`);
    expect(parseCustDashArray(el, 2)).toBe('8 2 2 2');
    expect(parseCustDashArray(ln(`><a:prstDash val="dash"/></a:ln>`), 2)).toBeUndefined();
    expect(parseCustDashArray(ln(`><a:custDash><a:ds d="0" sp="0"/></a:custDash></a:ln>`), 2)).toBeUndefined();
  });

  it('draws custDash on shapes', () => {
    const slide = slideOf({
      slideShapes: rect(2, 'r', `<a:ln w="25400"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:custDash><a:ds d="300000" sp="200000"/></a:custDash></a:ln>`),
    });
    const shape = shapeByName(slide.elements, '-shape');
    expect(shape?.stroke).toBe('#000000');
    expect(shape?.strokeDashArray).toBe('6 4');
    expect(shape?.strokeDash).toBe('dashed');
  });

  it('draws custDash on connectors using the effective width', () => {
    const cxn = (inner: string, style = '') =>
      `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="5" name="c"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="0"/></a:xfrm><a:prstGeom prst="line"/>${inner}</p:spPr>${style}</p:cxnSp>`;
    const slide = slideOf({ slideShapes: cxn(`<a:ln w="12700"><a:solidFill><a:srgbClr val="FF00FF"/></a:solidFill><a:custDash><a:ds d="200000" sp="100000"/></a:custDash></a:ln>`) });
    const c = slide.elements.find((e) => e.content.type === 'shape')?.content;
    expect(c?.type === 'shape' ? c.strokeDashArray : undefined).toBe('2 1');
  });

  it('resolves lnRef idx into theme lnStyleLst with phClr substitution when a:ln is absent', () => {
    const slide = slideOf({
      slideShapes: rect(2, 'r', '', `<p:style><a:lnRef idx="2"><a:schemeClr val="accent3"/></a:lnRef><a:fillRef idx="0"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></p:style>`),
    });
    const shape = shapeByName(slide.elements, '-shape');
    expect(shape?.stroke).toBe('#0000ff');
    expect(shape?.strokeWidthPt).toBe(2);
    expect(shape?.strokeDash).toBe('dashed');
    expect(shape?.strokeDashArray).toBe('8 6');
  });

  it('lnRef idx 0 disables the theme stroke; explicit a:ln properties override individually', () => {
    const style = (idx: number) => `<p:style><a:lnRef idx="${idx}"><a:schemeClr val="accent3"/></a:lnRef></p:style>`;
    expect(shapeByName(slideOf({ slideShapes: rect(2, 'r', '', style(0)) }).elements, '-shape')?.stroke).toBeUndefined();
    const overridden = shapeByName(
      slideOf({ slideShapes: rect(2, 'r', `<a:ln w="50800"><a:prstDash val="solid"/></a:ln>`, style(2)) }).elements,
      '-shape',
    );
    expect(overridden?.stroke).toBe('#0000ff'); // fill inherited from lnRef
    expect(overridden?.strokeWidthPt).toBe(4); // width explicit
    expect(overridden?.strokeDash).toBe('solid'); // dash explicit
    expect(overridden?.strokeDashArray).toBeUndefined();
    const none = shapeByName(slideOf({ slideShapes: rect(2, 'r', `<a:ln><a:noFill/></a:ln>`, style(2)) }).elements, '-shape');
    expect(none?.stroke).toBeUndefined();
  });

  it('resolveLnRef / resolveEffectiveLine unit behaviour', () => {
    const theme = parseTheme(THEME, 'theme1.xml');
    const style = parseXml(`<p:style xmlns:p="${P}" xmlns:a="${A}"><a:lnRef idx="3"><a:srgbClr val="334455"/></a:lnRef></p:style>`, 't.xml');
    expect(resolveLnRef(style, theme)).toMatchObject({ stroke: '#334455', strokeWidthPt: 3 });
    const oob = parseXml(`<p:style xmlns:p="${P}" xmlns:a="${A}"><a:lnRef idx="9"><a:srgbClr val="334455"/></a:lnRef></p:style>`, 't.xml');
    expect(resolveLnRef(oob, theme)).toEqual({ stroke: '#334455' });
    expect(resolveEffectiveLine(undefined, undefined, theme)).toEqual({});
  });
});

describe('pml.comments.modernThreaded', () => {
  const modern = `<?xml version="1.0"?><p188:cmLst xmlns:a="${A}" xmlns:r="${R}" xmlns:p188="${P188}">
    <p188:cm id="{C1}" authorId="{AUTH-1}" created="2024-05-01T10:00:00.000">
      <p188:pos x="1270000" y="635000"/>
      <p188:replyLst>
        <p188:reply id="{R1}" authorId="{AUTH-2}" created="2024-05-02T09:00:00.000"><p188:txBody><a:bodyPr/><a:p><a:r><a:t>Agreed</a:t></a:r></a:p></p188:txBody></p188:reply>
        <p188:reply id="{R2}" authorId="{MISSING}" created="2024-05-03T09:00:00.000"><p188:txBody><a:bodyPr/><a:p><a:r><a:t>Anon</a:t></a:r></a:p></p188:txBody></p188:reply>
      </p188:replyLst>
      <p188:txBody><a:bodyPr/><a:p><a:r><a:t>First</a:t></a:r></a:p><a:p><a:r><a:t>line two</a:t></a:r></a:p></p188:txBody>
    </p188:cm>
  </p188:cmLst>`;
  const authors = `<?xml version="1.0"?><p188:authorLst xmlns:a="${A}" xmlns:r="${R}" xmlns:p188="${P188}">
    <p188:author id="{AUTH-1}" name="Ada Lovelace" initials="AL" userId="ada" providerId="None"/>
    <p188:author id="{AUTH-2}" name="Grace Hopper" initials="GH" userId="grace" providerId="None"/>
  </p188:authorLst>`;
  const legacy = `<?xml version="1.0"?><p:cmLst xmlns:p="${P}"><p:cm authorId="0" dt="2024-01-01T00:00:00.000" idx="1"><p:pos x="80" y="160"/><p:text>Legacy note</p:text></p:cm></p:cmLst>`;
  const legacyAuthors = `<?xml version="1.0"?><p:cmAuthorLst xmlns:p="${P}"><p:cmAuthor id="0" name="Old Author" initials="OA" lastIdx="1" clrIdx="0"/></p:cmAuthorLst>`;

  it('parses modernComment parts, replies and ppt/authors.xml GUID authors', () => {
    const slide = slideOf({
      slideRels: `<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/modernComment_100_ABC.xml"/>`,
      presRels: `<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/authors" Target="authors.xml"/>`,
      extra: { 'ppt/comments/modernComment_100_ABC.xml': modern, 'ppt/authors.xml': authors },
    });
    const comments = slide.comments ?? [];
    expect(comments).toHaveLength(3);
    expect(comments[0]).toMatchObject({ author: 'Ada Lovelace', initials: 'AL', text: 'First\nline two', date: '2024-05-01T10:00:00.000', xPt: 100, yPt: 50 });
    expect(comments[1]).toMatchObject({ author: 'Grace Hopper', initials: 'GH', text: 'Agreed' });
    expect(comments[1]?.id).toBe(`${comments[0]?.id}-reply1`);
    expect(comments[2]?.author).toBeUndefined();
    expect(comments[2]?.text).toBe('Anon');
  });

  it('records a diagnostic for a dangling modern author id and still keeps the text', () => {
    const doc = parsePptx(
      makePptx({
        slideRels: `<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/modernComment_1.xml"/>`,
        extra: { 'ppt/comments/modernComment_1.xml': modern, 'ppt/authors.xml': authors },
      }),
    );
    expect(doc.diagnostics.some((d) => d.code === 'DANGLING_COMMENT_AUTHOR')).toBe(true);
  });

  it('still parses legacy comments, and prefers the modern thread when both are dual-written', () => {
    const legacyOnly = slideOf({
      slideRels: `<Relationship Id="rId8" Type="${R}/comments" Target="../comments/comment1.xml"/>`,
      presRels: `<Relationship Id="rId8" Type="${R}/commentAuthors" Target="commentAuthors.xml"/>`,
      extra: { 'ppt/comments/comment1.xml': legacy, 'ppt/commentAuthors.xml': legacyAuthors },
    });
    expect(legacyOnly.comments).toHaveLength(1);
    expect(legacyOnly.comments?.[0]).toMatchObject({ author: 'Old Author', text: 'Legacy note', xPt: 10, yPt: 20 });

    const both = slideOf({
      slideRels:
        `<Relationship Id="rId8" Type="${R}/comments" Target="../comments/comment1.xml"/>` +
        `<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/modernComment_1.xml"/>`,
      presRels:
        `<Relationship Id="rId8" Type="${R}/commentAuthors" Target="commentAuthors.xml"/>` +
        `<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/authors" Target="authors.xml"/>`,
      extra: {
        'ppt/comments/comment1.xml': legacy,
        'ppt/commentAuthors.xml': legacyAuthors,
        'ppt/comments/modernComment_1.xml': modern,
        'ppt/authors.xml': authors,
      },
    });
    expect(both.comments?.map((c) => c.text)).toEqual(['First\nline two', 'Agreed', 'Anon']);
  });

  it('survives a malformed modern comments part', () => {
    const doc = parsePptx(
      makePptx({
        slideRels: `<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/modernComment_1.xml"/>`,
        extra: { 'ppt/comments/modernComment_1.xml': '<p188:cmLst' },
      }),
    ) as PresentationIR;
    expect(doc.slides[0]?.comments).toBeUndefined();
    expect(doc.diagnostics.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

const DOCX_THEME = THEME;

function makeDocx(body: string, opts: { settings?: string; extra?: Record<string, string>; styles?: string } = {}): Uint8Array {
  return zip({
    '[Content_Types].xml': `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body>${body}<w:sectPr/></w:body></w:document>`,
    'word/_rels/document.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/theme" Target="theme/theme1.xml"/><Relationship Id="rId2" Type="${R}/settings" Target="settings.xml"/><Relationship Id="rId3" Type="${R}/styles" Target="styles.xml"/></Relationships>`,
    'word/theme/theme1.xml': DOCX_THEME,
    'word/styles.xml': opts.styles ?? `<?xml version="1.0"?><w:styles xmlns:w="${W}"/>`,
    'word/settings.xml': `<?xml version="1.0"?><w:settings xmlns:w="${W}">${opts.settings ?? ''}</w:settings>`,
    ...(opts.extra ?? {}),
  });
}

function paragraphs(doc: FlowDocumentIR): BlockNode[] {
  return (doc.sections[0]?.blocks ?? []) as BlockNode[];
}

function inlineText(nodes: readonly InlineNode[]): string {
  return nodes
    .map((n) => {
      if (n.kind === 'text') return n.text;
      if (n.kind === 'field') return n.fallbackText;
      if ('children' in n && Array.isArray(n.children)) return inlineText(n.children as InlineNode[]);
      return '';
    })
    .join('');
}

function allText(doc: FlowDocumentIR): string {
  return paragraphs(doc)
    .map((b) => (b.kind === 'paragraph' ? inlineText(b.children) : ''))
    .join('|');
}

describe('wml.settings.clrSchemeAndDocVars', () => {
  const settingsRoot = (inner: string) => parseXml(`<w:settings xmlns:w="${W}">${inner}</w:settings>`, 's.xml');
  const theme = parseTheme(DOCX_THEME, 'theme1.xml');

  it('applyClrSchemeMapping remaps themeColor aliases per w:clrSchemeMapping', () => {
    const mapped = applyClrSchemeMapping(
      theme,
      settingsRoot(`<w:clrSchemeMapping w:bg1="dark1" w:t1="light1" w:bg2="dark2" w:t2="light2" w:accent1="accent2" w:accent2="accent1" w:accent3="accent3" w:accent4="accent4" w:accent5="accent5" w:accent6="accent6" w:hyperlink="followedHyperlink" w:followedHyperlink="hyperlink"/>`),
    );
    expect(mapped.colors.text1).toBe('EEEEEE');
    expect(mapped.colors.background1).toBe('111111');
    expect(mapped.colors.text2).toBe('DDDDDD');
    expect(mapped.colors.background2).toBe('222222');
    expect(mapped.colors.accent1).toBe('00FF00');
    expect(mapped.colors.accent2).toBe('FF0000');
    expect(mapped.colors.hyperlink).toBe('551A8B');
    expect(mapped.colors.followedHyperlink).toBe('0000EE');
    // Direct scheme-slot names are unaffected, and the input theme is not mutated.
    expect(mapped.colors.dk1).toBe('111111');
    expect(mapped.colors.lt1).toBe('EEEEEE');
    expect(theme.colors.text1).toBe('111111');
  });

  it('is the identity for the default mapping, absent mapping, and unknown values', () => {
    expect(applyClrSchemeMapping(theme, settingsRoot(`<w:clrSchemeMapping w:bg1="light1" w:t1="dark1"/>`))).toBe(theme);
    expect(applyClrSchemeMapping(theme, settingsRoot(''))).toBe(theme);
    expect(applyClrSchemeMapping(theme, undefined)).toBe(theme);
    expect(applyClrSchemeMapping(theme, settingsRoot(`<w:clrSchemeMapping w:t1="bogus"/>`))).toBe(theme);
  });

  it('parseDocVars reads name/val pairs case-insensitively and keeps the first duplicate', () => {
    const vars = parseDocVars(settingsRoot(`<w:docVars><w:docVar w:name="Client" w:val="ACME"/><w:docVar w:name="client" w:val="dup"/><w:docVar w:name="" w:val="x"/><w:docVar w:name="Empty"/></w:docVars>`));
    expect(vars.get('client')).toBe('ACME');
    expect(vars.get('empty')).toBe('');
    expect(vars.size).toBe(2);
    expect(parseDocVars(undefined).size).toBe(0);
  });

  it('a w:themeColor run follows the document clrSchemeMapping end to end', () => {
    const body = `<w:p><w:r><w:rPr><w:color w:val="000000" w:themeColor="text1"/></w:rPr><w:t>mapped</w:t></w:r></w:p>`;
    const colorOf = (doc: FlowDocumentIR): unknown => {
      const p = paragraphs(doc)[0];
      const t = p?.kind === 'paragraph' ? p.children.find((c) => c.kind === 'text') : undefined;
      return t?.kind === 'text' ? t.style.color : undefined;
    };
    const plain = parseDocx(makeDocx(body)) as FlowDocumentIR;
    const remapped = parseDocx(makeDocx(body, { settings: `<w:clrSchemeMapping w:bg1="dark1" w:t1="light1" w:bg2="dark2" w:t2="light2" w:accent1="accent1" w:accent2="accent2" w:accent3="accent3" w:accent4="accent4" w:accent5="accent5" w:accent6="accent6" w:hyperlink="hyperlink" w:followedHyperlink="followedHyperlink"/>` })) as FlowDocumentIR;
    expect(String(colorOf(plain)).toLowerCase()).toBe('#111111');
    expect(String(colorOf(remapped)).toLowerCase()).toBe('#eeeeee');
  });

  const field = (instr: string, cached = '') =>
    `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${cached === '' ? '' : `<w:r><w:t>${cached}</w:t></w:r>`}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`;

  it('DOCVARIABLE resolves from w:docVars, prefers cached text, and is case-insensitive', () => {
    const settings = `<w:docVars><w:docVar w:name="Client" w:val="ACME Corp"/><w:docVar w:name="two words" w:val="spaced"/></w:docVars>`;
    const doc = parseDocx(
      makeDocx(
        [
          field('DOCVARIABLE Client'),
          field('DOCVARIABLE client \\* Upper'),
          field('DOCVARIABLE "two words"'),
          field('DOCVARIABLE Client', 'cached value'),
          field('DOCVARIABLE Unknown'),
          `<w:p><w:fldSimple w:instr="DOCVARIABLE Client"/></w:p>`,
        ].join(''),
        { settings },
      ),
    ) as FlowDocumentIR;
    const texts = paragraphs(doc).map((b) => (b.kind === 'paragraph' ? inlineText(b.children) : ''));
    expect(texts[0]).toBe('ACME Corp');
    expect(texts[1]).toBe('ACME CORP');
    expect(texts[2]).toBe('spaced');
    expect(texts[3]).toBe('cached value');
    expect(texts[4]).toBe('');
    expect(texts[5]).toBe('ACME Corp');
  });

  it('docVars do not leak between documents', () => {
    const a = parseDocx(makeDocx(field('DOCVARIABLE v'), { settings: `<w:docVars><w:docVar w:name="v" w:val="A"/></w:docVars>` })) as FlowDocumentIR;
    const b = parseDocx(makeDocx(field('DOCVARIABLE v'))) as FlowDocumentIR;
    expect(allText(a)).toBe('A');
    expect(allText(b)).toBe('');
  });
});

describe('wml.sdt.placeholderAndMeta (showingPlcHdr)', () => {
  const sdt = (pr: string, content: string) =>
    `<w:p><w:sdt><w:sdtPr>${pr}</w:sdtPr><w:sdtContent><w:r><w:t>${content}</w:t></w:r></w:sdtContent></w:sdt></w:p>`;

  it('renders placeholder text for plain sdts with showingPlcHdr, alias, tag, placeholder, temporary and dataBinding', () => {
    const pr = `<w:alias w:val="Name"/><w:tag w:val="t"/><w:placeholder><w:docPart w:val="DefaultPlaceholder_1"/></w:placeholder><w:showingPlcHdr/><w:temporary/><w:dataBinding w:xpath="/a/b" w:storeItemID="{X}"/><w:text/>`;
    const doc = parseDocx(makeDocx(sdt(pr, 'Click here to enter text.'))) as FlowDocumentIR;
    expect(allText(doc)).toBe('Click here to enter text.');
    expect(doc.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('showingPlcHdr="0" and absence leave rendering unchanged', () => {
    const doc = parseDocx(makeDocx(sdt(`<w:showingPlcHdr w:val="0"/>`, 'Typed'))) as FlowDocumentIR;
    expect(allText(doc)).toBe('Typed');
  });

  it('a dropdown showing its placeholder does not report the placeholder as the selection', () => {
    const dd = (extra: string) =>
      sdt(`<w:dropDownList><w:listItem w:displayText="One" w:value="1"/></w:dropDownList>${extra}`, 'Choose an item.');
    const control = (doc: FlowDocumentIR) => {
      const p = paragraphs(doc)[0];
      const f = p?.kind === 'paragraph' ? p.children.find((c) => c.kind === 'field') : undefined;
      return f?.kind === 'field' ? f : undefined;
    };
    const placeholder = control(parseDocx(makeDocx(dd(`<w:showingPlcHdr/>`))) as FlowDocumentIR);
    expect(placeholder?.fallbackText).toBe('Choose an item.');
    expect(placeholder?.formControl?.kind).toBe('dropdown');
    expect(placeholder?.formControl?.selectedText).toBeUndefined();
    const selected = control(parseDocx(makeDocx(dd(''))) as FlowDocumentIR);
    expect(selected?.formControl?.selectedText).toBe('Choose an item.');
  });
});

describe('wml.control.activeXOcx', () => {
  const OCX = 'http://schemas.microsoft.com/office/2006/activeX';
  const activeX = `<?xml version="1.0"?><ax:ocx xmlns:ax="${OCX}" xmlns:r="${R}" ax:classid="{8BD21D40-EC42-11CE-9E0D-00AA006002F3}" ax:persistence="persistPropertyBag"><ax:ocxPr ax:name="Caption" ax:value="Run me"/></ax:ocx>`;
  const extra = {
    'word/activeX/activeX1.xml': activeX,
    'word/activeX/activeX1.bin': new Uint8Array([1, 2, 3, 4]),
    'word/_rels/document.xml.rels': `<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/theme" Target="theme/theme1.xml"/><Relationship Id="rId2" Type="${R}/settings" Target="settings.xml"/><Relationship Id="rId3" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/control" Target="activeX/activeX1.xml"/></Relationships>`,
  };

  it('skips w:control in a run with an info diagnostic and keeps surrounding text', () => {
    const body = `<w:p><w:r><w:t>before </w:t></w:r><w:r><w:control r:id="rId10" w:name="CommandButton1" w:shapeid="_x0000_i1025"/></w:r><w:r><w:t>after</w:t></w:r></w:p>`;
    const doc = parseDocx(makeDocx(body, { extra })) as FlowDocumentIR;
    expect(allText(doc)).toBe('before after');
    const diag = doc.diagnostics.filter((d) => d.code === 'ACTIVEX_CONTROL_IGNORED');
    expect(diag).toHaveLength(1);
    expect(diag[0]?.severity).toBe('info');
    expect(doc.diagnostics.some((d) => d.code === 'UNSUPPORTED_RUN_CHILD')).toBe(false);
    expect(Object.keys(doc.assets).some((k) => k.includes('activeX'))).toBe(false);
  });

  it('skips w:control nested in w:object without crashing, even when the relationship dangles', () => {
    const body = `<w:p><w:r><w:object><w:control r:id="rIdNope" w:name="CheckBox1" w:shapeid="_x0000_i1026"/></w:object></w:r><w:r><w:t>tail</w:t></w:r></w:p>`;
    const doc = parseDocx(makeDocx(body)) as FlowDocumentIR;
    expect(allText(doc)).toBe('tail');
    expect(doc.diagnostics.filter((d) => d.code === 'ACTIVEX_CONTROL_IGNORED')).toHaveLength(1);
  });

  it('never fails the load for a package containing malformed ActiveX parts', () => {
    const body = `<w:p><w:r><w:control r:id="rId10" w:name="X" w:shapeid="s"/></w:r></w:p>`;
    const doc = parseDocx(makeDocx(body, { extra: { ...extra, 'word/activeX/activeX1.xml': '<ax:ocx' } })) as FlowDocumentIR;
    expect(doc.kind).toBe('flow');
    expect(doc.diagnostics.some((d) => d.code === 'ACTIVEX_CONTROL_IGNORED')).toBe(true);
  });
});
