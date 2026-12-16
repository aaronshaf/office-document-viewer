import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  animationTotalDurationMs,
  isClickTriggeredNodeType,
  parseOdpAnimBuildSteps,
  parsePptxTiming,
  staticFinalFrameVisible,
  staticInitialFrameVisible,
} from '../src/formats/ooxml/animations.js';
import {
  blipBiLevelFilterSvg,
  blipGrayscaleFilterSvg,
  blipLumFilterSvg,
  effectLstToSvgFilters,
  glowFilterSvg,
  outerShadowFilterSvg,
} from '../src/formats/ooxml/dmlEffects.js';
import {
  buildPrstGeomGuideEnv,
  dmlBuiltinGuides,
  evalDmlGuide,
  evalInscribedTextRect,
} from '../src/formats/ooxml/dmlGuides.js';
import {
  parseSmartArtColorsDef,
  parseSmartArtDiagram,
  pickSmartArtCycleColor,
} from '../src/formats/ooxml/smartArt.js';
import { parseEffectLst, parseShapeAppearance } from '../src/formats/pptx/shapes.js';
import { parsePptx } from '../src/index.js';
import { childElements, parseXml } from '../src/xml/parser.js';
import { docxBlipFilterDefs } from '../src/formats/docx/drawing.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../../..');
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const DGM = 'http://schemas.openxmlformats.org/drawingml/2006/diagram';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';

const animConformance = JSON.parse(
  readFileSync(join(repoRoot, 'tools/validation/vendor/office-format-facts/conformance/animations-timing.json'), 'utf8'),
) as { cases: Array<{ id: string; input: Record<string, unknown>; expected: Record<string, unknown> }> };

describe('Wave 18E DrawingML guide operators', () => {
  it('resolves fractional builtins wd3 and ssd4', () => {
    const g = dmlBuiltinGuides(900, 600);
    expect(g.wd3).toBe(300);
    expect(g.hd4).toBe(150);
    expect(g.ssd4).toBe(150);
  });

  it('evaluates pin, trig, mod, and tan', () => {
    expect(evalDmlGuide('pin', { x: 0, y: 75_000, z: 50_000 })).toBe(50_000);
    expect(evalDmlGuide('at2', { x: 1, y: 1, z: 0 })).toBe(2_700_000);
    expect(evalDmlGuide('mod', { x: 3, y: 4, z: 0 })).toBe(5);
    expect(evalDmlGuide('cat2', { x: 10, y: 3, z: 4 })).toBeCloseTo(6, 5);
    expect(evalDmlGuide('sat2', { x: 10, y: 3, z: 4 })).toBeCloseTo(8, 5);
    const tan = evalDmlGuide('tan', { x: 100_000, y: 2_700_000, z: 0 });
    expect(Number.isFinite(tan)).toBe(true);
  });

  it('evaluates a:rect inscribed text box from guide env', () => {
    const prst = parseXml(
      `<a:prstGeom xmlns:a="${A}" prst="rect"><a:avLst/><a:rect l="l" t="t" r="r" b="b"/></a:prstGeom>`,
      't',
    );
    const env = buildPrstGeomGuideEnv(prst, 400, 300);
    const rect = evalInscribedTextRect(childElements(prst, A, 'rect')[0], env);
    expect(rect).toEqual({ l: 0, t: 0, r: 400, b: 300 });
  });
});

describe('Wave 18E SVG effect filters', () => {
  const resolve = (): string => '#112233';

  it('builds outerShdw, glow, grayscl, lum, biLevel filters without external URLs', () => {
    const outer = parseXml(
      `<a:outerShdw xmlns:a="${A}" dist="12700" dir="0" blurRad="12700"><a:srgbClr val="000000"/></a:outerShdw>`,
      't',
    );
    const glowEl = parseXml(`<a:glow xmlns:a="${A}" rad="12700"><a:srgbClr val="ff0000"><a:alpha val="50000"/></a:srgbClr></a:glow>`, 't');
    expect(outerShadowFilterSvg(outer, 'os', resolve)).toContain('feDropShadow');
    expect(glowFilterSvg(glowEl, 'gl', resolve)).toContain('feGaussianBlur');
    expect(blipGrayscaleFilterSvg('gs')).toContain('feColorMatrix');
    expect(blipLumFilterSvg(parseXml(`<a:lum xmlns:a="${A}" bright="20000" contrast="10000"/>`, 't'), 'lum')).toContain('feComponentTransfer');
    expect(blipBiLevelFilterSvg(parseXml(`<a:biLevel xmlns:a="${A}" thresh="50000"/>`, 't'), 'bi')).toContain('feFuncR');
  });

  it('maps effectLst to CSS and SVG defs', () => {
    const spPr = parseXml(
      `<a:spPr xmlns:a="${A}"><a:effectLst><a:outerShdw dist="12700" dir="2700000" blurRad="12700"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst></a:spPr>`,
      't',
    );
    expect(parseEffectLst(spPr, undefined)).toMatch(/drop-shadow\(/);
    const svgFx = effectLstToSvgFilters(spPr, 'fx', resolve);
    expect(svgFx?.defs).toContain('<filter');
    expect(svgFx?.defs).not.toMatch(/javascript:|href="http/i);
  });

  it('emits blip filter defs via docx helper', () => {
    const blip = parseXml(`<a:blip xmlns:a="${A}"><a:grayscl/><a:lum bright="10000" contrast="0"/></a:blip>`, 't');
    const defs = docxBlipFilterDefs(blip, {
      theme: undefined,
      rels: { all: [], byId: new Map() },
      partPath: 't',
      diagnostics: { warn: () => {}, info: () => {} },
      assets: {},
    } as never);
    expect(defs).toContain('feColorMatrix');
  });
});

describe('Wave 18E SmartArt cxn order and colors', () => {
  const dataXml = `<?xml version="1.0"?><dgm:dataModel xmlns:dgm="${DGM}" xmlns:a="${A}">
    <dgm:ptLst>
      <dgm:pt modelId="d" type="doc"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr/></a:p></dgm:t></dgm:pt>
      <dgm:pt modelId="b"><dgm:prSet presStyleLbl="accent1" presStyleIdx="0" presStyleCnt="2"/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>B</a:t></a:r></a:p></dgm:t></dgm:pt>
      <dgm:pt modelId="a"><dgm:prSet presStyleLbl="accent1" presStyleIdx="1" presStyleCnt="2"/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>A</a:t></a:r></a:p></dgm:t></dgm:pt>
    </dgm:ptLst>
    <dgm:cxnLst>
      <dgm:cxn type="parOf" srcId="d" destId="b" srcOrd="1" destOrd="0"/>
      <dgm:cxn type="parOf" srcId="d" destId="a" srcOrd="0" destOrd="0"/>
    </dgm:cxnLst>
  </dgm:dataModel>`;

  const colorsXml = `<?xml version="1.0"?><dgm:colorsDef xmlns:dgm="${DGM}" xmlns:a="${A}">
    <dgm:styleLbl name="accent1">
      <dgm:fillClrLst meth="cycle">
        <dgm:clr><a:srgbClr val="112233"/></dgm:clr>
        <dgm:clr><a:srgbClr val="445566"/></dgm:clr>
      </dgm:fillClrLst>
      <dgm:linClrLst meth="cycle">
        <dgm:clr><a:srgbClr val="aabbcc"/></dgm:clr>
      </dgm:linClrLst>
    </dgm:styleLbl>
  </dgm:colorsDef>`;

  it('orders siblings by srcOrd and applies dgm:colors cycle tints', () => {
    const colorsRoot = parseXml(colorsXml, 'colors');
    const styles = parseSmartArtColorsDef(colorsRoot);
    expect(pickSmartArtCycleColor(styles.get('accent1')!.fills, 1, 'cycle', 2)).toBe('#445566');
    const r = parseSmartArtDiagram({ dataXml, colorsXml, widthPt: 240, heightPt: 180 });
    expect(r?.altList).toEqual(['A', 'B']);
    expect(r?.svg).toContain('fill="#112233"');
    expect(r?.svg).toContain('fill="#445566"');
  });
});

describe('Wave 18E animations-timing conformance', () => {
  for (const c of animConformance.cases) {
    it(c.id, () => {
      const input = c.input;
      const expected = c.expected;
      if ('durMs' in input) {
        expect({
          totalMs: animationTotalDurationMs(Number(input.durMs), Number(input.repeatCount), input.autoRev === true),
        }).toEqual(expected);
        return;
      }
      if ('hasExit' in input) {
        expect({
          finalVisible: staticFinalFrameVisible(
            input.initiallyVisible === true,
            input.hasEntrance === true,
            input.hasExit === true,
          ),
        }).toEqual(expected);
        return;
      }
      if ('hasEntrance' in input && !('hasExit' in input)) {
        expect({
          initialVisible: staticInitialFrameVisible(input.initiallyVisible === true, input.hasEntrance === true),
        }).toEqual(expected);
        return;
      }
      if ('nodeType' in input) {
        expect({ clickTriggered: isClickTriggeredNodeType(String(input.nodeType)) }).toEqual(expected);
      }
    });
  }
});

describe('Wave 18E PPTX timing integration', () => {
  it('parsePptxTiming groups click and withEffect steps', () => {
    const slide = parseXml(
      `<?xml version="1.0"?><p:sld xmlns:p="${P}" xmlns:a="${A}">
        <p:timing><p:tnLst>
          <p:par><p:cTn nodeType="clickEffect"><p:tgtEl><p:spTgt spid="2"/></p:tgtEl></p:cTn></p:par>
          <p:par><p:cTn nodeType="withEffect"><p:tgtEl><p:spTgt spid="3"/></p:tgtEl></p:cTn></p:par>
        </p:tnLst></p:timing>
      </p:sld>`,
      't',
    );
    const steps = parsePptxTiming(slide, '');
    expect(steps).toEqual([
      { elementIds: ['shape-2'], trigger: 'click' },
      { elementIds: ['shape-3'], trigger: 'withPrevious' },
    ]);
  });

  it('loads preset-guides-and-effects.pptx when present', () => {
    const path = join(repoRoot, 'tools/validation/vendor/office-format-facts/corpus/pptx/preset-guides-and-effects.pptx');
    const bytes = readFileSync(path);
    const pres = parsePptx(bytes);
    expect(pres.kind).toBe('presentation');
    if (pres.kind === 'presentation') {
      expect(pres.slides.length).toBeGreaterThan(0);
      const withFx = pres.slides.some((s) => s.elements.some((e) => e.shadowCss !== undefined));
      expect(withFx).toBe(true);
    }
  });
});

describe('Wave 18E ODP SMIL build steps', () => {
  it('parseOdpAnimBuildSteps reads on-click targets', () => {
    const page = parseXml(
      `<draw:page xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
        xmlns:anim="urn:oasis:names:tc:opendocument:xmlns:animation:1.0"
        xmlns:smil="urn:oasis:names:tc:opendocument:xmlns:smil-compatible:1.0"
        xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0">
        <anim:par presentation:node-type="on-click" smil:targetElement="id1"/>
      </draw:page>`,
      't',
    );
    expect(parseOdpAnimBuildSteps(page)).toEqual([{ elementIds: ['id1'], trigger: 'click' }]);
  });
});

describe('Wave 18E shape appearance smoke', () => {
  it('parseShapeAppearance still resolves shadows', () => {
    const spPr = parseXml(
      `<a:spPr xmlns:a="${A}"><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
      <a:effectLst><a:outerShdw dist="12700" dir="0" blurRad="12700"><a:srgbClr val="000000"><a:alpha val="50000"/></a:srgbClr></a:outerShdw></a:effectLst></a:spPr>`,
      't',
    );
    const app = parseShapeAppearance(spPr, undefined);
    expect(app.shadowCss).toMatch(/drop-shadow/);
  });
});