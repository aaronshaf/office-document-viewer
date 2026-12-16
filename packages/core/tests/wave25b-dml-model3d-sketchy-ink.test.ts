import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, type BlockNode, type FlowDocumentIR, type ImageNode, type InlineNode, type PresentationIR } from '../src/index.js';
import {
  DML_INK_EXT_NAMESPACES,
  INK_EFFECTS_TYPES,
  KNOWN_CTX_NODE_TYPES,
  KNOWN_SEMANTIC_TYPES,
  flattenCtxNodes,
  himetricToPt,
  parseExtendedBrushProperties,
  parseHimetricPoint,
  parseHimetricPoints,
  parseInkActions,
  parseInkContextTree,
} from '../src/formats/ooxml/inkExtensions.js';
import {
  DML_MODERN_EXT_NAMESPACES,
  MODEL3D_TRANSFORM_PIPELINE,
  looksLikeSvg,
  parseLineSketchStyleProps,
  parseModel3D,
  parsePositiveRatio,
  parseUniversalTimeOffsetMs,
  perturbSvgPathSketchy,
  resolveSvgBlipRef,
} from '../src/formats/ooxml/model3dAndSketchy.js';
import { parsePptx } from '../src/formats/pptx/index.js';
import { inkAlternateContentFallbackPics, pptxModel3DRasterRef, pptxPictureBlipCandidates } from '../src/formats/pptx/shapes.js';
import { NS } from '../src/xml/namespaces.js';
import { findDescendant, parseXml, type XmlElement } from '../src/xml/parser.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';

const DECL = `xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:mc="${MC}" xmlns:asvg="${NS.asvg}" xmlns:am3d="${NS.am3d}" xmlns:a3danim="${NS.a3danim}" xmlns:aanim="${NS.aanim}" xmlns:ask="${NS.asketch}" xmlns:msink="${NS.msink}" xmlns:iact="${NS.iact}" xmlns:inkml="${NS.inkml}" xmlns:emma="${NS.emma}"`;

const el = (inner: string): XmlElement => parseXml(`<root ${DECL}>${inner}</root>`, 't.xml').children.find((c): c is XmlElement => c.type === 'element')!;

// 1x1 PNG, minimal SVG
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const SVG = strToU8('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');

const GUID_A = '{11111111-2222-3333-4444-555555555555}';
const GUID_B = '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}';

// ---------------------------------------------------------------------------
// Synthetic DOCX / PPTX builders
// ---------------------------------------------------------------------------

interface MediaRel {
  readonly id: string;
  readonly target: string;
  readonly bytes?: Uint8Array;
  readonly external?: boolean;
}

function makeDocx(bodyXml: string, media: readonly MediaRel[]): Uint8Array {
  const rels = media
    .map((m) => `<Relationship Id="${m.id}" Type="${R}/image" Target="${m.target}"${m.external === true ? ' TargetMode="External"' : ''}/>`)
    .join('');
  const parts: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="svg" ContentType="image/svg+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/_rels/document.xml.rels': strToU8(`<Relationships xmlns="${REL}">${rels}</Relationships>`),
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}" xmlns:wps="${WPS}" xmlns:asvg="${NS.asvg}" xmlns:am3d="${NS.am3d}" xmlns:ask="${NS.asketch}" xmlns:a3danim="${NS.a3danim}" xmlns:aanim="${NS.aanim}"><w:body>${bodyXml}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`,
    ),
  };
  for (const m of media) if (m.bytes !== undefined) parts[`word/${m.target}`] = m.bytes;
  return zipSync(parts);
}

function docImages(doc: FlowDocumentIR): ImageNode[] {
  const out: ImageNode[] = [];
  const visitInline = (n: InlineNode): void => {
    if ((n as { kind: string }).kind === 'image') out.push(n as unknown as ImageNode);
  };
  const visitBlock = (b: BlockNode): void => {
    if (b.kind === 'paragraph') b.children.forEach(visitInline);
  };
  doc.sections.forEach((sec) => sec.blocks.forEach(visitBlock));
  return out;
}

function inlinePicture(blipInner: string, rid: string): string {
  return `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1270000" cy="1270000"/><wp:docPr id="1" name="Pic" descr="alt"/><a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:blipFill><a:blip r:embed="${rid}">${blipInner}</a:blip></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

const svgExt = (attrs: string): string => `<a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip ${attrs}/></a:ext></a:extLst>`;

function makePptx(slideXml: string, media: readonly MediaRel[] = []): Uint8Array {
  const slideRels = media.map((m) => `<Relationship Id="${m.id}" Type="${R}/image" Target="../media/${m.target}"/>`).join('');
  const parts: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="svg" ContentType="image/svg+xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`),
    'ppt/presentation.xml': strToU8(`<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`),
    'ppt/_rels/presentation.xml.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`),
    'ppt/slides/slide1.xml': strToU8(slideXml),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(`<Relationships xmlns="${REL}">${slideRels}</Relationships>`),
  };
  for (const m of media) if (m.bytes !== undefined) parts[`ppt/media/${m.target}`] = m.bytes;
  return zipSync(parts);
}

function slideXml(spTree: string): string {
  return `<?xml version="1.0"?><p:sld ${DECL}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${spTree}</p:spTree></p:cSld></p:sld>`;
}

function presentation(bytes: Uint8Array): PresentationIR {
  const doc = parsePptx(bytes);
  if (doc.kind !== 'presentation') throw new Error('expected presentation');
  return doc;
}

const sketchExt = (typeEl: string, seed: number): string =>
  `<a:extLst><a:ext uri="{C807C97D-BFC1-408E-A445-0C87EB9F89A2}"><ask:lineSketchStyleProps sd="${seed}"><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><ask:type>${typeEl}</ask:type></ask:lineSketchStyleProps></a:ext></a:extLst>`;

function sketchSlide(ext: string): Uint8Array {
  return makePptx(
    slideXml(
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2540000" cy="1270000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>${ext}</p:spPr></p:sp>`,
    ),
  );
}

function shapePath(bytes: Uint8Array): string {
  const c = presentation(bytes).slides[0]!.elements.find((e) => e.content.type === 'shape')!.content;
  if (c.type !== 'shape') throw new Error('not a shape');
  return c.svgPath;
}

// ===========================================================================
// MS-ODRAWXML Model3D / SVG / Sketchy (dml-model3d-svg-sketchy-extensions.json)
// ===========================================================================

describe('dml.modernExt.namespaces', () => {
  it('dml.modernExt.namespaces registers all 5 target namespaces under schemas.microsoft.com', () => {
    expect(DML_MODERN_EXT_NAMESPACES).toEqual({
      svg: 'http://schemas.microsoft.com/office/drawing/2016/SVG/main',
      model3d: 'http://schemas.microsoft.com/office/drawing/2017/model3d',
      animationModel3d: 'http://schemas.microsoft.com/office/drawing/2018/animation/model3d',
      animation: 'http://schemas.microsoft.com/office/drawing/2018/animation',
      sketchyShapes: 'http://schemas.microsoft.com/office/drawing/2018/sketchyshapes',
    });
    expect(Object.values(DML_MODERN_EXT_NAMESPACES)).toHaveLength(5);
  });
});

describe('dml.modernExt.svgBlipPackaging', () => {
  it('dml.modernExt.svgBlipPackaging resolves r:embed with the parent raster fallback', () => {
    const blip = el(`<a:blip r:embed="rIdPng">${svgExt('r:embed="rIdSvg"')}</a:blip>`);
    expect(resolveSvgBlipRef(blip)).toEqual({ relId: 'rIdSvg', isExternal: false, isSvg: true, fallbackRelId: 'rIdPng', fallbackIsExternal: false });
  });

  it('resolves r:link as an external SVG and ignores blips without svgBlip', () => {
    const linked = el(`<a:blip r:embed="rIdPng">${svgExt('r:link="rIdLink"')}</a:blip>`);
    expect(resolveSvgBlipRef(linked)).toMatchObject({ relId: 'rIdLink', isExternal: true, isSvg: true, fallbackRelId: 'rIdPng' });
    expect(resolveSvgBlipRef(el('<a:blip r:embed="rIdPng"/>'))).toBeUndefined();
    expect(resolveSvgBlipRef(undefined)).toBeUndefined();
    expect(looksLikeSvg(SVG)).toBe(true);
    expect(looksLikeSvg(PNG)).toBe(false);
  });

  it('DOCX prefers the SVG part over the parent PNG', () => {
    const doc = parseDocument(
      makeDocx(inlinePicture(svgExt('r:embed="rId2"'), 'rId1'), [
        { id: 'rId1', target: 'media/image1.png', bytes: PNG },
        { id: 'rId2', target: 'media/image1.svg', bytes: SVG },
      ]),
    ) as FlowDocumentIR;
    const [img] = docImages(doc);
    expect(img).toBeDefined();
    expect(doc.assets[img!.assetId]?.mimeType).toBe('image/svg+xml');
  });

  it('DOCX falls back to the PNG when the SVG part is missing, undecodable or an external link', () => {
    const png = { id: 'rId1', target: 'media/image1.png', bytes: PNG };
    const cases: [string, MediaRel[]][] = [
      ['missing part', [png, { id: 'rId2', target: 'media/gone.svg' }]],
      ['undecodable svg', [png, { id: 'rId2', target: 'media/bad.svg', bytes: Uint8Array.from([1, 2, 3, 4]) }]],
      ['external link', [png, { id: 'rId2', target: 'https://example.com/a.svg', external: true }]],
    ];
    for (const [label, media] of cases) {
      const doc = parseDocument(makeDocx(inlinePicture(svgExt('r:embed="rId2"'), 'rId1'), media)) as FlowDocumentIR;
      const [img] = docImages(doc);
      expect(img, label).toBeDefined();
      expect(doc.assets[img!.assetId]?.mimeType, label).toBe('image/png');
    }
    const linked = parseDocument(
      makeDocx(inlinePicture(svgExt('r:link="rId2"'), 'rId1'), [png, { id: 'rId2', target: 'https://example.com/a.svg', external: true }]),
    ) as FlowDocumentIR;
    expect(linked.assets[docImages(linked)[0]!.assetId]?.mimeType).toBe('image/png');
  });

  it('PPTX picture blip candidates list SVG first, then the parent raster', () => {
    const blip = el(`<a:blip r:embed="rIdPng">${svgExt('r:embed="rIdSvg"')}</a:blip>`);
    expect(pptxPictureBlipCandidates(blip)).toEqual([
      { relId: 'rIdSvg', isExternal: false, isSvg: true },
      { relId: 'rIdPng', isExternal: false, isSvg: false },
    ]);
    expect(pptxPictureBlipCandidates(el('<a:blip r:embed="only"/>'))).toEqual([{ relId: 'only', isExternal: false, isSvg: false }]);
    expect(pptxPictureBlipCandidates(undefined)).toEqual([]);
  });
});

const MODEL3D_XML = `
<am3d:model3d r:embed="rId9">
  <am3d:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="1270000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></am3d:spPr>
  <am3d:camera>
    <am3d:pos x="10" y="20" z="30"/><am3d:up dx="0" dy="1" dz="0"/><am3d:lookAt x="1" y="2" z="3"/>
    <am3d:perspective fov="2700000"/>
  </am3d:camera>
  <am3d:trans>
    <am3d:meterPerModelUnit n="1" d="100"/>
    <am3d:preTrans dx="1" dy="2" dz="3"/>
    <am3d:scale><am3d:sx n="2" d="1"/><am3d:sy n="3" d="2"/><am3d:sz n="1" d="1"/></am3d:scale>
    <am3d:rot ax="5400000" ay="0" az="-1800000"/>
    <am3d:postTrans dx="4" dy="5" dz="6"/>
  </am3d:trans>
  <am3d:objViewport viewportSz="914400"/>
  <am3d:attrSrcUrl r:id="rIdAttr"/>
  <am3d:raster rName="Office3DEngine" rVer="16.0.0"><a:blip r:embed="rId8"/></am3d:raster>
  <am3d:ambientLight><am3d:clr><a:srgbClr val="FFFFFF"/></am3d:clr><am3d:illuminance n="500" d="1"/></am3d:ambientLight>
  <am3d:dirLight angularRad="2700000"><am3d:clr><a:srgbClr val="FFEEDD"/></am3d:clr><am3d:illuminance n="1000" d="1"/><am3d:pos x="9" y="9" z="9"/><am3d:lookAt x="0" y="0" z="0"/></am3d:dirLight>
  <am3d:ptLight rad="5000"><am3d:clr><a:srgbClr val="00FF00"/></am3d:clr><am3d:intensity n="80" d="1"/><am3d:pos x="1" y="1" z="1"/></am3d:ptLight>
  <am3d:spotLight rad="7000" spotAng="3600000" enabled="0"><am3d:clr><a:srgbClr val="0000FF"/></am3d:clr><am3d:intensity n="9" d="2"/><am3d:pos x="2" y="2" z="2"/><am3d:lookAt x="3" y="3" z="3"/></am3d:spotLight>
  <am3d:unkLight/>
  <am3d:extLst><a:ext uri="{x}">
    <a3danim:embedAnim animId="2"><aanim:animPr length="2s" count="indefinite" offset="500" name="spin" st="1s" end="500ms" auto="0"/></a3danim:embedAnim>
    <a3danim:posterFrame animId="2" frame="25000"/>
  </a:ext></am3d:extLst>
</am3d:model3d>`;

describe('dml.modernExt.model3dContainer', () => {
  it('dml.modernExt.model3dContainer parses embed/link blob, spPr, viewport, attrSrcUrl and lights', () => {
    const m = parseModel3D(el(MODEL3D_XML));
    expect(m.blob).toEqual({ relId: 'rId9', isExternal: false });
    expect(m.spPr?.localName).toBe('spPr');
    expect(m.viewport).toEqual({ mode: 'object', viewportSzEmu: 914400 });
    expect(m.attrSrcUrlRelId).toBe('rIdAttr');
    expect(m.lights.map((l) => l.kind)).toEqual(['directional', 'point', 'spot', 'unknown']);
    const linked = parseModel3D(el('<am3d:model3d r:link="rIdL"><am3d:winViewport/></am3d:model3d>'));
    expect(linked.blob).toEqual({ relId: 'rIdL', isExternal: true });
    expect(linked.viewport).toEqual({ mode: 'window' });
  });
});

describe('dml.modernExt.model3dRasterFallback', () => {
  it('dml.modernExt.model3dRasterFallback reads rName/rVer and the child blip', () => {
    const m = parseModel3D(el(MODEL3D_XML));
    expect(m.raster).toEqual({ rName: 'Office3DEngine', rVer: '16.0.0', blip: { relId: 'rId8', isExternal: false } });
    expect(pptxModel3DRasterRef(el(`<p:graphicFrame><a:graphic><a:graphicData uri="x">${MODEL3D_XML}</a:graphicData></a:graphic></p:graphicFrame>`))).toEqual({
      relId: 'rId8',
      isExternal: false,
    });
    expect(pptxModel3DRasterRef(el('<p:graphicFrame/>'))).toBeUndefined();
  });

  it('DOCX draws the raster fallback of a w:drawing am3d:model3d', () => {
    const body = `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1270000" cy="1270000"/><wp:docPr id="1" name="Model" descr="3D model"/><a:graphic><a:graphicData uri="${NS.am3d}">${MODEL3D_XML}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
    const doc = parseDocument(
      makeDocx(body, [
        { id: 'rId9', target: 'media/model.glb', bytes: Uint8Array.from([0x67, 0x6c, 0x54, 0x46]) },
        { id: 'rId8', target: 'media/raster.png', bytes: PNG },
      ]),
    ) as FlowDocumentIR;
    const [img] = docImages(doc);
    expect(img).toBeDefined();
    expect(img!.alt).toBe('3D model');
    expect(doc.assets[img!.assetId]?.mimeType).toBe('image/png');
    expect(doc.assets[img!.assetId]?.fileName).toBe('raster.png');
  });
});

describe('dml.modernExt.model3dCamera', () => {
  it('dml.modernExt.model3dCamera parses pos/up/lookAt and perspective vs orthographic projection', () => {
    const cam = parseModel3D(el(MODEL3D_XML)).camera!;
    expect(cam.pos).toEqual({ x: 10, y: 20, z: 30 });
    expect(cam.up).toEqual({ dx: 0, dy: 1, dz: 0 });
    expect(cam.lookAt).toEqual({ x: 1, y: 2, z: 3 });
    expect(cam.projection).toEqual({ kind: 'perspective', fovDeg: 45 });
    const ortho = parseModel3D(el('<am3d:model3d><am3d:camera><am3d:orthographic><am3d:sz n="3" d="2"/></am3d:orthographic></am3d:camera></am3d:model3d>')).camera!;
    expect(ortho.projection).toEqual({ kind: 'orthographic', sz: 1.5 });
  });

  it('rejects perspective fov outside (0, 180)', () => {
    const fov = (raw: string) => parseModel3D(el(`<am3d:model3d><am3d:camera><am3d:perspective fov="${raw}"/></am3d:camera></am3d:model3d>`)).camera?.projection;
    expect(fov('0')).toBeUndefined();
    expect(fov('10800000')).toBeUndefined(); // exactly 180 deg
    expect(fov('-60000')).toBeUndefined();
    expect(fov('abc')).toBeUndefined();
    expect(fov('10799999')).toEqual({ kind: 'perspective', fovDeg: 10799999 / 60000 });
    expect(fov('1')).toMatchObject({ kind: 'perspective' });
  });
});

describe('dml.modernExt.model3dTransformOrder', () => {
  it('dml.modernExt.model3dTransformOrder exposes the exact preTrans → scale → rot → postTrans pipeline', () => {
    const t = parseModel3D(el(MODEL3D_XML)).trans!;
    expect(t.pipeline).toEqual(['preTrans', 'scale', 'rot', 'postTrans']);
    expect(MODEL3D_TRANSFORM_PIPELINE).toEqual(['preTrans', 'scale', 'rot', 'postTrans']);
    expect(t.meterPerModelUnit).toBeCloseTo(0.01);
    expect(t.preTrans).toEqual({ dx: 1, dy: 2, dz: 3 });
    expect(t.scale).toEqual({ sx: 2, sy: 1.5, sz: 1 });
    expect(t.rotDeg).toEqual({ ax: 90, ay: 0, az: -30 });
    expect(t.postTrans).toEqual({ dx: 4, dy: 5, dz: 6 });
  });

  it('defaults an empty trans to identity', () => {
    const t = parseModel3D(el('<am3d:model3d><am3d:trans/></am3d:model3d>')).trans!;
    expect(t.scale).toEqual({ sx: 1, sy: 1, sz: 1 });
    expect(t.rotDeg).toEqual({ ax: 0, ay: 0, az: 0 });
    expect(t.meterPerModelUnit).toBeUndefined();
  });
});

describe('dml.modernExt.model3dPositiveRatio', () => {
  it('dml.modernExt.model3dPositiveRatio evaluates n / d and rejects untrusted values', () => {
    const r = (a: string): number | undefined => parsePositiveRatio(el(`<am3d:x ${a}/>`));
    expect(r('n="3" d="4"')).toBe(0.75);
    expect(r('n="0" d="5"')).toBe(0);
    expect(r('n="1" d="0"')).toBeUndefined();
    expect(r('n="-1" d="2"')).toBeUndefined();
    expect(r('n="1" d="-2"')).toBeUndefined();
    expect(r('n="x" d="2"')).toBeUndefined();
    expect(r('n="1"')).toBeUndefined();
    expect(parsePositiveRatio(undefined)).toBeUndefined();
  });
});

describe('dml.modernExt.model3dViewportModes', () => {
  it('dml.modernExt.model3dViewportModes distinguishes objViewport (default) from winViewport', () => {
    expect(parseModel3D(el('<am3d:model3d><am3d:objViewport viewportSz="100"/></am3d:model3d>')).viewport).toEqual({ mode: 'object', viewportSzEmu: 100 });
    expect(parseModel3D(el('<am3d:model3d><am3d:winViewport/></am3d:model3d>')).viewport).toEqual({ mode: 'window' });
    expect(parseModel3D(el('<am3d:model3d/>')).viewport).toEqual({ mode: 'object' });
    expect(parseModel3D(el('<am3d:model3d><am3d:objViewport viewportSz="-1"/></am3d:model3d>')).viewport).toEqual({ mode: 'object' });
  });
});

describe('dml.modernExt.model3dAmbientAndDirLight', () => {
  it('dml.modernExt.model3dAmbientAndDirLight defaults enabled=true, ignores dirLight/pos and validates angularRad', () => {
    const m = parseModel3D(el(MODEL3D_XML));
    expect(m.ambientLight).toMatchObject({ kind: 'ambient', enabled: true, illuminance: 500, color: { model: 'srgbClr', val: 'FFFFFF' } });
    const dir = m.lights[0]!;
    expect(dir).toMatchObject({ kind: 'directional', enabled: true, angularRad: 2700000, angularDeg: 45, illuminance: 1000, lookAt: { x: 0, y: 0, z: 0 } });
    // pos is UI placement only: surfaced as `uiPos`, never as a shading direction
    expect(dir).toHaveProperty('uiPos', { x: 9, y: 9, z: 9 });
    expect(dir).not.toHaveProperty('pos');
    const ang = (v: string) => parseModel3D(el(`<am3d:model3d><am3d:dirLight angularRad="${v}"/></am3d:model3d>`)).lights[0];
    expect((ang('0') as { angularRad?: number }).angularRad).toBe(0);
    expect((ang('5400000') as { angularRad?: number }).angularRad).toBe(5400000);
    expect((ang('5400001') as { angularRad?: number }).angularRad).toBeUndefined();
    expect((ang('-1') as { angularRad?: number }).angularRad).toBeUndefined();
    expect(parseModel3D(el('<am3d:model3d><am3d:ambientLight enabled="false"/></am3d:model3d>')).ambientLight?.enabled).toBe(false);
  });
});

describe('dml.modernExt.model3dPointSpotUnknownLights', () => {
  it('dml.modernExt.model3dPointSpotUnknownLights parses point, spot and tolerates unkLight', () => {
    const [, pt, spot, unk] = parseModel3D(el(MODEL3D_XML)).lights;
    expect(pt).toEqual({ kind: 'point', enabled: true, color: { model: 'srgbClr', val: '00FF00' }, intensity: 80, radEmu: 5000, pos: { x: 1, y: 1, z: 1 } });
    expect(spot).toMatchObject({ kind: 'spot', enabled: false, radEmu: 7000, spotAngDeg: 60, intensity: 4.5, pos: { x: 2, y: 2, z: 2 }, lookAt: { x: 3, y: 3, z: 3 } });
    expect(unk).toEqual({ kind: 'unknown' });
  });
});

describe('dml.modernExt.model3dEmbeddedAnim', () => {
  it('dml.modernExt.model3dEmbeddedAnim reads 0-based animId and animPr', () => {
    const [anim] = parseModel3D(el(MODEL3D_XML)).embedAnims;
    expect(anim?.animId).toBe(2);
    expect(anim?.animPr).toMatchObject({ lengthMs: 2000, count: 'indefinite', offsetMs: 500, name: 'spin', auto: false });
    expect(parseModel3D(el('<am3d:model3d><am3d:extLst><a:ext><a3danim:embedAnim animId="x"/></a:ext></am3d:extLst></am3d:model3d>')).embedAnims).toEqual([]);
    expect(parseModel3D(el('<am3d:model3d><am3d:extLst><a:ext><a3danim:embedAnim animId="0"/></a:ext></am3d:extLst></am3d:model3d>')).embedAnims[0]).toEqual({ animId: 0 });
  });
});

describe('dml.modernExt.model3dPosterFrame', () => {
  it('dml.modernExt.model3dPosterFrame reads animId and frame in 1/1000th percent (default 0)', () => {
    expect(parseModel3D(el(MODEL3D_XML)).posterFrame).toEqual({ animId: 2, frame: 25000, percent: 25 });
    const dflt = parseModel3D(el('<am3d:model3d><am3d:extLst><a:ext><a3danim:posterFrame animId="1"/></a:ext></am3d:extLst></am3d:model3d>'));
    expect(dflt.posterFrame).toEqual({ animId: 1, frame: 0, percent: 0 });
    const bad = parseModel3D(el('<am3d:model3d><am3d:extLst><a:ext><a3danim:posterFrame animId="1" frame="999999"/></a:ext></am3d:extLst></am3d:model3d>'));
    expect(bad.posterFrame?.frame).toBe(0);
  });
});

describe('dml.modernExt.animPrTimingAndLoop', () => {
  const animPr = (attrs: string) => parseModel3D(el(`<am3d:model3d><am3d:extLst><a:ext><a3danim:embedAnim animId="0"><aanim:animPr ${attrs}/></a3danim:embedAnim></a:ext></am3d:extLst></am3d:model3d>`)).embedAnims[0]!.animPr!;

  it('dml.modernExt.animPrTimingAndLoop applies defaults count=1, auto=true, offset=0, name=""', () => {
    expect(animPr('length="1s"')).toMatchObject({ lengthMs: 1000, count: 1, auto: true, offsetMs: 0, name: '', isStatic: false, stMs: 0, endMs: 0, reversed: false });
  });

  it('handles count 0 (static), indefinite and numeric counts', () => {
    expect(animPr('length="1s" count="0"')).toMatchObject({ count: 0, isStatic: true });
    expect(animPr('length="1s" count="indefinite"').count).toBe('indefinite');
    expect(animPr('length="1s" count="4"').count).toBe(4);
    expect(animPr('length="1s" count="-3"').count).toBe(1);
    expect(animPr('count="2"').lengthMs).toBeUndefined();
  });
});

describe('dml.modernExt.animPrTrimAndReverse', () => {
  it('dml.modernExt.animPrTrimAndReverse computes reversed when st > end', () => {
    const animPr = (attrs: string) => parseModel3D(el(`<am3d:model3d><am3d:extLst><a:ext><a3danim:embedAnim animId="0"><aanim:animPr length="9s" ${attrs}/></a3danim:embedAnim></a:ext></am3d:extLst></am3d:model3d>`)).embedAnims[0]!.animPr!;
    expect(animPr('st="2s" end="1s"')).toMatchObject({ stMs: 2000, endMs: 1000, reversed: true });
    expect(animPr('st="1s" end="2s"').reversed).toBe(false);
    expect(animPr('st="1000" end="1s"').reversed).toBe(false);
  });

  it('dml.modernExt.animPrTrimAndReverse parses ST_UniversalTimeOffset units (default ms)', () => {
    expect(parseUniversalTimeOffsetMs('1500')).toBe(1500);
    expect(parseUniversalTimeOffsetMs('1.5s')).toBe(1500);
    expect(parseUniversalTimeOffsetMs('2h')).toBe(7_200_000);
    expect(parseUniversalTimeOffsetMs('3min')).toBe(180_000);
    expect(parseUniversalTimeOffsetMs('250ms')).toBe(250);
    expect(parseUniversalTimeOffsetMs('500µs')).toBeCloseTo(0.5);
    expect(parseUniversalTimeOffsetMs('2000000ns')).toBeCloseTo(2);
    expect(parseUniversalTimeOffsetMs('0')).toBe(0);
    for (const bad of ['', '-1s', '1.s', '.5s', '1e3', '5 fortnights', '1S', 'abc', '1 s']) expect(parseUniversalTimeOffsetMs(bad), bad).toBeUndefined();
    expect(parseUniversalTimeOffsetMs(undefined)).toBeUndefined();
  });
});

describe('dml.modernExt.sketchyLineStyleProps', () => {
  it('dml.modernExt.sketchyLineStyleProps reads prstGeom/custGeom, type and seed child or @sd', () => {
    const props = parseLineSketchStyleProps(
      el(`<ask:lineSketchStyleProps sd="42"><a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom><ask:type><ask:lineSketchCurved/></ask:type></ask:lineSketchStyleProps>`),
    )!;
    expect(props.prstGeom?.localName).toBe('prstGeom');
    expect(props.sketchType).toBe('lineSketchCurved');
    expect(props.seed).toBe(42);
    const cust = parseLineSketchStyleProps(el('<ask:lineSketchStyleProps><a:custGeom><a:pathLst/></a:custGeom><ask:seed val="7"/></ask:lineSketchStyleProps>'))!;
    expect(cust.custGeom?.localName).toBe('custGeom');
    expect(cust.seed).toBe(7);
    expect(parseLineSketchStyleProps(undefined)).toBeUndefined();
  });
});

describe('dml.modernExt.sketchyLineTypes', () => {
  it('dml.modernExt.sketchyLineTypes maps the four types; omitted or unknown type is lineSketchNone', () => {
    const type = (inner: string) => parseLineSketchStyleProps(el(`<ask:lineSketchStyleProps>${inner}</ask:lineSketchStyleProps>`))!.sketchType;
    expect(type('<ask:type><ask:lineSketchNone/></ask:type>')).toBe('lineSketchNone');
    expect(type('<ask:type><ask:lineSketchCurved/></ask:type>')).toBe('lineSketchCurved');
    expect(type('<ask:type><ask:lineSketchFreehand/></ask:type>')).toBe('lineSketchFreehand');
    expect(type('<ask:type><ask:lineSketchScribble/></ask:type>')).toBe('lineSketchScribble');
    expect(type('')).toBe('lineSketchNone');
    expect(type('<ask:type/>')).toBe('lineSketchNone');
    expect(type('<ask:type><ask:lineSketchFutureThing/></ask:type>')).toBe('lineSketchNone');
  });

  it('perturbSvgPathSketchy: none is identity; the other three change the path in different ways', () => {
    const d = 'M 0 0 L 100 0 L 100 50 L 0 50 Z';
    expect(perturbSvgPathSketchy(d, 'lineSketchNone', 5)).toBe(d);
    expect(perturbSvgPathSketchy(d, 'somethingElse', 5)).toBe(d);
    expect(perturbSvgPathSketchy('not a path', 'lineSketchScribble', 5)).toBe('not a path');
    const curved = perturbSvgPathSketchy(d, 'lineSketchCurved', 5);
    const free = perturbSvgPathSketchy(d, 'lineSketchFreehand', 5);
    const scribble = perturbSvgPathSketchy(d, 'lineSketchScribble', 5);
    expect(curved).toContain('Q');
    expect(curved.match(/Q/g)).toHaveLength(4); // all four edges incl. the Z-closing edge are bowed
    expect(free).not.toBe(d);
    expect(free).not.toContain('Q');
    expect(new Set([curved, free, scribble]).size).toBe(3);
    // scribble oscillates more (more vertices) and deviates farther than freehand
    expect(scribble.match(/L/g)!.length).toBeGreaterThan(free.match(/L/g)!.length);
    const maxDev = (path: string): number => {
      let dev = 0;
      for (const m of path.matchAll(/L (-?[\d.]+) (-?[\d.]+)/g)) {
        const x = Number(m[1]);
        const y = Number(m[2]);
        // distance to the rectangle outline 0..100 × 0..50
        const dx = Math.min(Math.abs(x), Math.abs(x - 100));
        const dy = Math.min(Math.abs(y), Math.abs(y - 50));
        const onH = x >= -0.01 && x <= 100.01 ? dy : Infinity;
        const onV = y >= -0.01 && y <= 50.01 ? dx : Infinity;
        dev = Math.max(dev, Math.min(onH, onV));
      }
      return dev;
    };
    expect(maxDev(scribble)).toBeGreaterThan(maxDev(free));
  });

  it('keeps sub-path endpoints exact, closes shapes, and flattens curves / arcs', () => {
    const out = perturbSvgPathSketchy('M 10 10 C 30 0 60 0 80 10 Q 90 30 80 50 A 10 10 0 0 1 60 50 H 20 V 20 Z', 'lineSketchFreehand', 9);
    expect(out.startsWith('M 10 10')).toBe(true);
    expect(out).toContain('L 80 10');
    expect(out).toContain('A 10 10 0 0 1 60 50');
    expect(out.trim().endsWith('Z')).toBe(true);
    expect(out).not.toMatch(/NaN|Infinity/);
  });
});

describe('dml.modernExt.sketchySeedDeterminism', () => {
  it('dml.modernExt.sketchySeedDeterminism identical inputs → byte-identical output; different seeds differ', () => {
    const d = 'M 0 0 L 200 0 L 200 100 L 0 100 Z';
    for (const type of ['lineSketchCurved', 'lineSketchFreehand', 'lineSketchScribble'] as const) {
      const a = perturbSvgPathSketchy(d, type, 1219033472);
      const b = perturbSvgPathSketchy(d, type, 1219033472);
      expect(a).toBe(b);
      expect(perturbSvgPathSketchy(d, type, 1219033473)).not.toBe(a);
    }
    // the sketch type participates in the PRNG key: freehand != scribble under the same seed
    expect(perturbSvgPathSketchy(d, 'lineSketchFreehand', 3)).not.toBe(perturbSvgPathSketchy(d, 'lineSketchScribble', 3));
  });

  it('PPTX: a sketchy p:sp is perturbed deterministically; seeds and `none` behave', () => {
    const plain = shapePath(sketchSlide(''));
    const none = shapePath(sketchSlide(sketchExt('<ask:lineSketchNone/>', 5)));
    expect(none).toBe(plain);
    const a1 = shapePath(sketchSlide(sketchExt('<ask:lineSketchFreehand/>', 5)));
    const a2 = shapePath(sketchSlide(sketchExt('<ask:lineSketchFreehand/>', 5)));
    const b = shapePath(sketchSlide(sketchExt('<ask:lineSketchFreehand/>', 6)));
    expect(a1).toBe(a2);
    expect(a1).not.toBe(plain);
    expect(b).not.toBe(a1);
    expect(shapePath(sketchSlide(sketchExt('<ask:lineSketchCurved/>', 5)))).toContain('Q');
  });

  it('DOCX: an anchored wps:wsp with lineSketchStyleProps gets a deterministic hand-drawn path', () => {
    const wsp = (ext: string): string =>
      `<w:p><w:r><w:drawing><wp:anchor behindDoc="1"><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:extent cx="2540000" cy="1270000"/><wp:wrapNone/><wp:docPr id="1" name="Shape"/><a:graphic><a:graphicData uri="${WPS}"><wps:wsp><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2540000" cy="1270000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>${ext}</wps:spPr><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`;
    const svgOf = (ext: string): string => {
      const doc = parseDocument(makeDocx(wsp(ext), [])) as FlowDocumentIR;
      const img = docImages(doc)[0];
      expect(img).toBeDefined();
      return new TextDecoder().decode(doc.assets[img!.assetId]!.bytes);
    };
    const plain = svgOf('');
    const sketchy1 = svgOf(sketchExt('<ask:lineSketchScribble/>', 77));
    const sketchy2 = svgOf(sketchExt('<ask:lineSketchScribble/>', 77));
    expect(plain).toContain('<path d="');
    expect(sketchy1).toBe(sketchy2);
    expect(sketchy1).not.toBe(plain);
    expect(svgOf(sketchExt('<ask:lineSketchScribble/>', 78))).not.toBe(sketchy1);
    expect(svgOf(sketchExt('<ask:lineSketchNone/>', 77))).toBe(plain);
  });
});

describe('dml.modernExt.viewerChecklist', () => {
  it('dml.modernExt.viewerChecklist ties svgBlip fallback, model3d raster, validation, animation and sketch determinism together', () => {
    // svgBlip + raster fallback
    expect(resolveSvgBlipRef(el(`<a:blip r:embed="p">${svgExt('r:embed="s"')}</a:blip>`))?.fallbackRelId).toBe('p');
    // model3d raster
    expect(parseModel3D(el(MODEL3D_XML)).raster?.blip?.relId).toBe('rId8');
    // validation
    expect(parsePositiveRatio(el('<am3d:x n="1" d="0"/>'))).toBeUndefined();
    // animation
    const a = parseModel3D(el(MODEL3D_XML)).embedAnims[0]!.animPr!;
    expect(a.reversed).toBe(true);
    expect(parseModel3D(el(MODEL3D_XML)).posterFrame?.percent).toBe(25);
    // sketch determinism
    expect(perturbSvgPathSketchy('M 0 0 L 9 9', 'lineSketchFreehand', 1)).toBe(perturbSvgPathSketchy('M 0 0 L 9 9', 'lineSketchFreehand', 1));
  });
});

// ===========================================================================
// MS-ODRAWXML Ink / InkAction / Extended Brushes (dml-ink-extensions-and-actions.json)
// ===========================================================================

describe('dml.inkExt.namespaces', () => {
  it('dml.inkExt.namespaces maps msink, iact and ink2016', () => {
    expect(DML_INK_EXT_NAMESPACES).toEqual({
      msink: 'http://schemas.microsoft.com/ink/2010/main',
      iact: 'http://schemas.microsoft.com/office/powerpoint/2014/inkAction',
      ink2016: 'http://schemas.microsoft.com/office/drawing/2016/ink',
    });
  });
});

const INK_XML = `
<inkml:ink>
  <inkml:traceGroup xml:id="tg0">
    <inkml:annotationXML><emma:emma><emma:interpretation id="i0">
      <msink:context type="writingRegion" id="${GUID_A}" rotatedBoundingBox="0,0 1000,0 1000,500 0,500" semanticType="underline" alignmentLevel="4"/>
    </emma:interpretation></emma:emma></inkml:annotationXML>
    <inkml:traceGroup xml:id="tg1">
      <inkml:annotationXML><emma:interpretation>
        <msink:context type="paragraph" alignmentLevel="2" contentType="3"/>
      </emma:interpretation></inkml:annotationXML>
      <inkml:traceGroup xml:id="tg2">
        <inkml:annotationXML><emma:interpretation>
          <msink:context type="line" ascender="0,10" baseline="5,-5 6,-6" mathML="ignored"/>
        </emma:interpretation></inkml:annotationXML>
        <inkml:traceGroup xml:id="tg3">
          <inkml:annotationXML><emma:interpretation>
            <msink:context type="inkWord" id="${GUID_B}">
              <msink:property type="${GUID_A}">0aFf 10</msink:property>
              <msink:property type="${GUID_B}">ZZ</msink:property>
              <msink:sourceLink direction="to" ref="${GUID_A}"/>
              <msink:destinationLink direction="from" ref="42"/>
              <msink:destinationLink direction="with" ref="garbage"/>
            </msink:context>
          </emma:interpretation></inkml:annotationXML>
        </inkml:traceGroup>
      </inkml:traceGroup>
    </inkml:traceGroup>
  </inkml:traceGroup>
  <inkml:traceGroup xml:id="drawings">
    <inkml:annotationXML><emma:interpretation>
      <msink:context type="nonInkDrawing" shapeName="Ellipse" rotationAngle="-90" centroid="100,200" hotPoints="1,2 3,4" shapeGeometry="0,0 10,0" semanticType="77" customRecognizerId="${GUID_A}" paragraph="x"/>
      <msink:context type="mixedDrawing" shapeGeometry="9,9" semanticType="callout"/>
      <msink:context type="mathEquation" mathML="&lt;math/&gt;" mathSymbol="x"/>
      <msink:context type="mathStruct" mathStruct="frac"/>
      <msink:context type="mathSymbol" mathSymbol="alpha" mathML="no"/>
      <msink:context type="customRecognizer" customRecognizerId="${GUID_B}" alignmentLevel="9"/>
      <msink:context type="${GUID_B}"/>
      <msink:context type="notAType"/>
      <msink:context/>
    </emma:interpretation></inkml:annotationXML>
  </inkml:traceGroup>
</inkml:ink>`;

describe('dml.inkExt.contentPartPackaging', () => {
  it('dml.inkExt.contentPartPackaging walks traceGroup → annotationXML → emma:interpretation → msink:context', () => {
    const tree = parseInkContextTree(el(INK_XML));
    expect(tree.traceGroups).toHaveLength(2);
    const region = tree.traceGroups[0]!;
    expect(region.id).toBe('tg0');
    expect(region.contexts.map((c) => c.type)).toEqual(['writingRegion']);
    expect(region.children[0]!.children[0]!.children[0]!.contexts[0]!.type).toBe('inkWord');
    expect(flattenCtxNodes(tree).map((c) => c.type)).toEqual([
      'writingRegion',
      'paragraph',
      'line',
      'inkWord',
      'nonInkDrawing',
      'mixedDrawing',
      'mathEquation',
      'mathStruct',
      'mathSymbol',
      'customRecognizer',
      GUID_B,
    ]);
    // a lone traceGroup root is accepted too
    expect(parseInkContextTree(el('<inkml:traceGroup/>')).traceGroups).toEqual([{ contexts: [], children: [] }]);
  });

  it('PPTX: mc:AlternateContent with p:contentPart falls back to mc:Fallback p:pic', () => {
    const xml = slideXml(`
      <mc:AlternateContent>
        <mc:Choice Requires="p14"><p:contentPart r:id="rIdInk"/></mc:Choice>
        <mc:Fallback><p:pic><p:nvPicPr><p:cNvPr id="9" name="ink"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId5"/></p:blipFill><p:spPr/></p:pic></mc:Fallback>
      </mc:AlternateContent>
      <mc:AlternateContent>
        <mc:Choice Requires="iact"><iact:actions lengthUnit="cm" timeUnit="ms"/></mc:Choice>
        <mc:Fallback><p:pic/></mc:Fallback>
      </mc:AlternateContent>
      <mc:AlternateContent>
        <mc:Choice Requires="am3d"><p:graphicFrame/></mc:Choice>
        <mc:Fallback><p:pic/></mc:Fallback>
      </mc:AlternateContent>`);
    const tree = parseXml(xml, 'slide1.xml');
    const spTree = findDescendant(tree, P, 'spTree')!;
    const acs = spTree.children.filter((c): c is XmlElement => c.type === 'element' && c.localName === 'AlternateContent');
    expect(acs).toHaveLength(3);
    const first = inkAlternateContentFallbackPics(acs[0]!)!;
    expect(first).toHaveLength(1);
    expect(first[0]!.localName).toBe('pic');
    expect(inkAlternateContentFallbackPics(acs[1]!)).toHaveLength(1);
    expect(inkAlternateContentFallbackPics(acs[2]!)).toBeUndefined(); // not ink
    expect(inkAlternateContentFallbackPics(spTree)).toBeUndefined();
    // the full ZIP still parses cleanly
    expect(presentation(makePptx(xml, [{ id: 'rId5', target: 'ink.png', bytes: PNG }])).slides).toHaveLength(1);
  });
});

describe('dml.inkExt.ctxNodeHierarchy', () => {
  it('dml.inkExt.ctxNodeHierarchy parses type, id, rotatedBoundingBox, properties and links', () => {
    const nodes = flattenCtxNodes(parseInkContextTree(el(INK_XML)));
    const region = nodes[0]!;
    expect(region).toMatchObject({ type: 'writingRegion', typeKind: 'known', id: GUID_A });
    expect(region.rotatedBoundingBox).toEqual([
      { x: 0, y: 0 },
      { x: 1000, y: 0 },
      { x: 1000, y: 500 },
      { x: 0, y: 500 },
    ]);
    const word = nodes.find((n) => n.type === 'inkWord')!;
    expect(word.id).toBe(GUID_B);
    // hexBinary preserved by GUID, whitespace-tolerant & upper-cased; malformed hex dropped
    expect(word.properties).toHaveLength(1);
    expect(word.properties[0]).toMatchObject({ type: GUID_A, hex: '0AFF10' });
    expect(Array.from(word.properties[0]!.bytes)).toEqual([0x0a, 0xff, 0x10]);
  });
});

describe('dml.inkExt.knownCtxNodeTypes', () => {
  it('dml.inkExt.knownCtxNodeTypes lists 23 tokens and tolerates GUID node types', () => {
    expect(KNOWN_CTX_NODE_TYPES).toHaveLength(23);
    expect(new Set(KNOWN_CTX_NODE_TYPES).size).toBe(23);
    expect(KNOWN_CTX_NODE_TYPES).toContain('mixedDrawing');
    const nodes = flattenCtxNodes(parseInkContextTree(el(INK_XML)));
    expect(nodes.find((n) => n.type === GUID_B && n.typeKind === 'guid')).toBeDefined();
    expect(nodes.some((n) => n.type === 'notAType')).toBe(false); // invalid types dropped without aborting the walk
    expect(nodes.at(-1)!.type).toBe(GUID_B);
  });
});

describe('dml.inkExt.ctxNodeTypeGatedAttrs', () => {
  const nodes = (): ReturnType<typeof flattenCtxNodes> => flattenCtxNodes(parseInkContextTree(el(INK_XML)));
  const byType = (t: string) => nodes().find((n) => n.type === t)!;

  it('dml.inkExt.ctxNodeTypeGatedAttrs: paragraph-only and line-only attributes', () => {
    expect(byType('paragraph').paragraph).toEqual({ alignmentLevel: 2, contentType: 3 });
    expect(byType('writingRegion').paragraph).toBeUndefined();
    expect(byType('writingRegion').ignoredAttrs).toContain('alignmentLevel');
    const line = byType('line');
    expect(line.line!.ascender).toEqual([{ x: 0, y: 10 }]);
    expect(line.line!.descender).toEqual([{ x: 0, y: 0 }]); // default '0,0'
    expect(line.line!.baseline).toEqual([
      { x: 5, y: -5 },
      { x: 6, y: -6 },
    ]);
    expect(line.ignoredAttrs).toContain('mathML');
    expect(line.math).toBeUndefined();
  });

  it('math, customRecognizer, drawing and semanticType gating', () => {
    expect(byType('mathEquation').math).toEqual({ mathML: '<math/>' });
    expect(byType('mathEquation').ignoredAttrs).toContain('mathSymbol');
    expect(byType('mathStruct').math).toEqual({ mathStruct: 'frac' });
    expect(byType('mathSymbol').math).toEqual({ mathSymbol: 'alpha' });
    expect(byType('mathSymbol').ignoredAttrs).toContain('mathML');
    expect(byType('customRecognizer')).toMatchObject({ customRecognizerId: GUID_B });
    expect(byType('customRecognizer').ignoredAttrs).toContain('alignmentLevel');
    const nonInk = byType('nonInkDrawing');
    expect(nonInk.drawing).toMatchObject({ shapeName: 'Ellipse', rotationAngle: -90, centroid: { x: 100, y: 200 }, beginModifierType: '', endModifierType: '' });
    expect(nonInk.drawing!.hotPoints).toHaveLength(2);
    expect(nonInk.drawing!.shapeGeometry).toEqual([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ]);
    expect(nonInk.customRecognizerId).toBeUndefined();
    expect(nonInk.ignoredAttrs).toContain('customRecognizerId');
    // shapeGeometry only on nonInkDrawing
    expect(byType('mixedDrawing').drawing!.shapeGeometry).toBeUndefined();
    expect(byType('mixedDrawing').ignoredAttrs).toContain('shapeGeometry');
    // semanticType: writingRegion and drawings only; numeric = custom id; default 'none'
    expect(byType('writingRegion').semanticType).toBe('underline');
    expect(nonInk.semanticType).toBe(77);
    expect(byType('mixedDrawing').semanticType).toBe('callout');
    expect(byType('paragraph').semanticType).toBeUndefined();
    expect(parseInkContextTree(el(`<inkml:traceGroup><inkml:annotationXML><emma:interpretation><msink:context type="writingRegion"/></emma:interpretation></inkml:annotationXML></inkml:traceGroup>`)).traceGroups[0]!.contexts[0]!.semanticType).toBe('none');
  });
});

describe('dml.inkExt.ctxLinksAndRefs', () => {
  it('dml.inkExt.ctxLinksAndRefs discriminates GUID vs shape-ID refs and direction tokens', () => {
    const word = flattenCtxNodes(parseInkContextTree(el(INK_XML))).find((n) => n.type === 'inkWord')!;
    expect(word.sourceLinks).toEqual([{ direction: 'to', ref: { kind: 'guid', value: GUID_A } }]);
    expect(word.destinationLinks).toEqual([{ direction: 'from', ref: { kind: 'shapeId', value: 42 } }, { direction: 'with' }]);
  });
});

describe('dml.inkExt.ctxSemanticTypes', () => {
  it('dml.inkExt.ctxSemanticTypes lists the 11 known tokens', () => {
    expect(KNOWN_SEMANTIC_TYPES).toHaveLength(11);
    expect([...KNOWN_SEMANTIC_TYPES]).toEqual(['none', 'underline', 'strikethrough', 'highlight', 'scratchOut', 'verticalRange', 'callout', 'enclosure', 'comment', 'container', 'connector']);
  });
});

describe('dml.inkExt.pointUnitsAndBinaryProperty', () => {
  it('dml.inkExt.pointUnitsAndBinaryProperty parses ST_Point / ST_Points in Himetric and converts to pt', () => {
    expect(parseHimetricPoint('12,-34')).toEqual({ x: 12, y: -34 });
    expect(parseHimetricPoint(' 0,0 ')).toEqual({ x: 0, y: 0 });
    for (const bad of ['1.5,2', '1;2', '1,', ',2', 'a,b', '1 2', '', '+1,2']) expect(parseHimetricPoint(bad), bad).toBeUndefined();
    expect(parseHimetricPoint(undefined)).toBeUndefined();
    expect(parseHimetricPoints('')).toEqual([]);
    expect(parseHimetricPoints('1,2   3,4\n5,6')).toHaveLength(3);
    expect(parseHimetricPoints('1,2 bad')).toBeUndefined();
    expect(himetricToPt(2540)).toBeCloseTo(72); // 2540 Himetric = 2.54 cm = 1 inch = 72 pt
    expect(himetricToPt(1000)).toBeCloseTo(28.3465, 3); // 1 cm
    expect(himetricToPt(-1270)).toBeCloseTo(-36);
  });
});

const ACTIONS_XML = `
<iact:actions lengthUnit="cm" timeUnit="ms" xml:id="acts">
  <inkml:definitions><inkml:brush xml:id="b1"/></inkml:definitions>
  <iact:actionGroup type="add" startTime="500.5" xml:id="g1">
    <iact:action type="add" startTime="500.5"><iact:actionData name="stroke"><inkml:trace>1 2, 3 4</inkml:trace></iact:actionData></iact:action>
    <iact:action type="add" startTime="501"><iact:actionDataGroup name="stroke"><iact:actionData><inkml:trace>9 9</inkml:trace></iact:actionData></iact:actionDataGroup></iact:action>
  </iact:actionGroup>
  <iact:action type="add" startTime="100" xml:id="a1">
    <iact:property name="dataType" value="pointEraser"/>
    <iact:property name="style" value="instant"/>
    <iact:actionData name="path" ref="#t1"><iact:transform><inkml:matrix>1 0 5 0 1 6 0 0 1</inkml:matrix></iact:transform><inkml:traceView traceDataRef="#t1"/></iact:actionData>
  </iact:action>
  <iact:action type="remove" startTime="50"><iact:actionData name="stroke"/></iact:action>
  <iact:action type="remove" startTime="60"><iact:actionData name="path"/></iact:action>
  <iact:action type="transform" startTime="70"><iact:actionData name="target"/><iact:actionData name="path"/></iact:action>
  <iact:action type="transform" startTime="71"><iact:actionData name="target"/></iact:action>
  <iact:action type="add" startTime="80"/>
  <iact:action type="myCustomAction" startTime="1"><iact:property name="vendor" value="x"/><iact:actionData name="myData"/></iact:action>
  <iact:action type="add"/>
</iact:actions>`;

describe('dml.inkExt.inkActionsRoot', () => {
  it('dml.inkExt.inkActionsRoot reads lengthUnit, timeUnit, xml:id and definitions', () => {
    const a = parseInkActions(el(ACTIONS_XML));
    expect(a).toMatchObject({ lengthUnit: 'cm', timeUnit: 'ms', xmlId: 'acts' });
    expect(a.definitions?.localName).toBe('definitions');
    const bare = parseInkActions(el('<iact:actions/>'));
    expect(bare.xmlId).toBe('');
    expect(bare.issues).toEqual(expect.arrayContaining(['actions missing required lengthUnit', 'actions missing required timeUnit']));
  });
});

describe('dml.inkExt.inkActionAndGroup', () => {
  it('dml.inkExt.inkActionAndGroup sorts actions and groups by decimal startTime', () => {
    const a = parseInkActions(el(ACTIONS_XML));
    expect(a.entries.map((e) => e.startTime)).toEqual([1, 50, 60, 70, 71, 80, 100, 500.5]);
    const group = a.entries.at(-1)!;
    expect(group).toMatchObject({ kind: 'actionGroup', xmlId: 'g1', type: 'add', startTime: 500.5 });
    expect(group.kind === 'actionGroup' && group.actions).toHaveLength(2);
    expect(a.issues).toContain('action missing required type/startTime'); // the action without startTime
  });
});

describe('dml.inkExt.inkActionTypesAndDataNames', () => {
  const actions = () => parseInkActions(el(ACTIONS_XML)).entries.filter((e) => e.kind === 'action');
  const at = (t: number) => actions().find((e) => e.startTime === t)!;

  it('dml.inkExt.inkActionTypesAndDataNames validates reserved add/remove/transform and allows custom types', () => {
    expect(at(100)).toMatchObject({ type: 'add', reserved: true, valid: true });
    expect(at(50)).toMatchObject({ type: 'remove', valid: true });
    expect(at(60)).toMatchObject({ type: 'remove', valid: false }); // remove needs 'stroke'
    expect(at(70)).toMatchObject({ type: 'transform', valid: true });
    expect(at(71)).toMatchObject({ type: 'transform', valid: false }); // needs target + path
    expect(at(80)).toMatchObject({ type: 'add', valid: false }); // add with no data
    expect(at(1)).toMatchObject({ type: 'myCustomAction', reserved: false, valid: true });
    expect(at(1).data[0]!.name).toBe('myData');
  });
});

describe('dml.inkExt.inkActionDataPayloads', () => {
  it('dml.inkExt.inkActionDataPayloads parses actionData, matrix transform, @ref and actionDataGroup', () => {
    const a = parseInkActions(el(ACTIONS_XML));
    const act = a.entries.find((e) => e.startTime === 100)!;
    expect(act.kind).toBe('action');
    const d = (act as { data: readonly { kind: string; name: string; ref: string; transform?: readonly number[]; traces: readonly { kind: string; traceDataRef?: string }[] }[] }).data[0]!;
    expect(d).toMatchObject({ kind: 'data', name: 'path', ref: '#t1', transform: [1, 0, 5, 0, 1, 6, 0, 0, 1] });
    expect(d.traces).toEqual([{ kind: 'traceView', traceDataRef: '#t1' }]);
    const group = a.entries.at(-1)!;
    if (group.kind !== 'actionGroup') throw new Error('expected group');
    const first = group.actions[0]!.data[0]!;
    expect(first).toMatchObject({ kind: 'data', name: 'stroke', ref: '', xmlId: '' });
    expect((first as { traces: readonly { data?: string }[] }).traces[0]!.data).toBe('1 2, 3 4');
    const dg = group.actions[1]!.data[0]!;
    expect(dg).toMatchObject({ kind: 'group', name: 'stroke' });
    expect(dg.kind === 'group' && dg.data).toHaveLength(1);
    expect(dg.kind === 'group' && dg.data[0]!.name).toBe('stroke'); // default name
  });
});

describe('dml.inkExt.inkActionPropertiesAndReplay', () => {
  it('dml.inkExt.inkActionPropertiesAndReplay reads dataType (default ink) and style=instant', () => {
    const a = parseInkActions(el(ACTIONS_XML));
    const eraser = a.entries.find((e) => e.startTime === 100)!;
    expect(eraser).toMatchObject({ dataType: 'pointEraser', instant: true });
    expect(a.entries.find((e) => e.startTime === 50)).toMatchObject({ dataType: 'ink', instant: false });
    const custom = a.entries.find((e) => e.startTime === 1)!;
    expect(custom.kind === 'action' && custom.properties).toEqual([{ name: 'vendor', value: 'x' }]);
    const strokeEraser = parseInkActions(el(`<iact:actions lengthUnit="cm" timeUnit="ms"><iact:action type="add" startTime="0"><iact:property name="dataType" value="strokeEraser"/><iact:property name="style"/><iact:actionData name="path"/></iact:action></iact:actions>`)).entries[0]!;
    expect(strokeEraser).toMatchObject({ dataType: 'strokeEraser', instant: false });
    // CT_ActionProperty@value defaults to 'ink'
    expect(strokeEraser.kind === 'action' && strokeEraser.properties[1]).toEqual({ name: 'style', value: 'ink' });
  });
});

describe('dml.inkExt.extendedBrushProperties', () => {
  it('dml.inkExt.extendedBrushProperties defaults inkEffects=none, anchorX=0, anchorY=0, scaleFactor=0.5', () => {
    expect(parseExtendedBrushProperties(el('<inkml:brush/>'))).toEqual({ inkEffects: 'none', anchorX: 0, anchorY: 0, scaleFactor: 0.5 });
  });

  it('reads textured brush properties and ignores malformed values', () => {
    const b = parseExtendedBrushProperties(
      el(`<inkml:brush><inkml:brushProperty name="width" value="10"/><inkml:brushProperty name="inkEffects" value="galaxy"/><inkml:brushProperty name="anchorX" value="-1270" units="himetric"/><inkml:brushProperty name="anchorY" value="2540"/><inkml:brushProperty name="scaleFactor" value="1.25"/></inkml:brush>`),
    );
    expect(b).toEqual({ inkEffects: 'galaxy', anchorX: -1270, anchorY: 2540, scaleFactor: 1.25 });
    expect(himetricToPt(b.anchorY)).toBeCloseTo(72);
    const bad = parseExtendedBrushProperties(el(`<inkml:brush><inkml:brushProperty name="inkEffects" value="plasma"/><inkml:brushProperty name="anchorX" value="abc"/><inkml:brushProperty name="scaleFactor" value="0"/></inkml:brush>`));
    expect(bad).toEqual({ inkEffects: 'none', anchorX: 0, anchorY: 0, scaleFactor: 0.5 });
    // a lone brushProperty element is accepted as well
    expect(parseExtendedBrushProperties(el('<inkml:brushProperty name="inkEffects" value="rosegold"/>')).inkEffects).toBe('rosegold');
  });
});

describe('dml.inkExt.inkEffectsPresets', () => {
  it('dml.inkExt.inkEffectsPresets lists the 10 ST_InkEffectsType tokens and accepts each', () => {
    expect(INK_EFFECTS_TYPES).toHaveLength(10);
    expect([...INK_EFFECTS_TYPES]).toEqual(['none', 'pencil', 'rainbow', 'galaxy', 'gold', 'silver', 'lava', 'ocean', 'rosegold', 'bronze']);
    for (const token of INK_EFFECTS_TYPES) {
      expect(parseExtendedBrushProperties(el(`<inkml:brush><inkml:brushProperty name="inkEffects" value="${token}"/></inkml:brush>`)).inkEffects).toBe(token);
    }
  });
});

describe('dml.inkExt.viewerChecklist', () => {
  it('dml.inkExt.viewerChecklist: fallback pic, gated attrs, Himetric, actions replay inputs, brush properties', () => {
    const ac = el(`<mc:AlternateContent><mc:Choice Requires="p14"><p:contentPart r:id="x"/></mc:Choice><mc:Fallback><p:pic/></mc:Fallback></mc:AlternateContent>`);
    expect(inkAlternateContentFallbackPics(ac)).toHaveLength(1);
    expect(flattenCtxNodes(parseInkContextTree(el(INK_XML))).find((n) => n.type === 'line')!.ignoredAttrs).toContain('mathML');
    expect(himetricToPt(parseHimetricPoint('2540,0')!.x)).toBeCloseTo(72);
    const a = parseInkActions(el(ACTIONS_XML));
    expect(a.timeUnit).toBe('ms');
    expect(a.entries.some((e) => e.kind === 'action' && e.instant)).toBe(true);
    expect(parseExtendedBrushProperties(el('<inkml:brush/>')).scaleFactor).toBe(0.5);
  });

  it('parsePptx end-to-end: prefers asvg:svgBlip over PNG fallback, renders am3d:model3d raster, and falls back to mc:Fallback p:pic for ink', () => {
    const svgPicXml = `<p:pic><p:nvPicPr><p:cNvPr id="10" name="Logo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rPng"><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip r:embed="rSvg"/></a:ext></a:extLst></a:blip></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm></p:spPr></p:pic>`;
    const model3dFrameXml = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="11" name="Cube3D"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="914400" y="0"/><a:ext cx="914400" cy="914400"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/drawing/2017/model3d"><am3d:model3d r:embed="rGlb"><am3d:raster rName="Office" rVer="16"><a:blip r:embed="rPng"/></am3d:raster></am3d:model3d></a:graphicData></a:graphic></p:graphicFrame>`;
    const inkAcXml = `<mc:AlternateContent><mc:Choice Requires="p14"><p:contentPart r:id="rInk"/></mc:Choice><mc:Fallback><p:pic><p:nvPicPr><p:cNvPr id="12" name="InkFallback"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rPng"/></p:blipFill><p:spPr><a:xfrm><a:off x="1828800" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm></p:spPr></p:pic></mc:Fallback></mc:AlternateContent>`;
    const bytes = makePptx(slideXml(svgPicXml + model3dFrameXml + inkAcXml), [
      { id: 'rSvg', target: 'logo.svg', bytes: SVG },
      { id: 'rPng', target: 'fallback.png', bytes: PNG },
    ]);
    const doc = presentation(bytes);
    const images = doc.slides[0]!.elements.filter((e) => e.content.type === 'image');
    expect(images).toHaveLength(3);
    expect(doc.assets[images[0]!.content.type === 'image' ? images[0]!.content.image.assetId : '']?.mimeType).toBe('image/svg+xml');
    expect(doc.assets[images[1]!.content.type === 'image' ? images[1]!.content.image.assetId : '']?.mimeType).toBe('image/png');
    expect(doc.assets[images[2]!.content.type === 'image' ? images[2]!.content.image.assetId : '']?.mimeType).toBe('image/png');
  });
});

// ===========================================================================
// Coverage guard: every vendored fact id must be exercised by name in this file
// ===========================================================================

describe('wave25b fact coverage', () => {
  const factDir = '../../../tools/validation/vendor/office-format-facts/facts/';
  const ids = (file: string): string[] =>
    (JSON.parse(readFileSync(fileURLToPath(new URL(factDir + file, import.meta.url)), 'utf8')) as { facts: { id: string }[] }).facts.map((f) => f.id);
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  it('covers all 18 model3d/svg/sketchy facts', () => {
    const list = ids('dml-model3d-svg-sketchy-extensions.json');
    expect(list).toHaveLength(18);
    for (const id of list) expect(source.includes(`it('${id}`) || source.includes(`describe('${id}'`), id).toBe(true);
  });

  it('covers all 16 ink / ink-action / brush facts', () => {
    const list = ids('dml-ink-extensions-and-actions.json');
    expect(list).toHaveLength(16);
    for (const id of list) expect(source.includes(`it('${id}`) || source.includes(`describe('${id}'`), id).toBe(true);
  });
});
