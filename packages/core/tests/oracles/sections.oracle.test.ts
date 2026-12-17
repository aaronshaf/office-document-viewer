import fc from 'fast-check';
import { oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { DiagnosticCollector } from '../../src/diagnostics.js';
import { DEFAULT_PAGE_SETUP } from '../../src/defaults.js';
import type { Relationship, RelationshipSet } from '../../src/archive/opc.js';
import type { DocxContext } from '../../src/formats/docx/context.js';
import {
  loadHeaderFooter,
  parseDefaultTabStop,
  parseDocumentBackground,
  parseNoteNumbering,
  parseNoteProps,
  parseSectPr,
  parseSettingsToggle,
  type SectPrExtras,
} from '../../src/formats/docx/sections.js';
import { EMPTY_NUMBERING, NumberingState, emptyStyleSheet, parseXml, type BlockNode, type Theme, type XmlElement } from '../../src/index.js';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_DECL = `xmlns:w="${W_NS}" xmlns:r="${R_NS}"`;

const THEME: Theme = { colors: { accent1: '4472C4', accent2: 'ED7D31', dk1: '000000' }, majorFont: {}, minorFont: {} };

// ---------------------------------------------------------------------------------------------
// Shared vocabulary
// ---------------------------------------------------------------------------------------------

/** Attribute values for a numeric twips/count attribute: a canonical integer, garbage, or absent. */
type NumAttr = string | undefined;
const arbNum = (arbitrary: fc.Arbitrary<number>, absentWeight = 3): fc.Arbitrary<NumAttr> =>
  fc.oneof(
    { weight: 6, arbitrary: arbitrary.map(String) },
    { weight: 1, arbitrary: fc.constant<NumAttr>('abc') },
    { weight: absentWeight, arbitrary: fc.constant<NumAttr>(undefined) },
  );

/** What a reader of ECMA-376 would take a numeric attribute to mean: an integer, or nothing. */
const intOf = (v: NumAttr): number | undefined => (v === undefined || v === 'abc' ? undefined : Number(v));

const attr = (name: string, value: string | undefined): string => (value === undefined ? '' : ` w:${name}="${value}"`);
const pt = (twips: number): number => twips / 20;

/** Deterministic canonical JSON so object key order never matters. */
function canon(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return v;
  });
}

const observed = (observations: ReadonlyArray<Observation>, checkpoint: string): unknown => observations.find((o) => o.checkpoint === checkpoint)?.value;

/** Production must not throw on any generated plan; a throw is recorded as data so a law judges it. */
function attempt<T>(fn: () => T): T | { readonly threw: string } {
  try {
    return fn();
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

/** JSON round trip: observations are data, so `undefined`-valued keys must vanish identically on both sides. */
const asData = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)) as unknown;

// ---------------------------------------------------------------------------------------------
// 1. parseSectPr: page geometry, orientation, margins, gutter
// ---------------------------------------------------------------------------------------------

interface GeometryPlan {
  readonly pgSz: undefined | { readonly w: NumAttr; readonly h: NumAttr; readonly orient: undefined | 'portrait' | 'landscape' | 'diagonal' };
  readonly pgMar:
    | undefined
    | {
        readonly top: NumAttr;
        readonly right: NumAttr;
        readonly bottom: NumAttr;
        readonly left: NumAttr;
        readonly header: NumAttr;
        readonly footer: NumAttr;
        readonly gutter: NumAttr;
      };
  readonly evenAndOdd: boolean;
}

const arbExtent = arbNum(fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 100, max: 30000 }) }, { weight: 2, arbitrary: fc.constantFrom(0, 1, -1, -500, 12240, 15840, 15841, 12239) }), 2);
const arbMargin = arbNum(fc.oneof({ weight: 6, arbitrary: fc.integer({ min: 0, max: 4000 }) }, { weight: 2, arbitrary: fc.constantFrom(0, 1, -1, -720, -1440, 720, 1440) }));

const arbGeometry: fc.Arbitrary<GeometryPlan> = fc.record({
  pgSz: fc.oneof(
    { weight: 1, arbitrary: fc.constant(undefined) },
    {
      weight: 7,
      arbitrary: fc.record({
        w: arbExtent,
        h: arbExtent,
        orient: fc.constantFrom<undefined | 'portrait' | 'landscape' | 'diagonal'>(undefined, 'portrait', 'landscape', 'diagonal'),
      }),
    },
  ),
  pgMar: fc.oneof(
    { weight: 1, arbitrary: fc.constant(undefined) },
    {
      weight: 7,
      arbitrary: fc.record({ top: arbMargin, right: arbMargin, bottom: arbMargin, left: arbMargin, header: arbMargin, footer: arbMargin, gutter: arbMargin }),
    },
  ),
  evenAndOdd: fc.boolean(),
});

const geometryXml = (plan: GeometryPlan): string => {
  const sz = plan.pgSz;
  const mar = plan.pgMar;
  return (
    (sz === undefined ? '' : `<w:pgSz${attr('w', sz.w)}${attr('h', sz.h)}${attr('orient', sz.orient)}/>`) +
    (mar === undefined
      ? ''
      : `<w:pgMar${attr('top', mar.top)}${attr('right', mar.right)}${attr('bottom', mar.bottom)}${attr('left', mar.left)}${attr('header', mar.header)}${attr('footer', mar.footer)}${attr('gutter', mar.gutter)}/>`)
  );
};

function expectedGeometry(plan: GeometryPlan): Record<string, unknown> {
  const wTw = intOf(plan.pgSz?.w);
  const hTw = intOf(plan.pgSz?.h);
  const widthPt = wTw !== undefined && wTw > 0 ? pt(wTw) : 612;
  const heightPt = hTw !== undefined && hTw > 0 ? pt(hTw) : 792;
  const orient = plan.pgSz?.orient;
  // Explicit orient wins; only when it is absent is the orientation inferred from the shape of the page.
  const landscape = orient === 'landscape' || (orient === undefined && widthPt > heightPt);
  const m = plan.pgMar;
  const field = (v: NumAttr, fallback: number): number => {
    const n = intOf(v);
    return n === undefined ? fallback : pt(n);
  };
  const gutter = field(m?.gutter, 0);
  return {
    widthPt,
    heightPt,
    orientation: landscape ? 'landscape' : 'portrait',
    marginsPt: {
      top: Math.abs(field(m?.top, 72)),
      right: field(m?.right, 72),
      bottom: Math.abs(field(m?.bottom, 72)),
      left: field(m?.left, 72) + gutter,
    },
    headerDistancePt: field(m?.header, 36),
    footerDistancePt: field(m?.footer, 36),
    columns: 1,
    differentFirstPage: false,
    evenAndOddHeaders: plan.evenAndOdd,
  };
}

oracleProperty({
  id: 'sections.page-geometry',
  owns: [
    'packages/core/src/formats/docx/sections.ts#parseSectPr',
    'packages/core/src/formats/docx/sections.ts#readRefs',
  ],
  law: {
    statement:
      'A w:sectPr maps pgSz and pgMar twips to points (1/20 pt); a missing, zero, negative or non-numeric page extent falls back to US Letter; w:orient is honored verbatim and only an absent orient is inferred from width > height; the gutter is added to the left margin; top and bottom margins are reported as magnitudes while a negative left/right margin is kept; header/footer distances default to 36 pt; absent attributes default to 1-inch margins.',
    authority: 'ECMA-376 Part 1 §17.6.13 pgSz, §17.6.11 pgMar (gutter, header, footer), §17.18.51 ST_PageOrientation; twips = 1/20 pt (§17.18.23 ST_TwipsMeasure).',
    limits: 'Margins are not clipped to the page, and negative top/bottom margins (which Word treats as "exactly") are reported only as their magnitude.',
  },
  histories: { arbitrary: arbGeometry, runs: 300, fixedSeeds: [11, 2026, 7] },
  work: { ratio: 1 },
  model(plan: GeometryPlan) {
    return { expected: expectedGeometry(plan) };
  },
  driver(plan: GeometryPlan, observe) {
    const root = parseXml(`<w:sectPr ${NS_DECL}>${geometryXml(plan)}</w:sectPr>`, 'word/document.xml');
    observe('setup', attempt(() => asData(parseSectPr(root, plan.evenAndOdd).pageSetup)));
  },
  check(plan: GeometryPlan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observed(observations, 'setup');
    const expected = asData(expectedGeometry(plan));
    if (canon(actual) !== canon(expected)) {
      return violation('setup', `page geometry differs for pgSz=${JSON.stringify(plan.pgSz)} pgMar=${JSON.stringify(plan.pgMar)}`, 'pgSz / pgMar mapping', { actual, expected });
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 2. parseSectPr: columns, section type, page numbering, vertical alignment, titlePg
// ---------------------------------------------------------------------------------------------

const SECTION_TYPES = ['nextPage', 'continuous', 'nextColumn', 'evenPage', 'oddPage'] as const;
const ON_VALUES = [undefined, '1', 'true', 'on', 'TRUE', 'On'] as const;
const OFF_VALUES = ['0', 'false', 'off', 'False', 'OFF', 'yes', 'maybe'] as const;
const SEP_TRUE = ['1', 'true', 'on', 'True', 'yes', 'x'] as const;
const SEP_FALSE = ['0', 'false', 'FALSE', 'off', 'Off'] as const;

interface LayoutPlan {
  readonly cols: undefined | { readonly num: NumAttr; readonly space: NumAttr; readonly sep: undefined | string };
  readonly type: undefined | string;
  readonly pgNumType: undefined | { readonly start: NumAttr; readonly fmt: undefined | string };
  readonly vAlign: undefined | string;
  readonly titlePg: undefined | { readonly val: undefined | string };
  readonly decoys: boolean;
}

const arbLayout: fc.Arbitrary<LayoutPlan> = fc.record({
  cols: fc.oneof(
    { weight: 1, arbitrary: fc.constant(undefined) },
    {
      weight: 7,
      arbitrary: fc.record({
        num: arbNum(fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 1, max: 6 }) }, { weight: 2, arbitrary: fc.constantFrom(0, -1, -3, 1) })),
        space: arbNum(fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 0, max: 2880 }) }, { weight: 2, arbitrary: fc.constantFrom(0, 1, -1, -720, 720) })),
        sep: fc.oneof({ weight: 2, arbitrary: fc.constant<undefined | string>(undefined) }, { weight: 2, arbitrary: fc.constantFrom<string>(...SEP_TRUE) }, { weight: 3, arbitrary: fc.constantFrom<string>(...SEP_FALSE) }),
      }),
    },
  ),
  type: fc.oneof({ weight: 2, arbitrary: fc.constant<undefined | string>(undefined) }, { weight: 6, arbitrary: fc.constantFrom<string>(...SECTION_TYPES) }, { weight: 2, arbitrary: fc.constantFrom<string>('sideBySide', 'Continuous', '', 'next') }),
  pgNumType: fc.oneof(
    { weight: 1, arbitrary: fc.constant(undefined) },
    {
      weight: 6,
      arbitrary: fc.record({
        start: arbNum(fc.oneof({ weight: 3, arbitrary: fc.integer({ min: 1, max: 500 }) }, { weight: 2, arbitrary: fc.constantFrom(0, -1, 1) })),
        fmt: fc.constantFrom<undefined | string>(undefined, '', 'decimal', 'lowerRoman', 'upperRoman', 'lowerLetter', 'upperLetter', 'cardinalText'),
      }),
    },
  ),
  vAlign: fc.constantFrom<undefined | string>(undefined, 'top', 'center', 'bottom', 'both', 'middle', ''),
  titlePg: fc.oneof(
    { weight: 1, arbitrary: fc.constant(undefined) },
    { weight: 6, arbitrary: fc.record({ val: fc.constantFrom<undefined | string>(...ON_VALUES, ...OFF_VALUES) }) },
  ),
  decoys: fc.boolean(),
});

const layoutXml = (plan: LayoutPlan): string => {
  const c = plan.cols;
  // Look-alike elements nested inside an unrelated parent must never be read as section properties.
  const decoy = plan.decoys ? '<w:foo><w:type w:val="continuous"/><w:vAlign w:val="both"/><w:titlePg/><w:cols w:num="4" w:sep="1"/></w:foo>' : '';
  return (
    decoy +
    (c === undefined ? '' : `<w:cols${attr('num', c.num)}${attr('space', c.space)}${attr('sep', c.sep)}/>`) +
    (plan.type === undefined ? '' : `<w:type w:val="${plan.type}"/>`) +
    (plan.pgNumType === undefined ? '' : `<w:pgNumType${attr('start', plan.pgNumType.start)}${attr('fmt', plan.pgNumType.fmt)}/>`) +
    (plan.vAlign === undefined ? '' : `<w:vAlign w:val="${plan.vAlign}"/>`) +
    (plan.titlePg === undefined ? '' : `<w:titlePg${attr('val', plan.titlePg.val)}/>`)
  );
};

function expectedLayout(plan: LayoutPlan): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const num = intOf(plan.cols?.num);
  out.columns = num !== undefined && num > 0 ? num : 1;
  const space = intOf(plan.cols?.space);
  if (space !== undefined && space >= 0) out.columnGapPt = pt(space);
  const sep = plan.cols?.sep;
  if (sep !== undefined && !(SEP_FALSE as readonly string[]).includes(sep)) out.columnRule = true;
  if ((SECTION_TYPES as readonly string[]).includes(plan.type ?? '')) {
    out.sectionType = plan.type;
    if (plan.type === 'continuous') out.continuous = true;
  }
  const start = intOf(plan.pgNumType?.start);
  if (start !== undefined) out.pageNumberStart = start;
  const fmt = plan.pgNumType?.fmt;
  if (fmt !== undefined && fmt !== '') out.pageNumberFormat = fmt;
  if (plan.vAlign === 'top' || plan.vAlign === 'center' || plan.vAlign === 'bottom' || plan.vAlign === 'both') out.verticalAlign = plan.vAlign;
  const tp = plan.titlePg;
  out.differentFirstPage = tp !== undefined && !(OFF_VALUES as readonly (string | undefined)[]).includes(tp.val);
  return out;
}

const LAYOUT_KEYS = ['columns', 'columnGapPt', 'columnRule', 'sectionType', 'continuous', 'pageNumberStart', 'pageNumberFormat', 'verticalAlign', 'differentFirstPage'] as const;

oracleProperty({
  id: 'sections.columns-type-numbering-valign',
  owns: ['packages/core/src/formats/docx/sections.ts#parseSectPr'],
  law: {
    statement:
      'w:cols/@num (>0, default 1) is the column count, @space (>= 0 twips) the gap in pt, and @sep draws a rule unless it is 0/false/off; w:type selects one of the five section break types (continuous also sets the continuous flag, unknown values are dropped); pgNumType gives the page number start (any integer, zero included) and a non-empty format; w:vAlign is kept only for top/center/bottom/both; w:titlePg turns differentFirstPage on only when bare or a valid ST_OnOff true token (1/true/on); elements nested inside unrelated parents are ignored.',
    authority: 'ECMA-376 Part 1 §17.6.4 cols, §17.6.22 type (ST_SectionMark), §17.6.12 pgNumType, §17.6.23 vAlign, §17.10.6 titlePg, §17.17.4 ST_OnOff.',
    limits: 'Per-column widths (w:col) and equalWidth are not judged; neither is section-break semantics, only the parsed properties.',
  },
  histories: { arbitrary: arbLayout, runs: 400, fixedSeeds: [11, 2026, 7] },
  work: { ratio: 1 },
  model(plan: LayoutPlan) {
    return { expected: expectedLayout(plan) };
  },
  driver(plan: LayoutPlan, observe) {
    const root = parseXml(`<w:sectPr ${NS_DECL}>${layoutXml(plan)}</w:sectPr>`, 'word/document.xml');
    observe('setup', attempt(() => asData(parseSectPr(root).pageSetup)));
  },
  check(plan: LayoutPlan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observed(observations, 'setup') as Record<string, unknown> | undefined;
    const expected = expectedLayout(plan);
    if (actual === undefined || actual === null || typeof actual !== 'object' || 'threw' in actual) {
      return violation('setup', `parseSectPr failed: ${JSON.stringify(actual)}`, 'parseSectPr never throws');
    }
    for (const key of LAYOUT_KEYS) {
      if (canon(actual[key] ?? null) !== canon(expected[key] ?? null)) {
        return violation(key, `${key}: got ${JSON.stringify(actual[key])}, expected ${JSON.stringify(expected[key])} for ${JSON.stringify(plan)}`, 'section layout properties', {
          actual: actual[key] ?? null,
          expected: expected[key] ?? null,
        });
      }
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 3. parseSectPr → parseLineNumbering (w:lnNumType)
// ---------------------------------------------------------------------------------------------

interface LineNumberPlan {
  readonly present: boolean;
  readonly countBy: NumAttr;
  readonly start: NumAttr;
  readonly restart: undefined | string;
}

const arbLineNumbers: fc.Arbitrary<LineNumberPlan> = fc.record({
  present: fc.oneof({ weight: 1, arbitrary: fc.constant(false) }, { weight: 8, arbitrary: fc.constant(true) }),
  countBy: arbNum(fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 1, max: 20 }) }, { weight: 3, arbitrary: fc.constantFrom(0, -1, -5, 1, 2) })),
  start: arbNum(fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 1, max: 200 }) }, { weight: 3, arbitrary: fc.constantFrom(0, -1, -9, 1) })),
  restart: fc.constantFrom<undefined | string>(undefined, 'newPage', 'newSection', 'continuous', 'always', ''),
});

function expectedLineNumbering(plan: LineNumberPlan): Record<string, unknown> | null {
  if (!plan.present) return null;
  const countBy = intOf(plan.countBy);
  const start = intOf(plan.start);
  return {
    countBy: countBy !== undefined && countBy > 0 ? countBy : 1,
    start: start !== undefined && start >= 0 ? start : 1,
    restart: plan.restart === 'newSection' || plan.restart === 'continuous' ? plan.restart : 'newPage',
  };
}

oracleProperty({
  id: 'sections.line-numbering',
  owns: [
    'packages/core/src/formats/docx/sections.ts#parseLineNumbering',
    'packages/core/src/formats/docx/sections.ts#parseSectPr',
  ],
  law: {
    statement:
      'w:lnNumType yields {countBy, start, restart}: countBy is the positive interval (default and fallback 1), start the first number (default and fallback 1, zero allowed, negatives rejected), and restart is newSection or continuous when so written, otherwise newPage; a section without w:lnNumType has no line numbering.',
    authority: 'ECMA-376 Part 1 §17.6.8 lnNumType (countBy, start, restart, distance), §17.18.47 ST_LineNumberRestart.',
    limits: 'The distance attribute is not modelled; line numbers are only parsed, not placed.',
  },
  histories: { arbitrary: arbLineNumbers, runs: 300, fixedSeeds: [11, 2026, 7] },
  work: { ratio: 1 },
  model(plan: LineNumberPlan) {
    return { expected: expectedLineNumbering(plan) };
  },
  driver(plan: LineNumberPlan, observe) {
    const ln = plan.present ? `<w:lnNumType${attr('countBy', plan.countBy)}${attr('start', plan.start)}${attr('restart', plan.restart)}/>` : '';
    const root = parseXml(`<w:sectPr ${NS_DECL}>${ln}</w:sectPr>`, 'word/document.xml');
    observe('lineNumbering', attempt(() => asData(parseSectPr(root).pageSetup.lineNumbering)));
  },
  check(plan: LineNumberPlan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observed(observations, 'lineNumbering');
    const expected = expectedLineNumbering(plan);
    if (canon(actual) !== canon(expected)) {
      return violation('lineNumbering', `lnNumType ${JSON.stringify(plan)}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`, 'line numbering defaults and bounds', {
        actual,
        expected,
      });
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 4. parseSectPr → parsePageBorders (w:pgBorders)
// ---------------------------------------------------------------------------------------------

type BorderVal = 'single' | 'double' | 'dotted' | 'dashed' | 'thick' | 'nil' | 'none' | 'wave' | 'triple' | 'dotDash';

interface EdgePlan {
  readonly val: BorderVal | undefined;
  readonly sz: NumAttr;
  readonly color: undefined | string;
  readonly themeColor: undefined | 'accent1' | 'accent2' | 'bogus';
}

interface BorderPlan {
  readonly container: boolean;
  readonly themed: boolean;
  readonly top: EdgePlan | undefined;
  readonly right: EdgePlan | undefined;
  readonly bottom: EdgePlan | undefined;
  readonly left: EdgePlan | undefined;
  readonly duplicateTop: boolean;
  readonly decoyChildren: boolean;
}

const arbEdge: fc.Arbitrary<EdgePlan | undefined> = fc.oneof(
  { weight: 2, arbitrary: fc.constant(undefined) },
  {
    weight: 6,
    arbitrary: fc.record({
      val: fc.constantFrom<BorderVal | undefined>(undefined, 'single', 'double', 'dotted', 'dashed', 'thick', 'nil', 'none', 'wave', 'triple', 'dotDash'),
      sz: arbNum(fc.constantFrom(2, 4, 6, 12, 24)),
      color: fc.constantFrom<undefined | string>(undefined, 'auto', 'FF0000', '00ff7f', '123ABC'),
      themeColor: fc.constantFrom<undefined | 'accent1' | 'accent2' | 'bogus'>(undefined, undefined, 'accent1', 'accent2', 'bogus'),
    }),
  },
);

const arbBorders: fc.Arbitrary<BorderPlan> = fc.record({
  container: fc.oneof({ weight: 1, arbitrary: fc.constant(false) }, { weight: 9, arbitrary: fc.constant(true) }),
  themed: fc.boolean(),
  top: arbEdge,
  right: arbEdge,
  bottom: arbEdge,
  left: arbEdge,
  duplicateTop: fc.boolean(),
  decoyChildren: fc.boolean(),
});

const BORDER_STYLE: Record<BorderVal, 'none' | 'single' | 'double' | 'dotted' | 'dashed' | 'thick'> = {
  single: 'single',
  double: 'double',
  dotted: 'dotted',
  dashed: 'dashed',
  thick: 'thick',
  nil: 'none',
  none: 'none',
  wave: 'single',
  triple: 'double',
  dotDash: 'dashed',
};

const edgeXml = (side: string, e: EdgePlan): string =>
  `<w:${side}${attr('val', e.val)}${attr('sz', e.sz)}${attr('color', e.color)}${attr('themeColor', e.themeColor)}/>`;

function borderXml(plan: BorderPlan): string {
  if (!plan.container) return '';
  const parts: string[] = [];
  if (plan.decoyChildren) parts.push('<w:insideH w:val="single" w:sz="8" w:color="00FF00"/><w:offset w:val="single"/>');
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const e = plan[side];
    if (e !== undefined) parts.push(edgeXml(side, e));
    if (side === 'top' && plan.duplicateTop && e !== undefined) parts.push('<w:top w:val="thick" w:sz="48" w:color="000000"/>');
  }
  return `<w:pgBorders w:offsetFrom="page">${parts.join('')}</w:pgBorders>`;
}

function expectedBorders(plan: BorderPlan): Record<string, unknown> | null {
  if (!plan.container) return null;
  const out: Record<string, unknown> = {};
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const e = plan[side];
    if (e === undefined) continue;
    const style = BORDER_STYLE[e.val ?? 'single'];
    if (style === 'none') continue;
    const sz = intOf(e.sz);
    const edge: Record<string, unknown> = { style, widthPt: (sz ?? 4) / 8 };
    // A theme color that resolves wins over `w:color`; otherwise the literal color; `auto` means no explicit color.
    const themeHex = plan.themed && e.themeColor !== undefined ? ({ accent1: '#4472c4', accent2: '#ed7d31' } as Record<string, string>)[e.themeColor] : undefined;
    if (themeHex !== undefined) edge.color = themeHex;
    else if (e.color !== undefined && e.color !== 'auto') edge.color = `#${e.color.toLowerCase()}`;
    out[side] = edge;
  }
  return Object.keys(out).length > 0 ? out : null;
}

oracleProperty({
  id: 'sections.page-borders',
  owns: [
    'packages/core/src/formats/docx/sections.ts#parsePageBorders',
    'packages/core/src/formats/docx/sections.ts#parseSectPr',
  ],
  law: {
    statement:
      'w:pgBorders keeps the top/right/bottom/left edges that are visible (nil/none edges are dropped, the first of a duplicated edge wins, unrelated children are ignored), maps the line style, 1/8 pt width (default 0.5 pt) and a theme-or-literal color (auto means no color), and reports no page borders when no edge remains or the container is absent.',
    authority: 'ECMA-376 Part 1 §17.6.10 pgBorders, §17.3.4 border attributes (val, sz in eighths of a point, color, themeColor), §17.18.2 ST_Border.',
    limits: 'Border art, space (offset) and offsetFrom are not judged here.',
  },
  histories: { arbitrary: arbBorders, runs: 400, fixedSeeds: [11, 2026, 7] },
  work: { ratio: 1 },
  model(plan: BorderPlan) {
    return { expected: expectedBorders(plan) };
  },
  driver(plan: BorderPlan, observe) {
    const root = parseXml(`<w:sectPr ${NS_DECL}>${borderXml(plan)}</w:sectPr>`, 'word/document.xml');
    const extras: SectPrExtras = plan.themed ? { theme: THEME } : {};
    observe('borders', attempt(() => asData(parseSectPr(root, false, extras).pageSetup.pageBorders)));
  },
  check(plan: BorderPlan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observed(observations, 'borders');
    const expected = expectedBorders(plan);
    if (canon(actual) !== canon(expected)) {
      return violation('borders', `pgBorders ${JSON.stringify(plan)}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`, 'page border mapping', { actual, expected });
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 5. parseSectPr: header/footer references, absent sectPr, settings-derived extras
// ---------------------------------------------------------------------------------------------

interface RefPlan {
  readonly kind: 'header' | 'footer';
  readonly type: undefined | 'default' | 'first' | 'even' | 'odd' | 'Default';
  readonly rid: undefined | string;
}

interface ExtrasPlan {
  readonly sectPr: boolean;
  readonly refs: readonly RefPlan[];
  readonly evenAndOdd: boolean;
  readonly background: undefined | string;
  readonly tabStop: undefined | number;
  readonly autoHyphenation: undefined | boolean;
  readonly mirrorMargins: undefined | boolean;
}

const arbRef: fc.Arbitrary<RefPlan> = fc.record({
  kind: fc.constantFrom<'header' | 'footer'>('header', 'footer'),
  type: fc.constantFrom<RefPlan['type']>(undefined, 'default', 'first', 'even', 'default', 'first', 'even', 'odd', 'Default'),
  rid: fc.constantFrom<undefined | string>(undefined, 'rId1', 'rId2', 'rId3', 'rId4', 'rId5'),
});

const arbExtras: fc.Arbitrary<ExtrasPlan> = fc.record({
  sectPr: fc.oneof({ weight: 1, arbitrary: fc.constant(false) }, { weight: 3, arbitrary: fc.constant(true) }),
  refs: fc.array(arbRef, { maxLength: 8 }),
  evenAndOdd: fc.boolean(),
  background: fc.constantFrom<undefined | string>(undefined, '#ffeecc', '#000000'),
  tabStop: fc.constantFrom<undefined | number>(undefined, 36, 18, 0),
  autoHyphenation: fc.constantFrom<undefined | boolean>(undefined, true, false),
  mirrorMargins: fc.constantFrom<undefined | boolean>(undefined, true, false),
});

function expectedExtras(plan: ExtrasPlan): Record<string, unknown> {
  const refs = (kind: 'header' | 'footer'): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!plan.sectPr) return out;
    for (const r of plan.refs) {
      if (r.kind !== kind || r.rid === undefined) continue;
      const type = r.type ?? 'default';
      if (type === 'default' || type === 'first' || type === 'even') out[type] = r.rid;
    }
    return out;
  };
  const setup: Record<string, unknown> = {
    widthPt: 612,
    heightPt: 792,
    orientation: 'portrait',
    marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
    headerDistancePt: 36,
    footerDistancePt: 36,
    columns: 1,
    differentFirstPage: false,
    evenAndOddHeaders: plan.evenAndOdd,
  };
  if (plan.background !== undefined) setup.backgroundColor = plan.background;
  if (plan.tabStop !== undefined) setup.defaultTabStopPt = plan.tabStop;
  if (plan.autoHyphenation !== undefined) setup.autoHyphenation = plan.autoHyphenation;
  if (plan.mirrorMargins !== undefined) setup.mirrorMargins = plan.mirrorMargins;
  return { setup, headerRefs: refs('header'), footerRefs: refs('footer') };
}

oracleProperty({
  id: 'sections.references-and-extras',
  owns: [
    'packages/core/src/formats/docx/sections.ts#parseSectPr',
    'packages/core/src/formats/docx/sections.ts#readRefs',
  ],
  law: {
    statement:
      'w:headerReference / w:footerReference elements give the default, first and even header/footer relationship ids (a missing type means default, a later reference of the same type replaces an earlier one, references without r:id or with another type are skipped, headers and footers never mix); a document without a final sectPr gets the US Letter defaults; the document-level extras (background color, default tab stop, auto-hyphenation, mirror margins) and the even/odd flag are carried onto the page setup exactly when supplied, and the returned page setup never aliases the shared defaults.',
    authority: 'ECMA-376 Part 1 §17.10.5 headerReference, §17.10.2 footerReference, §17.10.1 ST_HdrFtr, §17.6.17 sectPr; §17.15.1 settings (defaultTabStop, autoHyphenation, mirrorMargins).',
    limits: 'Which header applies to which page is the paginator’s job; only references are parsed here.',
  },
  histories: { arbitrary: arbExtras, runs: 300, fixedSeeds: [11, 2026, 7] },
  work: { ratio: 1 },
  model(plan: ExtrasPlan) {
    return { expected: expectedExtras(plan) };
  },
  driver(plan: ExtrasPlan, observe) {
    const refsXml = plan.refs.map((r) => `<w:${r.kind}Reference${attr('type', r.type)}${r.rid === undefined ? '' : ` r:id="${r.rid}"`}/>`).join('');
    const root = plan.sectPr ? parseXml(`<w:sectPr ${NS_DECL}>${refsXml}</w:sectPr>`, 'word/document.xml') : undefined;
    const extras: SectPrExtras = {
      ...(plan.background !== undefined ? { backgroundColor: plan.background } : {}),
      ...(plan.tabStop !== undefined ? { defaultTabStopPt: plan.tabStop } : {}),
      ...(plan.autoHyphenation !== undefined ? { autoHyphenation: plan.autoHyphenation } : {}),
      ...(plan.mirrorMargins !== undefined ? { mirrorMargins: plan.mirrorMargins } : {}),
    };
    const parsed = attempt(() => parseSectPr(root, plan.evenAndOdd, extras));
    if (parsed === undefined || 'threw' in parsed) {
      observe('parsed', asData(parsed));
      return;
    }
    observe('parsed', asData({ setup: parsed.pageSetup, headerRefs: parsed.headerRefs, footerRefs: parsed.footerRefs }));
    // Defensive copy: scribbling on the returned margins must not leak into the next result.
    {
      const defaults = DEFAULT_PAGE_SETUP.marginsPt as { top: number };
      try {
        (parsed.pageSetup.marginsPt as { top: number }).top = 999;
        observe('defaultsAfterMutation', attempt(() => asData(parseSectPr(root, plan.evenAndOdd, extras).pageSetup.marginsPt)));
        observe('sharedDefaultTop', defaults.top);
      } finally {
        defaults.top = 72;
      }
    }
  },
  check(plan: ExtrasPlan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observed(observations, 'parsed');
    const expected = asData(expectedExtras(plan));
    if (canon(actual) !== canon(expected)) {
      return violation('parsed', `references/extras differ for ${JSON.stringify(plan)}`, 'sectPr references and extras', { actual, expected });
    }
    const sharedTop = observed(observations, 'sharedDefaultTop');
    if (sharedTop !== 72) {
      return violation('sharedDefaultTop', `shared DEFAULT_PAGE_SETUP margin was overwritten: ${JSON.stringify(sharedTop)}`, 'returned setup never aliases the defaults');
    }
    const again = observed(observations, 'defaultsAfterMutation') as { top?: number } | undefined;
    if (!plan.sectPr && again?.top !== 72) {
      return violation('defaultsAfterMutation', `second parse saw ${JSON.stringify(again)}`, 'fresh margins on each call');
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 6. Settings toggles, default tab stop, footnote/endnote numbering
// ---------------------------------------------------------------------------------------------

interface SettingsPlan {
  readonly root: boolean;
  readonly toggleName: 'autoHyphenation' | 'mirrorMargins';
  readonly toggle: undefined | { readonly val: undefined | string };
  readonly decoyToggle: boolean;
  readonly tabStop: undefined | { readonly val: NumAttr };
  readonly footnote: NotePlan;
  readonly endnote: NotePlan;
  readonly asSectPr: boolean;
}

type NotePlan = undefined | { readonly numFmt: undefined | string; readonly numStart: NumAttr; readonly numRestart: undefined | string; readonly decoys: boolean };

const arbNote: fc.Arbitrary<NotePlan> = fc.oneof(
  { weight: 2, arbitrary: fc.constant(undefined) },
  {
    weight: 6,
    arbitrary: fc.record({
      numFmt: fc.constantFrom<undefined | string>(undefined, '', 'decimal', 'lowerRoman', 'upperLetter', 'chicago'),
      numStart: arbNum(fc.oneof({ weight: 3, arbitrary: fc.integer({ min: 1, max: 99 }) }, { weight: 2, arbitrary: fc.constantFrom(0, -3, 1) })),
      numRestart: fc.constantFrom<undefined | string>(undefined, 'continuous', 'eachSect', 'eachPage', 'always', ''),
      decoys: fc.boolean(),
    }),
  },
);

const arbSettings: fc.Arbitrary<SettingsPlan> = fc.record({
  root: fc.oneof({ weight: 1, arbitrary: fc.constant(false) }, { weight: 6, arbitrary: fc.constant(true) }),
  toggleName: fc.constantFrom<'autoHyphenation' | 'mirrorMargins'>('autoHyphenation', 'mirrorMargins'),
  toggle: fc.oneof({ weight: 2, arbitrary: fc.constant(undefined) }, { weight: 6, arbitrary: fc.record({ val: fc.constantFrom<undefined | string>(...ON_VALUES, ...OFF_VALUES) }) }),
  decoyToggle: fc.boolean(),
  tabStop: fc.oneof(
    { weight: 2, arbitrary: fc.constant(undefined) },
    { weight: 6, arbitrary: fc.record({ val: arbNum(fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 1, max: 4000 }) }, { weight: 3, arbitrary: fc.constantFrom(0, -1, -720, 720, 1) })) }) },
  ),
  footnote: arbNote,
  endnote: arbNote,
  asSectPr: fc.boolean(),
});

const noteXml = (name: 'footnotePr' | 'endnotePr', n: NotePlan): string => {
  if (n === undefined) return '';
  const dec = n.decoys ? '<w:foo><w:numFmt w:val="hebrew1"/></w:foo>' : '';
  return `<w:${name}>${dec}${n.numFmt === undefined ? '' : `<w:numFmt w:val="${n.numFmt}"/>`}${n.numStart === undefined ? '' : `<w:numStart w:val="${n.numStart}"/>`}${
    n.numRestart === undefined ? '' : `<w:numRestart w:val="${n.numRestart}"/>`
  }</w:${name}>`;
};

function expectedNote(n: NotePlan): Record<string, unknown> | null {
  if (n === undefined) return null;
  const out: Record<string, unknown> = {};
  if (n.numFmt !== undefined && n.numFmt !== '') out.numFmt = n.numFmt;
  const start = intOf(n.numStart);
  if (start !== undefined) out.numStart = start;
  if (n.numRestart === 'continuous' || n.numRestart === 'eachSect' || n.numRestart === 'eachPage') out.numRestart = n.numRestart;
  return Object.keys(out).length > 0 ? out : null;
}

function expectedSettings(plan: SettingsPlan): Record<string, unknown> {
  const toggleOn = plan.toggle === undefined ? null : !(OFF_VALUES as readonly (string | undefined)[]).includes(plan.toggle.val);
  const twips = intOf(plan.tabStop?.val);
  return {
    toggle: plan.root ? toggleOn : null,
    tabStop: plan.root && twips !== undefined && twips > 0 ? pt(twips) : null,
    footnote: expectedNote(plan.root ? plan.footnote : undefined) ?? {},
    endnote: expectedNote(plan.root ? plan.endnote : undefined) ?? {},
    footnoteDirect: plan.root ? expectedNote(plan.footnote) : null,
  };
}

oracleProperty({
  id: 'sections.settings-and-note-numbering',
  owns: [
    'packages/core/src/formats/docx/sections.ts#parseSettingsToggle',
    'packages/core/src/formats/docx/sections.ts#parseDefaultTabStop',
    'packages/core/src/formats/docx/sections.ts#parseNoteNumbering',
    'packages/core/src/formats/docx/sections.ts#parseNoteProps',
  ],
  law: {
    statement:
      'A w:settings toggle is undefined when the setting (or the whole part) is absent, false for val 0/false/off and true otherwise (a bare element is on); w:defaultTabStop is a positive twips value in pt and otherwise undefined; footnotePr/endnotePr give a non-empty numFmt, an integer numStart and a numRestart of continuous/eachSect/eachPage, parse to nothing when they set none of them, and parseNoteProps keeps footnote and endnote apart, using {} for a missing or empty one.',
    authority: 'ECMA-376 Part 1 §17.15.1.10 autoHyphenation, §17.15.1.57 mirrorMargins, §17.15.1.25 defaultTabStop, §17.11.12 footnotePr, §17.11.5 endnotePr, §17.11.18 numFmt/numStart/numRestart, §17.17.4 ST_OnOff.',
    limits: 'Which section a note property applies to is decided by the DOCX reader, not by these parsers.',
  },
  histories: { arbitrary: arbSettings, runs: 400, fixedSeeds: [11, 2026, 7] },
  work: { ratio: 1 },
  model(plan: SettingsPlan) {
    return { expected: expectedSettings(plan) };
  },
  driver(plan: SettingsPlan, observe) {
    const toggleXml = plan.toggle === undefined ? '' : `<w:${plan.toggleName}${attr('val', plan.toggle.val)}/>`;
    const decoy = plan.decoyToggle ? `<w:compat><w:${plan.toggleName} w:val="1"/><w:defaultTabStop w:val="999"/></w:compat>` : '';
    const tab = plan.tabStop === undefined ? '' : `<w:defaultTabStop${attr('val', plan.tabStop.val)}/>`;
    const xml = `<w:settings ${NS_DECL}>${decoy}${toggleXml}${tab}${noteXml('footnotePr', plan.footnote)}${noteXml('endnotePr', plan.endnote)}</w:settings>`;
    const root: XmlElement | undefined = plan.root ? parseXml(xml, 'word/settings.xml') : undefined;
    observe('toggle', attempt(() => parseSettingsToggle(root, plan.toggleName) ?? null));
    observe('tabStop', attempt(() => parseDefaultTabStop(root) ?? null));
    observe('notes', attempt(() => asData(parseNoteProps(root))));
    const fn = root === undefined ? undefined : parseXml(`<w:holder ${NS_DECL}>${noteXml('footnotePr', plan.footnote)}</w:holder>`, 'word/document.xml').children.find((c): c is XmlElement => c.type === 'element');
    observe('footnoteDirect', attempt(() => asData(parseNoteNumbering(fn)) ?? null));
    observe('noElement', attempt(() => parseNoteNumbering(undefined) ?? null));
  },
  check(plan: SettingsPlan, observations: ReadonlyArray<Observation>): Verdict {
    const expected = expectedSettings(plan);
    const actual = {
      toggle: observed(observations, 'toggle'),
      tabStop: observed(observations, 'tabStop'),
      footnote: (observed(observations, 'notes') as { footnote?: unknown } | undefined)?.footnote,
      endnote: (observed(observations, 'notes') as { endnote?: unknown } | undefined)?.endnote,
      footnoteDirect: observed(observations, 'footnoteDirect'),
    };
    for (const key of Object.keys(expected)) {
      if (key === 'footnoteDirect') continue;
      if (canon((actual as Record<string, unknown>)[key]) !== canon(expected[key])) {
        return violation(key, `${key}: got ${JSON.stringify((actual as Record<string, unknown>)[key])}, expected ${JSON.stringify(expected[key])} for ${JSON.stringify(plan)}`, 'settings parsing', {
          actual: (actual as Record<string, unknown>)[key],
          expected: expected[key],
        });
      }
    }
    if (plan.root && canon(actual.footnoteDirect) !== canon(expected.footnoteDirect)) {
      return violation('footnoteDirect', `parseNoteNumbering got ${JSON.stringify(actual.footnoteDirect)}, expected ${JSON.stringify(expected.footnoteDirect)}`, 'note numbering');
    }
    if (observed(observations, 'noElement') !== null) return violation('noElement', 'parseNoteNumbering(undefined) must be undefined', 'absent element');
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 7. parseDocumentBackground
// ---------------------------------------------------------------------------------------------

interface BackgroundPlan {
  readonly background: 'absent' | 'present' | 'nested';
  readonly color: undefined | string;
  readonly themeColor: undefined | string;
  readonly themeTint: undefined | string;
  readonly themeShade: undefined | string;
  readonly theme: boolean;
}

const arbBackground: fc.Arbitrary<BackgroundPlan> = fc.record({
  background: fc.constantFrom<'absent' | 'present' | 'nested'>('absent', 'present', 'present', 'present', 'present', 'nested'),
  color: fc.constantFrom<undefined | string>(undefined, 'auto', 'FFFFFF', 'ffeecc', '#0A0B0C', '123', 'ZZZZZZ', 'red;x', '12345678', ''),
  themeColor: fc.constantFrom<undefined | string>(undefined, undefined, 'accent1', 'accent2', 'bogus'),
  themeTint: fc.constantFrom<undefined | string>(undefined, undefined, '00'),
  themeShade: fc.constantFrom<undefined | string>(undefined, undefined, '00'),
  theme: fc.boolean(),
});

function expectedBackground(plan: BackgroundPlan): string | null {
  if (plan.background !== 'present') return null;
  const slot = plan.theme && plan.themeColor !== undefined ? ({ accent1: '4472c4', accent2: 'ed7d31' } as Record<string, string>)[plan.themeColor] : undefined;
  if (slot !== undefined) {
    // tint=00 is white and shade=00 black (§20.1.2.3.34 / .35); shade is applied after tint.
    if (plan.themeShade === '00') return '#000000';
    if (plan.themeTint === '00') return '#ffffff';
    return `#${slot}`;
  }
  const raw = plan.color?.replace(/^#/, '');
  if (raw === undefined || raw.toLowerCase() === 'auto') return null;
  return /^[0-9a-fA-F]{6}$/.test(raw) ? `#${raw.toLowerCase()}` : null;
}

oracleProperty({
  id: 'sections.document-background',
  owns: ['packages/core/src/formats/docx/sections.ts#parseDocumentBackground'],
  law: {
    statement:
      'The page background is the w:document/w:background color as lowercase #rrggbb: a theme color that resolves in the supplied theme wins over w:color (tint 00 gives white, shade 00 black); otherwise a six-digit hex w:color is used (a leading # is tolerated); auto, malformed or missing colors, an unresolved theme slot without a usable fallback, a missing w:background, or a w:background nested deeper than a direct child give no background, so nothing but #rrggbb can reach a style attribute.',
    authority: 'ECMA-376 Part 1 §17.2.1 background (color, themeColor, themeTint, themeShade), §17.18.38 ST_HexColor; ECMA-376 Part 1 §20.1.2.3.34/35 tint and shade.',
    limits: 'Background fills (VML gradients, w:bgPict) and the displayBackgroundShape setting are not judged.',
  },
  histories: { arbitrary: arbBackground, runs: 400, fixedSeeds: [11, 2026, 7] },
  work: { ratio: 1 },
  model(plan: BackgroundPlan) {
    return { expected: expectedBackground(plan) };
  },
  driver(plan: BackgroundPlan, observe) {
    const bg = `<w:background${attr('color', plan.color)}${attr('themeColor', plan.themeColor)}${attr('themeTint', plan.themeTint)}${attr('themeShade', plan.themeShade)}/>`;
    const body = plan.background === 'present' ? bg : plan.background === 'nested' ? `<w:body>${bg}</w:body>` : '';
    const root = parseXml(`<w:document ${NS_DECL}>${body}</w:document>`, 'word/document.xml');
    const bgCtx = {
      theme: plan.theme ? THEME : undefined,
      archive: {} as never,
      rels: { byId: new Map(), byType: new Map() },
      partPath: 'word/document.xml',
      assets: {},
      diagnostics: { warn: () => {}, info: () => {} } as never,
    };
    observe(
      'background',
      attempt(() => parseDocumentBackground(root, bgCtx)?.backgroundColor ?? null),
    );
  },
  check(plan: BackgroundPlan, observations: ReadonlyArray<Observation>): Verdict {
    const actual = observed(observations, 'background');
    const expected = expectedBackground(plan);
    if (actual !== expected) {
      return violation('background', `background ${JSON.stringify(plan)}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`, 'background color resolution and sanitization', { actual, expected });
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------------------------
// 8. loadHeaderFooter / loadPart
// ---------------------------------------------------------------------------------------------

type RelState = 'ok' | 'sharedWithPrevious' | 'unresolved' | 'partMissing' | 'noRel';

interface HeaderPlan {
  readonly refs: { readonly default: undefined | RelState; readonly first: undefined | RelState; readonly even: undefined | RelState };
  readonly precached: undefined | 'default' | 'first' | 'even';
  readonly upperCasePath: boolean;
  /** Each header part carries its own `_rels` part with one image relationship. */
  readonly partRels: boolean;
}

const arbRelState = fc.constantFrom<undefined | RelState>(undefined, 'ok', 'ok', 'sharedWithPrevious', 'unresolved', 'partMissing', 'noRel');
const arbHeaderPlan: fc.Arbitrary<HeaderPlan> = fc.record({
  refs: fc.record({ default: arbRelState, first: arbRelState, even: arbRelState }),
  precached: fc.constantFrom<undefined | 'default' | 'first' | 'even'>(undefined, undefined, undefined, 'default', 'first', 'even'),
  upperCasePath: fc.boolean(),
  partRels: fc.boolean(),
});

const SLOTS = ['default', 'first', 'even'] as const;
type Slot = (typeof SLOTS)[number];

interface HeaderModel {
  readonly slots: Record<Slot, string | null>;
  readonly present: boolean;
  readonly parseCalls: readonly string[];
  readonly warnings: number;
  /** Slots that resolved to the same part path as the default slot. */
  readonly sharesDefault: boolean;
}

/** relationship id for a slot in a plan */
const relIdOf = (slot: Slot): string => `rId-${slot}`;
/** `sharedWithPrevious` makes a slot point at the default slot's part, to exercise the per-part cache. */
const pathOf = (slot: Slot, state: RelState): string => `word/${state === 'sharedWithPrevious' ? 'default' : slot}.xml`;

/** Parts present in the package: exactly those a slot in state ok / sharedWithPrevious brings along. */
function existingParts(plan: HeaderPlan): Set<string> {
  const out = new Set<string>();
  for (const slot of SLOTS) {
    const state = plan.refs[slot];
    if (state === 'ok' || state === 'sharedWithPrevious') out.add(pathOf(slot, state));
  }
  return out;
}

function expectedHeaders(plan: HeaderPlan): HeaderModel {
  const slots: Record<Slot, string | null> = { default: null, first: null, even: null };
  const parseCalls: string[] = [];
  const existing = existingParts(plan);
  const cached = new Map<string, string>();
  if (plan.precached !== undefined) {
    const state = plan.refs[plan.precached];
    if (state === 'ok' || state === 'sharedWithPrevious') cached.set(pathOf(plan.precached, state), 'cached');
  }
  let warnings = 0;
  const paths: Record<Slot, string | null> = { default: null, first: null, even: null };
  for (const slot of SLOTS) {
    const state = plan.refs[slot];
    if (state === undefined) continue;
    const path = pathOf(slot, state);
    if (state === 'noRel' || state === 'unresolved' || !existing.has(path)) {
      warnings += 1;
      continue;
    }
    paths[slot] = path;
    const hit = cached.get(path);
    if (hit !== undefined) {
      slots[slot] = hit;
      continue;
    }
    parseCalls.push(`${path}|${path}|${plan.partRels}`);
    cached.set(path, `parsed:${path}`);
    slots[slot] = `parsed:${path}`;
  }
  return {
    slots,
    present: SLOTS.some((s) => slots[s] !== null),
    parseCalls,
    warnings,
    sharesDefault: paths.default !== null && paths.default === paths.first,
  };
}

function buildContext(plan: HeaderPlan): { ctx: DocxContext; calls: string[] } {
  const parts = new Map<string, Uint8Array>();
  const lowerIndex = new Map<string, string>();
  const addPart = (path: string): void => {
    parts.set(path, new TextEncoder().encode(`<w:hdr ${NS_DECL}><w:p/></w:hdr>`));
    lowerIndex.set(path.toLowerCase(), path);
  };
  const byId = new Map<string, Relationship>();
  const all: Relationship[] = [];
  for (const slot of SLOTS) {
    const state = plan.refs[slot];
    if (state === undefined || state === 'noRel') continue;
    const id = relIdOf(slot);
    const partPath = pathOf(slot, state);
    const rel: Relationship =
      state === 'unresolved'
        ? { id, type: `${R_NS}/header`, target: 'https://example.com/h.xml', targetMode: 'External' }
        : { id, type: `${R_NS}/header`, target: partPath.slice('word/'.length), targetMode: 'Internal', partPath };
    byId.set(id, rel);
    all.push(rel);
  }
  for (const path of existingParts(plan)) {
    addPart(plan.upperCasePath ? path.toUpperCase() : path);
    if (plan.partRels) {
      const relsPath = `word/_rels/${path.slice('word/'.length)}.rels`;
      const stored = plan.upperCasePath ? relsPath.toUpperCase() : relsPath;
      parts.set(
        stored,
        new TextEncoder().encode(
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg" Type="${R_NS}/image" Target="media/i.png"/></Relationships>`,
        ),
      );
      lowerIndex.set(stored.toLowerCase(), stored);
    }
  }
  const rels: RelationshipSet = { sourcePart: 'word/document.xml', byId, all };
  const headerFooterCache = new Map<string, BlockNode[]>();
  if (plan.precached !== undefined) {
    const state = plan.refs[plan.precached];
    if (state === 'ok' || state === 'sharedWithPrevious') headerFooterCache.set(pathOf(plan.precached, state), [textBlock('cached')]);
  }
  const ctx: DocxContext = {
    archive: { parts, totalBytes: 0, lowerIndex },
    theme: undefined,
    styles: emptyStyleSheet(),
    numbering: new NumberingState(EMPTY_NUMBERING),
    diagnostics: new DiagnosticCollector(),
    assets: {},
    counters: { footnote: 0, endnote: 0, paragraph: 0, section: 0, footnoteInSection: 0, endnoteInSection: 0 },
    headerFooterCache,
    partPath: 'word/document.xml',
    rels,
    table: undefined,
    fieldStack: [],
    activeCommentIds: new Set<string>(),
  };
  return { ctx, calls: [] };
}

function textBlock(text: string): BlockNode {
  return { kind: 'paragraph', style: { spaceBeforePt: 0, spaceAfterPt: 0 }, pagination: { widowControl: true }, children: [{ kind: 'text', text, style: {} }] };
}

const textOfBlocks = (blocks: readonly BlockNode[] | undefined): string | null => {
  const first = blocks?.[0];
  if (first === undefined || first.kind !== 'paragraph') return null;
  const run = first.children[0];
  return run !== undefined && run.kind === 'text' ? run.text : null;
};

oracleProperty({
  id: 'sections.header-footer-loading',
  owns: [
    'packages/core/src/formats/docx/sections.ts#loadHeaderFooter',
    'packages/core/src/formats/docx/sections.ts#loadPart',
  ],
  law: {
    statement:
      'loadHeaderFooter loads the default, first and even header/footer parts a section references: a reference whose relationship is missing, external or points at a part that is not in the package is skipped with exactly one MISSING_PART warning and the other slots still load; each part is parsed once and cached by path (two slots naming one part share the blocks, and a cache hit is never re-parsed); the part is parsed with its own part path; and a section with no resolvable slot has no header/footer set.',
    authority: 'ECMA-376 Part 1 §17.10.5 headerReference / §17.10.2 footerReference (default, first, even), §11.3.8 header/footer parts, OPC §9.3 (part name case-insensitivity).',
    limits: 'The content of the header (blocks) is produced by the caller-supplied block parser and is not judged here.',
  },
  histories: { arbitrary: arbHeaderPlan, runs: 300, fixedSeeds: [11, 2026, 7] },
  work: { ratio: 1 },
  model(plan: HeaderPlan) {
    const m = expectedHeaders(plan);
    return { expected: { slots: m.slots, present: m.present, parseCalls: m.parseCalls, warnings: m.warnings } };
  },
  driver(plan: HeaderPlan, observe) {
    const { ctx } = buildContext(plan);
    const calls: string[] = [];
    const parseBlocks = (container: XmlElement, partCtx: DocxContext): BlockNode[] => {
      calls.push(`${partCtx.partPath}|${partCtx.rels.sourcePart}|${partCtx.rels.byId.has('rIdImg')}`);
      return [textBlock(`parsed:${partCtx.partPath}:${container.localName}`)];
    };
    const refs = {
      ...(plan.refs.default !== undefined ? { default: relIdOf('default') } : {}),
      ...(plan.refs.first !== undefined ? { first: relIdOf('first') } : {}),
      ...(plan.refs.even !== undefined ? { even: relIdOf('even') } : {}),
    };
    const result = attempt(() => loadHeaderFooter(refs, ctx, parseBlocks));
    if (result !== undefined && 'threw' in result) {
      observe('result', result);
      return;
    }
    observe('result', {
      present: result !== undefined,
      default: textOfBlocks(result?.defaultBlocks),
      first: textOfBlocks(result?.firstBlocks),
      even: textOfBlocks(result?.evenBlocks),
      keys: result === undefined ? [] : Object.keys(result).sort(),
      shared: result?.defaultBlocks !== undefined && result.defaultBlocks === result.firstBlocks,
    });
    observe('calls', calls);
    observe(
      'warnings',
      ctx.diagnostics.toArray().map((d) => `${d.severity}:${d.code}:${d.count}`),
    );
  },
  check(plan: HeaderPlan, observations: ReadonlyArray<Observation>): Verdict {
    const m = expectedHeaders(plan);
    const result = observed(observations, 'result') as Record<string, unknown> | undefined;
    if (result === undefined || 'threw' in result) return violation('result', `loadHeaderFooter threw: ${JSON.stringify(result)}`, 'never throws');
    const norm = (v: string | null): string | null => (v === null ? null : v.replace(/^parsed:([^:]*):.*$/, 'parsed:$1'));
    const want = { present: m.present, default: m.slots.default, first: m.slots.first, even: m.slots.even };
    const got = { present: result.present, default: norm(result.default as string | null), first: norm(result.first as string | null), even: norm(result.even as string | null) };
    if (canon(got) !== canon(want)) {
      return violation('result', `slots differ for ${JSON.stringify(plan)}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`, 'header/footer slots', { actual: got, expected: want });
    }
    const wantKeys = SLOTS.filter((s) => m.slots[s] !== null)
      .map((s) => `${s}Blocks`)
      .sort();
    if (canon(result.keys) !== canon(wantKeys)) {
      return violation('keys', `result keys ${JSON.stringify(result.keys)}, expected ${JSON.stringify(wantKeys)}`, 'only loaded slots are present');
    }
    const calls = observed(observations, 'calls');
    if (canon(calls) !== canon(m.parseCalls)) {
      return violation('calls', `parse calls ${JSON.stringify(calls)}, expected ${JSON.stringify(m.parseCalls)}`, 'each part parsed once, cache hits never re-parsed', { actual: calls, expected: m.parseCalls });
    }
    const warnings = observed(observations, 'warnings') as string[] | undefined;
    const wantWarnings = m.warnings === 0 ? [] : [`warning:MISSING_PART:${m.warnings}`];
    if (canon(warnings) !== canon(wantWarnings)) {
      return violation('warnings', `diagnostics ${JSON.stringify(warnings)}, expected ${JSON.stringify(wantWarnings)}`, 'one MISSING_PART warning per unresolved reference', { actual: warnings, expected: wantWarnings });
    }
    if (result.shared !== m.sharesDefault) {
      return violation('shared', `blocks shared between default and first: ${String(result.shared)}, expected ${String(m.sharesDefault)}`, 'one part, one parse, shared blocks');
    }
    return pass;
  },
});
