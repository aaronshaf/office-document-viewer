import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { DocumentParseError } from '../src/errors.js';
import { parseOdp } from '../src/formats/odf/odp.js';
import {
  connectorEndpointsValid,
  DEFAULT_LINE_WIDTH_EMU,
  hasArrowMarker,
  MAX_LINE_WIDTH_EMU,
  normalizeArrowMarker,
  odfConnectorToOoxml,
  odfConnectorToRoute,
  odfMarkerToArrowKind,
  ooxmlCapToSvg,
  ooxmlConnectorToOdf,
  ooxmlConnectorToRoute,
  prstDashToArray,
  resolveLineWidthEmu,
  svgCapToOoxml,
} from '../src/formats/ooxml/connectorsLines.js';
import {
  DEFAULT_KIOSK_RESTART_MS,
  filterCustomShowSlides,
  lookupSlideCommentAuthor,
  resolveShowLoop,
  resolveShowMode,
  resolveSlideRange,
  SHOW_MODE_COUNT,
} from '../src/formats/ooxml/presentationShows.js';
import { parsePptx } from '../src/formats/pptx/index.js';
import { collectIRViolations } from '../src/ir/validate.js';
import type { PresentationIR, SlideElement } from '../src/ir/types.js';

const CORPUS = fileURLToPath(new URL('../../../tools/validation/vendor/office-format-facts/corpus/', import.meta.url));

function corpusBytes(rel: string): Uint8Array {
  return new Uint8Array(readFileSync(`${CORPUS}${rel}`));
}

function shapeById(ir: PresentationIR, slideIndex: number, id: string): SlideElement {
  const el = ir.slides[slideIndex]?.elements.find((e) => e.id === id);
  if (el === undefined) throw new Error(`no element ${id} on slide ${slideIndex}`);
  return el;
}

function diagCodes(ir: { diagnostics: readonly { code: string }[] }): string[] {
  return ir.diagnostics.map((d) => d.code);
}

// ---------------------------------------------------------------------------
// Pure helpers: presentation shows
// ---------------------------------------------------------------------------

describe('presentationShows helpers', () => {
  it('exports the documented constants', () => {
    expect(SHOW_MODE_COUNT).toBe(3);
    expect(DEFAULT_KIOSK_RESTART_MS).toBe(300000);
  });

  it('resolves comment authors by explicit integer id, never by array position', () => {
    const authors = [
      { id: 5, name: 'Ada' },
      { id: 9, name: 'Lin' },
    ];
    expect(lookupSlideCommentAuthor(authors, 9)).toBe('Lin');
    expect(lookupSlideCommentAuthor(authors, 5)).toBe('Ada');
    // Position 0 holds Ada, but id 0 is not present: no positional fallback.
    expect(lookupSlideCommentAuthor(authors, 0)).toBeNull();
    expect(lookupSlideCommentAuthor([{ id: 7, name: 'X' }], 0)).toBeNull();
    expect(lookupSlideCommentAuthor([], 1)).toBeNull();
  });

  it('filters custom-show slide references, preserving show order and dropping unknown refs', () => {
    expect(filterCustomShowSlides(['page1', 'page2', 'page3'], ['page3', 'page1'])).toEqual(['page3', 'page1']);
    expect(filterCustomShowSlides(['page1', 'page2'], ['page2', 'page99', 'page1'])).toEqual(['page2', 'page1']);
    expect(filterCustomShowSlides([], ['a'])).toEqual([]);
    expect(filterCustomShowSlides(['a'], [])).toEqual([]);
  });

  it('resolves show mode with kiosk over browse over present', () => {
    expect(resolveShowMode(false, false, false)).toBe('present');
    expect(resolveShowMode(true, false, false)).toBe('present');
    expect(resolveShowMode(false, true, false)).toBe('browse');
    expect(resolveShowMode(true, true, false)).toBe('browse');
    expect(resolveShowMode(true, false, true)).toBe('kiosk');
    expect(resolveShowMode(false, true, true)).toBe('kiosk');
  });

  it('forces loop in kiosk mode and otherwise follows the explicit flag', () => {
    expect(resolveShowLoop(false, 'kiosk')).toBe(true);
    expect(resolveShowLoop(null, 'kiosk')).toBe(true);
    expect(resolveShowLoop(undefined, 'kiosk')).toBe(true);
    expect(resolveShowLoop(true, 'present')).toBe(true);
    expect(resolveShowLoop(true, 'browse')).toBe(true);
    expect(resolveShowLoop(null, 'present')).toBe(false);
    expect(resolveShowLoop(undefined, 'browse')).toBe(false);
    expect(resolveShowLoop(false, 'browse')).toBe(false);
  });

  it('computes 1-based inclusive slide ranges clamped to the deck', () => {
    expect(resolveSlideRange(3, 2, 9)).toEqual([2, 3]);
    expect(resolveSlideRange(5, 4, 2)).toEqual([]);
    expect(resolveSlideRange(5, undefined, undefined)).toEqual([1, 2, 3, 4, 5]);
    expect(resolveSlideRange(5, null, 2)).toEqual([1, 2]);
    expect(resolveSlideRange(5, 3, null)).toEqual([3, 4, 5]);
    expect(resolveSlideRange(5, 0, 2)).toEqual([1, 2]);
    expect(resolveSlideRange(5, 2, 0)).toEqual([]);
    expect(resolveSlideRange(5, 7, 9)).toEqual([]);
    expect(resolveSlideRange(0, 1, 1)).toEqual([]);
    expect(resolveSlideRange(-1, undefined, undefined)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Pure helpers: connectors and lines
// ---------------------------------------------------------------------------

describe('connectorsLines helpers', () => {
  it('exports the documented width constants', () => {
    expect(DEFAULT_LINE_WIDTH_EMU).toBe(9525);
    expect(MAX_LINE_WIDTH_EMU).toBe(20116800);
  });

  it('defaults omitted line widths and clamps to the DrawingML maximum', () => {
    expect(resolveLineWidthEmu(null)).toBe(9525);
    expect(resolveLineWidthEmu(undefined)).toBe(9525);
    expect(resolveLineWidthEmu(Number.NaN)).toBe(9525);
    expect(resolveLineWidthEmu(99999999)).toBe(20116800);
    expect(resolveLineWidthEmu(12700)).toBe(12700);
    expect(resolveLineWidthEmu(-5)).toBe(0);
  });

  it('maps line caps in both directions and rejects unknown values', () => {
    expect(ooxmlCapToSvg('flat')).toBe('butt');
    expect(ooxmlCapToSvg('rnd')).toBe('round');
    expect(ooxmlCapToSvg('sq')).toBe('square');
    expect(ooxmlCapToSvg('weird')).toBeNull();
    expect(svgCapToOoxml('butt')).toBe('flat');
    expect(svgCapToOoxml('round')).toBe('rnd');
    expect(svgCapToOoxml('square')).toBe('sq');
    expect(svgCapToOoxml('weird')).toBeNull();
  });

  it('maps connector presets to ODF types and back', () => {
    expect(ooxmlConnectorToOdf('straightConnector1')).toBe('line');
    expect(ooxmlConnectorToOdf('bentConnector3')).toBe('standard');
    expect(ooxmlConnectorToOdf('curvedConnector3')).toBe('curve');
    expect(ooxmlConnectorToOdf('line')).toBe('lines');
    expect(ooxmlConnectorToOdf('rect')).toBeNull();
    expect(odfConnectorToOoxml('standard')).toBe('bentConnector3');
    expect(odfConnectorToOoxml('curve')).toBe('curvedConnector3');
    expect(odfConnectorToOoxml('line')).toBe('straightConnector1');
    expect(odfConnectorToOoxml('lines')).toBe('line');
    expect(odfConnectorToOoxml('unknown')).toBeNull();
  });

  it('maps connector presets and ODF types to IR routing kinds', () => {
    expect(ooxmlConnectorToRoute('straightConnector1')).toBe('straight');
    expect(ooxmlConnectorToRoute('bentConnector2')).toBe('bent');
    expect(ooxmlConnectorToRoute('bentConnector3')).toBe('bent');
    expect(ooxmlConnectorToRoute('curvedConnector3')).toBe('curved');
    expect(ooxmlConnectorToRoute('line')).toBe('lines');
    expect(ooxmlConnectorToRoute('rect')).toBeNull();
    expect(odfConnectorToRoute('line')).toBe('straight');
    expect(odfConnectorToRoute('standard')).toBe('bent');
    expect(odfConnectorToRoute('curve')).toBe('curved');
    expect(odfConnectorToRoute('lines')).toBe('lines');
    expect(odfConnectorToRoute('other')).toBeNull();
  });

  it('recognises drawable arrowhead types only', () => {
    for (const t of ['triangle', 'stealth', 'diamond', 'oval', 'arrow']) expect(hasArrowMarker(t)).toBe(true);
    expect(hasArrowMarker('none')).toBe(false);
    expect(hasArrowMarker(null)).toBe(false);
    expect(hasArrowMarker(undefined)).toBe(false);
    expect(hasArrowMarker('open')).toBe(false);
    expect(normalizeArrowMarker('stealth')).toBe('stealth');
    expect(normalizeArrowMarker('none')).toBe('none');
    expect(normalizeArrowMarker('bogus')).toBe('none');
  });

  it('maps ODF marker names to arrow kinds by shape keyword', () => {
    expect(odfMarkerToArrowKind('Triangle')).toBe('triangle');
    expect(odfMarkerToArrowKind('Arrow concave')).toBe('arrow');
    expect(odfMarkerToArrowKind('Stealth')).toBe('stealth');
    expect(odfMarkerToArrowKind('Diamond')).toBe('diamond');
    expect(odfMarkerToArrowKind('Circle')).toBe('oval');
    expect(odfMarkerToArrowKind('Square')).toBe('none');
    expect(odfMarkerToArrowKind(undefined)).toBe('none');
  });

  it('validates connector endpoints: unbound is valid, bound ids must exist', () => {
    expect(connectorEndpointsValid([2, 3], 2, 3)).toBe(true);
    expect(connectorEndpointsValid([2, 3], 2, 99)).toBe(false);
    expect(connectorEndpointsValid([2, 3], null, 3)).toBe(true);
    expect(connectorEndpointsValid([2, 3], 2, undefined)).toBe(true);
    expect(connectorEndpointsValid([], null, null)).toBe(true);
    expect(connectorEndpointsValid([], 1, null)).toBe(false);
  });

  it('scales preset dash patterns by the stroke width and rejects solid/unknown presets', () => {
    expect(prstDashToArray('dash', 1.5)).toBe('6 4.5');
    expect(prstDashToArray('sysDot', 2)).toBe('2 2');
    expect(prstDashToArray('solid', 1)).toBeUndefined();
    expect(prstDashToArray('mystery', 1)).toBeUndefined();
    expect(prstDashToArray(undefined, 1)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// PPTX fixtures
// ---------------------------------------------------------------------------

describe('PPTX comments and custom shows (p07-comments-customshow.pptx)', () => {
  const ir = parsePptx(corpusBytes('pptx/p07-comments-customshow.pptx'));

  it('produces no IR violations and no dangling-author diagnostic', () => {
    expect(collectIRViolations(ir)).toEqual([]);
    expect(diagCodes(ir)).not.toContain('DANGLING_COMMENT_AUTHOR');
  });

  it('names slides by their presentation relationship id', () => {
    expect(ir.slides.map((s) => s.name)).toEqual(['rId2', 'rId4', 'rId5']);
  });

  it('attaches comments with authors resolved by authorId', () => {
    expect(ir.slides[0]?.comments).toEqual([
      {
        id: 'slide1-comment1',
        author: 'Ada',
        initials: 'AD',
        authorId: 10,
        date: '2026-01-01T10:00:00.000',
        xPt: 12.5,
        yPt: 12.5,
        text: 'Check intro timing',
      },
    ]);
    expect(ir.slides[2]?.comments?.[0]?.author).toBe('Lin');
    expect(ir.slides[2]?.comments?.[0]?.initials).toBe('LN');
    expect(ir.slides[1]?.comments).toBeUndefined();
  });

  it('resolves the custom show to 0-based slide indices in show order', () => {
    expect(ir.customShows).toEqual([{ id: 1, name: 'Executive', slideIndices: [2, 0] }]);
  });

  it('parses presProps show settings', () => {
    expect(ir.showSettings).toEqual({
      mode: 'present',
      loop: true,
      showNarration: false,
      useTimings: true,
      activeCustomShowName: 'Executive',
    });
  });
});

describe('PPTX dangling comment author (alloy-bad-slide-comment-author.pptx)', () => {
  const ir = parsePptx(corpusBytes('pptx/alloy-bad-slide-comment-author.pptx'));

  it('warns, keeps the comment without an author, and creates no IR violations', () => {
    expect(diagCodes(ir)).toContain('DANGLING_COMMENT_AUTHOR');
    expect(collectIRViolations(ir)).toEqual([]);
    const comment = ir.slides[0]?.comments?.[0];
    expect(comment?.text).toBe('Comment 7');
    expect(comment?.authorId).toBe(7);
    expect(comment?.author).toBeUndefined();
  });
});

describe('PPTX connectors and lines (p08-connectors-lines-arrows.pptx)', () => {
  const ir = parsePptx(corpusBytes('pptx/p08-connectors-lines-arrows.pptx'));

  it('keeps the connector as a shape with stroke, cap, dash and arrowhead', () => {
    const el = shapeById(ir, 0, 'shape-4');
    expect(el.content.type).toBe('shape');
    if (el.content.type !== 'shape') return;
    expect(el.content.stroke).toBe('#1f4e79');
    expect(el.content.strokeWidthPt).toBe(1.5);
    expect(el.content.strokeLineCap).toBe('round');
    expect(el.content.strokeDash).toBe('dashed');
    expect(el.content.strokeDashArray).toBe('6 4.5');
    expect(el.content.tailMarker).toBe('triangle');
    expect(el.content.headMarker).toBeUndefined();
    expect(el.content.connectorRoute).toBe('bent');
    expect(el.content.startShapeId).toBe('2');
    expect(el.content.endShapeId).toBe('3');
  });

  it('keeps bound endpoints without diagnostics and without IR violations', () => {
    expect(ir.diagnostics).toEqual([]);
    expect(collectIRViolations(ir)).toEqual([]);
  });
});

describe('PPTX dangling connector endpoint (alloy-dangling-connector.pptx)', () => {
  const ir = parsePptx(corpusBytes('pptx/alloy-dangling-connector.pptx'));

  it('warns about the dangling endpoint, keeps both connectors, and drops only the missing reference', () => {
    expect(diagCodes(ir)).toContain('DANGLING_CONNECTOR_ENDPOINT');
    expect(collectIRViolations(ir)).toEqual([]);
    const connectors = ir.slides[0]?.elements.filter((e) => e.id === 'shape-100' || e.id === 'shape-101') ?? [];
    expect(connectors).toHaveLength(2);
    const first = connectors.find((e) => e.id === 'shape-100');
    const second = connectors.find((e) => e.id === 'shape-101');
    if (first?.content.type !== 'shape' || second?.content.type !== 'shape') throw new Error('expected connector shapes');
    expect(first.content.startShapeId).toBeUndefined();
    expect(first.content.endShapeId).toBe('7');
    expect(second.content.startShapeId).toBe('7');
    expect(second.content.endShapeId).toBeUndefined();
  });
});

describe('PPTX slide transition (p05-transitions-size-links.pptx)', () => {
  it('parses p:transition speed, kind and default duration', () => {
    const ir = parsePptx(corpusBytes('pptx/p05-transitions-size-links.pptx'));
    expect(ir.slides[0]?.transition).toEqual({ kind: 'fade', speed: 'med', durationMs: 750 });
  });
});

// ---------------------------------------------------------------------------
// Inline PPTX packages: transitions, p:hf, buNone
// ---------------------------------------------------------------------------

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS_DECL =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function relsXml(entries: ReadonlyArray<readonly [string, string, string]>): string {
  const body = entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${RT}/${type}" Target="${target}"/>`).join('');
  return `${XML_HEAD}<Relationships xmlns="${REL_NS}">${body}</Relationships>`;
}

function buildPptx(parts: Record<string, string>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [name, xml] of Object.entries(parts)) files[name] = strToU8(xml);
  return zipSync(files);
}

const EMPTY_TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';

function textBox(id: number, text: string, pPr: string): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="T${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="914400" y="${914400 * id}"/><a:ext cx="4572000" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p>${pPr}<a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
}

function inlinePptx(options: {
  slideTransition: string;
  slideHf?: string;
  layoutHf?: string;
  masterHf?: string;
  slideBody: string;
}): Uint8Array {
  return buildPptx({
    '_rels/.rels': relsXml([['rId1', 'officeDocument', 'ppt/presentation.xml']]),
    'ppt/_rels/presentation.xml.rels': relsXml([
      ['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'],
      ['rId2', 'slide', 'slides/slide1.xml'],
    ]),
    'ppt/presentation.xml': `${XML_HEAD}<p:presentation ${NS_DECL}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:defaultTextStyle><a:lvl1pPr><a:buChar char="•"/></a:lvl1pPr></p:defaultTextStyle></p:presentation>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': relsXml([]),
    'ppt/slideMasters/slideMaster1.xml': `${XML_HEAD}<p:sldMaster ${NS_DECL}><p:cSld><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld>${options.masterHf ?? ''}</p:sldMaster>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': relsXml([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    'ppt/slideLayouts/slideLayout1.xml': `${XML_HEAD}<p:sldLayout ${NS_DECL}><p:cSld><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld>${options.layoutHf ?? ''}</p:sldLayout>`,
    'ppt/slides/_rels/slide1.xml.rels': relsXml([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']]),
    'ppt/slides/slide1.xml': `${XML_HEAD}<p:sld ${NS_DECL}><p:cSld><p:spTree>${EMPTY_TREE}${options.slideBody}</p:spTree></p:cSld>${options.slideTransition}${options.slideHf ?? ''}</p:sld>`,
  });
}

describe('PPTX transitions (inline)', () => {
  it('maps spd fast/slow to 500/1000ms and reads advance attributes', () => {
    const fast = parsePptx(
      inlinePptx({ slideTransition: '<p:transition spd="fast" advClick="0" advTm="3000"><p:push dir="u"/></p:transition>', slideBody: '' }),
    );
    expect(fast.slides[0]?.transition).toEqual({
      kind: 'push',
      speed: 'fast',
      durationMs: 500,
      advanceOnClick: false,
      advanceAfterMs: 3000,
    });
    const slow = parsePptx(inlinePptx({ slideTransition: '<p:transition spd="slow"><p:wipe/></p:transition>', slideBody: '' }));
    expect(slow.slides[0]?.transition).toEqual({ kind: 'wipe', speed: 'slow', durationMs: 1000 });
  });

  it('defaults the duration to 750ms when spd is omitted and omits transition when absent', () => {
    const noSpeed = parsePptx(inlinePptx({ slideTransition: '<p:transition><p:fade/></p:transition>', slideBody: '' }));
    expect(noSpeed.slides[0]?.transition).toEqual({ kind: 'fade', durationMs: 750 });
    const none = parsePptx(inlinePptx({ slideTransition: '', slideBody: '' }));
    expect(none.slides[0]?.transition).toBeUndefined();
  });
});

describe('PPTX header/footer flags (p:hf) and bullets (buNone)', () => {
  it('takes p:hf from the nearest declaring part: slide, then layout, then master', () => {
    const fromLayout = parsePptx(
      inlinePptx({
        slideTransition: '',
        layoutHf: '<p:hf sldNum="0"/>',
        masterHf: '<p:hf dt="0" hdr="0"/>',
        slideBody: '',
      }),
    );
    expect(fromLayout.slides[0]?.headerFooterFlags).toEqual({
      header: true,
      footer: true,
      dateTime: true,
      slideNumber: false,
    });

    const fromMaster = parsePptx(inlinePptx({ slideTransition: '', masterHf: '<p:hf dt="0" hdr="0"/>', slideBody: '' }));
    expect(fromMaster.slides[0]?.headerFooterFlags).toEqual({ header: false, footer: true, dateTime: false, slideNumber: true });

    const onSlide = parsePptx(
      inlinePptx({ slideTransition: '', slideHf: '<p:hf ftr="0"/>', layoutHf: '<p:hf sldNum="0"/>', slideBody: '' }),
    );
    expect(onSlide.slides[0]?.headerFooterFlags).toEqual({ header: true, footer: false, dateTime: true, slideNumber: true });

    const none = parsePptx(inlinePptx({ slideTransition: '', slideBody: '' }));
    expect(none.slides[0]?.headerFooterFlags).toBeUndefined();
  });

  it('lets a:buNone clear an inherited bullet while paragraphs without it keep the bullet', () => {
    const ir = parsePptx(
      inlinePptx({
        slideTransition: '',
        slideBody: textBox(2, 'Inherits bullet', '') + textBox(3, 'No bullet', '<a:pPr><a:buNone/></a:pPr>'),
      }),
    );
    const paragraphs = ir.slides[0]?.elements.flatMap((e) => (e.content.type === 'text' ? e.content.blocks : [])) ?? [];
    const inherits = paragraphs.find((b) => b.kind === 'paragraph' && JSON.stringify(b).includes('Inherits bullet'));
    const none = paragraphs.find((b) => b.kind === 'paragraph' && JSON.stringify(b).includes('No bullet'));
    expect(inherits).toMatchObject({ kind: 'paragraph', list: { markerText: '•' } });
    expect(none).toBeDefined();
    expect(none).not.toHaveProperty('list');
  });
});

// ---------------------------------------------------------------------------
// ODP fixtures and inline packages
// ---------------------------------------------------------------------------

describe('ODP comments, names and custom shows (p07-comments-customshow.odp)', () => {
  const ir = parseOdp(corpusBytes('odp/p07-comments-customshow.odp'));

  it('records draw:name on each slide and produces no IR violations', () => {
    expect(ir.slides.map((s) => s.name)).toEqual(['page1', 'page2', 'page3']);
    expect(collectIRViolations(ir)).toEqual([]);
  });

  it('parses direct office:annotation children into comments', () => {
    const c1 = ir.slides[0]?.comments?.[0];
    expect(c1).toMatchObject({ id: 'slide1-comment1', author: 'Ada', date: '2026-01-01T10:00:00', text: 'Check intro timing' });
    expect(c1?.xPt).toBeCloseTo(28.3465, 3);
    expect(c1?.yPt).toBeCloseTo(28.3465, 3);
    expect(ir.slides[2]?.comments?.[0]).toMatchObject({ author: 'Lin', text: 'Add Q4 metric' });
    expect(ir.slides[1]?.comments).toBeUndefined();
  });

  it('resolves presentation:show pages to slide indices and parses settings', () => {
    expect(ir.customShows).toEqual([{ name: 'Executive', slideIndices: [2, 0] }]);
    expect(ir.showSettings).toEqual({ mode: 'present', loop: true, activeCustomShowName: 'Executive' });
  });
});

describe('ODP connectors (p08-connectors-lines-arrows.odp)', () => {
  const ir = parseOdp(corpusBytes('odp/p08-connectors-lines-arrows.odp'));

  it('maps draw:connector and its graphic style onto a shape element', () => {
    const el = ir.slides[0]?.elements.find((e) => e.content.type === 'shape');
    expect(el?.content.type).toBe('shape');
    if (el?.content.type !== 'shape') return;
    expect(el.content).toMatchObject({
      stroke: '#1f4e79',
      strokeWidthPt: 1.5,
      strokeDash: 'dashed',
      strokeLineCap: 'round',
      tailMarker: 'triangle',
      connectorRoute: 'bent',
      startShapeId: 'id2',
      endShapeId: 'id3',
    });
    expect(el.content).not.toHaveProperty('headMarker');
    expect(collectIRViolations(ir)).toEqual([]);
  });
});

/** Builds an ODP package around a single page with the given content and optional extra parts. */
function inlineOdp(options: { contentBody: string; automatic?: string; manifest?: string }): Uint8Array {
  const NS = [
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
    'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
    'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
    'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
    'xmlns:smil="urn:oasis:names:tc:opendocument:xmlns:smil-compatible:1.0"',
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  ].join(' ');
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(
      `${XML_HEAD}<office:document-content ${NS} office:version="1.3"><office:automatic-styles>${options.automatic ?? ''}</office:automatic-styles><office:body><office:presentation>${options.contentBody}</office:presentation></office:body></office:document-content>`,
    ),
    'META-INF/manifest.xml': strToU8(
      options.manifest ??
        `${XML_HEAD}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>`,
    ),
  };
  return zipSync(files);
}

describe('ODP encrypted manifest', () => {
  it('rejects an encrypted presentation with ENCRYPTED_DOCUMENT', () => {
    const bytes = inlineOdp({
      contentBody: '<draw:page draw:name="p1"/>',
      manifest: `${XML_HEAD}<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"><manifest:encryption-data manifest:checksum-type="sha256-1k"><manifest:algorithm manifest:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/></manifest:encryption-data></manifest:file-entry></manifest:manifest>`,
    });
    let caught: unknown;
    try {
      parseOdp(bytes);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DocumentParseError);
    expect((caught as DocumentParseError).code).toBe('ENCRYPTED_DOCUMENT');
    expect((caught as DocumentParseError).part).toBe('META-INF/manifest.xml');
  });
});

describe('ODP inline transitions and connector endpoints', () => {
  it('maps smil:type and transition-speed from the page drawing style', () => {
    const ir = parseOdp(
      inlineOdp({
        automatic: `<style:style style:name="dp1" style:family="drawing-page"><style:drawing-page-properties smil:type="fade" presentation:transition-speed="fast"/></style:style>`,
        contentBody: '<draw:page draw:name="p1" draw:style-name="dp1"/>',
      }),
    );
    expect(ir.slides[0]?.transition).toEqual({ kind: 'fade', speed: 'fast', durationMs: 500 });
  });

  it('drops a dangling draw:start-shape with a diagnostic and keeps the connector', () => {
    const ir = parseOdp(
      inlineOdp({
        automatic: `<style:style style:name="gc" style:family="graphic"><style:graphic-properties draw:stroke="none"/></style:style>`,
        contentBody: `<draw:page draw:name="p1"><draw:connector draw:style-name="gc" draw:type="line" draw:start-shape="missing" svg:x1="1cm" svg:y1="1cm" svg:x2="3cm" svg:y2="2cm"/></draw:page>`,
      }),
    );
    expect(diagCodes(ir)).toContain('DANGLING_CONNECTOR_ENDPOINT');
    const el = ir.slides[0]?.elements[0];
    expect(el?.content.type).toBe('shape');
    if (el?.content.type !== 'shape') return;
    expect(el.content.startShapeId).toBeUndefined();
    expect(el.content.stroke).toBeUndefined();
    expect(el.content.connectorRoute).toBe('straight');
    expect(collectIRViolations(ir)).toEqual([]);
  });
});
