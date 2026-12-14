import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { type BlockNode, type PresentationIR } from '../src/index.js';
import { convertMathElement, convertOMathPara } from '../src/formats/docx/math.js';
import {
  PRESET_COLORS,
  SYS_COLOR_FALLBACKS,
  applyDrawingColorTransforms,
  dmlResolvedToCss,
  parseTheme,
  resolveDmlColor,
  resolveDmlFill,
  resolveFmtSchemeFill,
} from '../src/formats/ooxml/theme.js';
import { parsePptx } from '../src/formats/pptx/index.js';
import {
  composeGroupTransforms,
  custGeomToPath,
  parseEffectLst,
  transformRectEmu,
} from '../src/formats/pptx/shapes.js';
import { formatAutoNum, parseBodyPr, parseLevelStyles, parseTextBody } from '../src/formats/pptx/text.js';
import { parseXml } from '../src/xml/parser.js';

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const M = 'http://schemas.openxmlformats.org/officeDocument/2006/math';

function srgbClr(inner: string): ReturnType<typeof parseXml> {
  return parseXml(`<a:srgbClr xmlns:a="${A}" val="FF0000">${inner}</a:srgbClr>`, 't.xml');
}

function colorEl(inner: string): ReturnType<typeof parseXml> {
  return parseXml(`<a:schemeClr xmlns:a="${A}" val="accent1">${inner}</a:schemeClr>`, 't.xml');
}

describe('facts-r30 DML theme colors', () => {
  it('exposes preset and system color tables', () => {
    expect(PRESET_COLORS.dkBlue).toBe('00008B');
    expect(PRESET_COLORS.ltGray).toBe('D3D3D3');
    expect(PRESET_COLORS.medBlue).toBe('0000CD');
    expect(PRESET_COLORS.crimson).toBe('DC143C');
    expect(Object.keys(PRESET_COLORS).length).toBeGreaterThanOrEqual(190);
    expect(SYS_COLOR_FALLBACKS.windowText).toBe('000000');
    expect(SYS_COLOR_FALLBACKS.window).toBe('FFFFFF');
    expect(SYS_COLOR_FALLBACKS.btnFace).toBe('F0F0F0');
    expect(SYS_COLOR_FALLBACKS.highlight).toBe('0078D7');
  });

  it('resolveDmlColor supports alt color spaces and modifiers in order', () => {
    const prst = parseXml(`<a:prstClr xmlns:a="${A}" val="aliceBlue"/>`, 't.xml');
    expect(resolveDmlColor(prst)?.hex).toBe('F0F8FF');
    const hsl = parseXml(`<a:hslClr xmlns:a="${A}" hue="0" sat="100000" lum="50000"/>`, 't.xml');
    expect(resolveDmlColor(hsl)?.hex).toBe('FF0000');
    const scrgb = parseXml(`<a:scrgbClr xmlns:a="${A}" r="0" g="0" b="100000"/>`, 't.xml');
    expect(resolveDmlColor(scrgb)?.hex).toBe('0000FF');
    const sys = parseXml(`<a:sysClr xmlns:a="${A}" val="windowText"/>`, 't.xml');
    expect(resolveDmlColor(sys)?.hex).toBe('000000');
    const mod = colorEl('<a:tint val="50000"/><a:alpha val="50000"/>');
    const theme = parseTheme(
      `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="t"><a:accent1><a:srgbClr val="FF0000"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`,
    );
    const tinted = resolveDmlColor(mod, theme);
    expect(tinted?.hex).toBe('FF8080');
    expect(tinted?.alpha).toBe(0.5);
    expect(dmlResolvedToCss({ hex: 'FF0000', alpha: 0.5 })).toBe('rgba(255, 0, 0, 0.5)');
  });

  it('resolveDmlFill and fmtScheme indices follow dml.theme.fmtSchemeIndices', () => {
    const noFill = parseXml(`<a:spPr xmlns:a="${A}"><a:noFill/></a:spPr>`, 't.xml');
    expect(resolveDmlFill(noFill)?.explicitNone).toBe(true);
    expect(resolveDmlFill(noFill)?.fill).toBe('none');
    const solid = parseXml(`<a:spPr xmlns:a="${A}"><a:solidFill><a:srgbClr val="123456"/></a:solidFill></a:spPr>`, 't.xml');
    expect(resolveDmlFill(solid)?.fill).toBe('#123456');
    const theme = parseTheme(`<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements>
      <a:clrScheme name="t"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1></a:clrScheme>
      <a:fmtScheme name="f">
        <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"><a:tint val="50000"/></a:schemeClr></a:solidFill></a:fillStyleLst>
        <a:bgFillStyleLst><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:bgFillStyleLst>
        <a:lnStyleLst/><a:effectStyleLst/>
      </a:fmtScheme>
    </a:themeElements></a:theme>`);
    expect(resolveFmtSchemeFill(theme, 0)?.explicitNone).toBe(true);
    const fill1 = resolveFmtSchemeFill(theme, 1, 'FF0000');
    expect(fill1?.fill).toBe('#ff8080');
    const bg = resolveFmtSchemeFill(theme, 1001);
    expect(bg?.fill).toBe('#00ff00');
  });

  it('applyDrawingColorTransforms stays compatible with prior tint/shade/alpha behavior', () => {
    expect(applyDrawingColorTransforms('FF0000', srgbClr('<a:tint val="50000"/>'))).toBe('#ff8080');
    expect(applyDrawingColorTransforms('FF0000', srgbClr('<a:shade val="50000"/>'))).toBe('#800000');
    expect(applyDrawingColorTransforms('FF0000', srgbClr('<a:alpha val="50000"/>'))).toBe('rgba(255, 0, 0, 0.5)');
  });
});

describe('facts-r30 DML shapes and PML text', () => {
  it('parses custGeom path commands with viewBox', () => {
    const cust = parseXml(
      `<a:custGeom xmlns:a="${A}"><a:pathLst><a:path w="100" h="100">
        <a:moveTo><a:pt x="0" y="0"/></a:moveTo>
        <a:lnTo><a:pt x="100" y="0"/></a:lnTo>
        <a:lnTo><a:pt x="100" y="100"/></a:lnTo>
        <a:close/>
      </a:path></a:pathLst></a:custGeom>`,
      't.xml',
    );
    const path = custGeomToPath(cust, 200, 100);
    expect(path?.svgPath).toContain('M 0 0');
    expect(path?.svgPath).toContain('Z');
    expect(path?.svgViewBox).toBeDefined();
  });

  it('maps effectLst to shadowCss', () => {
    const spPr = parseXml(
      `<a:spPr xmlns:a="${A}"><a:effectLst><a:outerShdw dist="12700" dir="0" blurRad="12700"><a:srgbClr val="000000"><a:alpha val="50000"/></a:srgbClr></a:outerShdw></a:effectLst></a:spPr>`,
      't.xml',
    );
    const css = parseEffectLst(spPr, undefined);
    expect(css).toMatch(/drop-shadow\(/);
  });

  it('composes nested group transforms', () => {
    const outer = { x: 0, y: 0, w: 200, h: 200, chX: 0, chY: 0, chW: 100, chH: 100 };
    const inner = { x: 10, y: 10, w: 50, h: 50, chX: 0, chY: 0, chW: 50, chH: 50 };
    const composed = composeGroupTransforms(outer, inner);
    const pt = transformRectEmu(5, 5, 10, 10, composed);
    expect(pt.x).toBeGreaterThan(0);
  });

  it('parseBodyPr uses default insets and normAutofit fontScale', () => {
    const bodyPr = parseXml(`<a:bodyPr xmlns:a="${A}"><a:normAutofit fontScale="50000"/></a:bodyPr>`, 't.xml');
    const info = parseBodyPr(bodyPr);
    expect(info.insetLeftPt).toBeCloseTo(7.2, 1);
    expect(info.insetTopPt).toBeCloseTo(3.6, 1);
    expect(info.autofit).toBe('norm');
    expect(info.fontScaleFactor).toBe(0.5);
  });

  it('formats buAutoNum schemes with startAt', () => {
    expect(formatAutoNum('arabicPeriod', 2)).toBe('2.');
    expect(formatAutoNum('alphaLcPeriod', 3)).toBe('c.');
    expect(formatAutoNum('romanUcPeriod', 4)).toBe('IV.');
  });

  it('sequences auto-number bullets in parseTextBody', () => {
    const txBody = parseXml(
      `<a:txBody xmlns:a="${A}"><a:bodyPr/><a:lstStyle/>
        <a:p><a:pPr><a:buAutoNum type="arabicPeriod" startAt="2"/></a:pPr><a:r><a:t>A</a:t></a:r></a:p>
        <a:p><a:pPr lvl="0"><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:t>B</a:t></a:r></a:p>
      </a:txBody>`,
      't.xml',
    );
    const blocks = parseTextBody(txBody, { theme: undefined, rels: { all: [], byId: new Map() }, partPath: 't', diagnostics: { warn: () => {} } as never, fonts: new Set() });
    const lists = blocks.filter((b): b is Extract<BlockNode, { kind: 'paragraph' }> => b.kind === 'paragraph').map((b) => b.list?.markerText);
    expect(lists[0]).toBe('2.');
    expect(lists[1]).toBe('3.');
  });

  it('merges master txStyles placeholder cascade', () => {
    const titleStyle = parseXml(
      `<p:titleStyle xmlns:a="${A}" xmlns:p="${P}"><a:lvl1pPr><a:defRPr sz="4400"><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:defRPr></a:lvl1pPr></p:titleStyle>`,
      't.xml',
    );
    const ctx = { theme: undefined, rels: { all: [], byId: new Map() }, partPath: 't', diagnostics: { warn: () => {} } as never, fonts: new Set() };
    const levels = parseLevelStyles(titleStyle, ctx);
    expect(levels[0]?.run.fontSizePt).toBe(44);
    expect(levels[0]?.run.color).toBe('#112233');
  });
});

function makePptx(slideXml: string): Uint8Array {
  const contentTypes = `<?xml version="1.0"?><Types xmlns="${CT}">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
    <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  </Types>`;
  const presentation = `<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`;
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`),
    'ppt/presentation.xml': strToU8(presentation),
    'ppt/_rels/presentation.xml.rels': strToU8(`<Relationships xmlns="${REL}"><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide1.xml"/></Relationships>`),
    'ppt/slides/slide1.xml': strToU8(slideXml),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(`<Relationships xmlns="${REL}"/>`),
  });
}

function pres(bytes: Uint8Array): PresentationIR {
  const doc = parsePptx(bytes);
  if (doc.kind !== 'presentation') throw new Error('expected presentation');
  return doc;
}

describe('facts-r30 synthetic pptx integration', () => {
  it('skips hidden shapes and exposes shape svgViewBox/fillOpacity/shadowCss', () => {
    const slide = pres(
      makePptx(`<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree>
        <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
        <p:sp><p:nvSpPr><p:cNvPr id="2" name="hidden" hidden="1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>
          <p:txBody><a:bodyPr/><a:p><a:r><a:t>Hidden</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:cNvPr id="3" name="visible"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="1270000" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm>
            <a:custGeom><a:pathLst><a:path w="1270000" h="635000"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="1270000" y="635000"/></a:lnTo></a:path></a:pathLst></a:custGeom>
            <a:solidFill><a:srgbClr val="FF8800"><a:alpha val="50000"/></a:srgbClr></a:solidFill>
            <a:effectLst><a:outerShdw dist="25400" dir="5400000" blurRad="12700"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>
          </p:spPr></p:sp>
      </p:spTree></p:cSld></p:sld>`),
    ).slides[0];
    expect(slide?.elements.some((e) => e.content.type === 'text')).toBe(false);
    const shape = slide?.elements.find((e) => e.content.type === 'shape');
    expect(shape?.content.type).toBe('shape');
    if (shape?.content.type === 'shape') {
      expect(shape.content.svgViewBox).toBeDefined();
      expect(shape.content.fillOpacity).toBe(0.5);
      expect(shape.shadowCss).toMatch(/drop-shadow/);
    }
  });
});

describe('facts-r30 OMML math', () => {
  it('propagates oMathParaPr jc onto MathNode.justification', () => {
    const root = parseXml(
      `<m:oMathPara xmlns:m="${M}"><m:oMathParaPr><m:jc m:val="left"/></m:oMathParaPr><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></m:oMathPara>`,
      't.xml',
    );
    const nodes = convertOMathPara(root);
    expect(nodes[0]?.justification).toBe('left');
    expect(nodes[0]?.display).toBe('block');
  });

  it('covers rad degHide, sPre, nary limLoc, matrix mcJc, and run styles', () => {
    const omml = `<m:oMath xmlns:m="${M}">
      <m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg><m:r><m:t>3</m:t></m:r></m:deg><m:e><m:r><m:t>x</m:t></m:r></m:e></m:rad>
      <m:sPre><m:sub><m:r><m:t>1</m:t></m:r></m:sub><m:sup><m:r><m:t>2</m:t></m:r></m:sup><m:e><m:r><m:t>X</m:t></m:r></m:e></m:sPre>
      <m:nary><m:naryPr><m:limLoc m:val="undOvr"/></m:naryPr><m:sub><m:r><m:t>0</m:t></m:r></m:sub><m:sup><m:r><m:t>1</m:t></m:r></m:sup><m:e><m:r><m:t>t</m:t></m:r></m:e></m:nary>
      <m:m><m:mPr><m:mcs><m:mc><m:mcPr><m:count m:val="2"/><m:mcJc m:val="right"/></m:mcPr></m:mc></m:mcs></m:mPr>
        <m:mr><m:e><m:r><m:t>a</m:t></m:r></m:e><m:e><m:r><m:t>b</m:t></m:r></m:e></m:mr></m:m>
      <m:r><m:rPr><m:sty m:val="i"/><m:scr m:val="script"/></m:rPr><m:t>z</m:t></m:r>
      <m:r><m:rPr><m:nor/></m:rPr><m:t>text</m:t></m:r>
    </m:oMath>`;
    const ml = convertMathElement(parseXml(omml, 't.xml'))[0]?.mathml ?? '';
    expect(ml).toContain('<msqrt>');
    expect(ml).toContain('<mmultiscripts>');
    expect(ml).toContain('<munderover>');
    expect(ml).toContain('columnalign="right"');
    expect(ml).toContain('<mtext>text</mtext>');
    const para = parseXml(
      `<m:oMathPara xmlns:m="${M}"><m:oMathParaPr><m:jc m:val="centerGroup"/></m:oMathParaPr><m:oMath>
        <m:r><m:rPr><m:nor/></m:rPr><m:t>ok</m:t></m:r>
      </m:oMath></m:oMathPara>`,
      't.xml',
    );
    expect(convertOMathPara(para)[0]?.justification).toBe('centerGroup');
  });
});