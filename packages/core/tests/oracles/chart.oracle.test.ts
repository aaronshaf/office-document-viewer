import fc from 'fast-check';
import { oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { parseChartPart, parseChartPartDetailed, type ChartMeta } from '../../src/formats/docx/chart.js';
import type { Theme } from '../../src/formats/ooxml/theme.js';

// ---------------------------------------------------------------------------------------------
// Vocabulary
//
// Every history is plain data: a chart is described (groups, series, cached points, colors, titles)
// and the same description is serialised to ChartML for production and evaluated by a model written
// from the ECMA-376 §21.2 rules, never from the production branches.
// ---------------------------------------------------------------------------------------------

const C_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const DECOY_NS = 'urn:decoy';
const MAX_POINTS = 10_000;

/** Canonical, comparable form of a value: sorted keys, `undefined` properties dropped. */
function canon(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canon);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canon(v);
    }
    return out;
  }
  return value;
}

const canonJson = (v: unknown): string => JSON.stringify(canon(v));

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Production must never throw on any chart XML: a throw is data so a law judges it. */
function attempt<T>(fn: () => T): T | { readonly threw: string } {
  try {
    return fn();
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

const NO_CHART = '<no chart>';
const resultView = (r: unknown): unknown => (r === undefined ? NO_CHART : r);

const THEME: Theme = {
  colors: { dk1: '000000', lt1: 'FFFFFF', accent1: '4472C4', accent2: 'ED7D31' },
  majorFont: {},
  minorFont: {},
};

// ---------------------------------------------------------------------------------------------
// Cached points
// ---------------------------------------------------------------------------------------------

/** One `c:pt`: `idx` as spelled in the file and the `c:v` text (`undefined`: no `c:v` element). */
interface Pt {
  readonly idx: string | undefined;
  readonly v: string | undefined;
}

type Form = 'strRef' | 'numRef' | 'strLit' | 'numLit' | 'multi';
const FORM_PRIORITY: readonly Form[] = ['strRef', 'numRef', 'strLit', 'numLit', 'multi'];

/** One way of spelling a `c:cat` / `c:val` / `c:xVal` / `c:yVal`; `cache: false` leaves out the cache element. */
interface HolderEntry {
  readonly form: Form;
  readonly pts: readonly Pt[];
  readonly levels: readonly (readonly Pt[])[];
  readonly cache: boolean;
}

/** A holder lists the spellings present; `[]` is an empty holder element. */
type Holder = readonly HolderEntry[];

/** `c:pt/@idx` spellings and the position they mean (`null`: not a valid index, so the next sequential one). */
const IDX_SPELLINGS: ReadonlyArray<readonly [string, number | null]> = [
  ['0', 0],
  ['1', 1],
  ['2', 2],
  ['3', 3],
  ['5', 5],
  ['7', 7],
  ['9999', MAX_POINTS - 1],
  ['10000', MAX_POINTS],
  ['10001', MAX_POINTS + 1],
  ['4000000000', 4_000_000_000],
  ['-1', null],
  ['1.5', null],
  ['abc', null],
];

const idxOf = (spelling: string | undefined): number | null => {
  if (spelling === undefined) return null;
  const hit = IDX_SPELLINGS.find(([s]) => s === spelling);
  if (hit === undefined) throw new Error(`unmodelled idx ${spelling}`);
  return hit[1];
};

const arbIdx = fc.oneof(
  { weight: 6, arbitrary: fc.constant<string | undefined>(undefined) },
  { weight: 12, arbitrary: fc.constantFrom('0', '1', '2', '3', '5', '7') },
  { weight: 1, arbitrary: fc.constantFrom('9999', '10000', '10001', '4000000000') },
  { weight: 2, arbitrary: fc.constantFrom('-1', '1.5', 'abc') },
);

const TEXT_V = ['Q1', ' Q2 ', '', ' ', 'a&b<c>"d"', '2020', '1.5', 'é', 'x'] as const;
const NUM_V = ['1', '2.5', '-3', ' 7 ', '1e3', '.5', '3.', 'abc', 'NaN', 'Infinity', '-Infinity', '', '1,5', '1e999', '0', '10'] as const;

const arbPt = (pool: readonly string[]): fc.Arbitrary<Pt> =>
  fc.record({ idx: arbIdx, v: fc.option(fc.constantFrom(...pool), { nil: undefined, freq: 10 }) });
const arbPts = (pool: readonly string[]): fc.Arbitrary<Pt[]> => fc.array(arbPt(pool), { maxLength: 5 });

const arbHolderEntry = (pool: readonly string[]): fc.Arbitrary<HolderEntry> =>
  fc.record({
    form: fc.constantFrom<Form>(...FORM_PRIORITY),
    pts: arbPts(pool),
    levels: fc.array(arbPts(pool), { maxLength: 2 }),
    cache: fc.oneof({ weight: 5, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  });

const arbHolder = (pool: readonly string[]): fc.Arbitrary<Holder> =>
  fc.uniqueArray(arbHolderEntry(pool), { maxLength: 3, selector: (e) => e.form });

const ptXml = (p: Pt): string => `<c:pt${p.idx === undefined ? '' : ` idx="${esc(p.idx)}"`}>${p.v === undefined ? '' : `<c:v>${esc(p.v)}</c:v>`}</c:pt>`;
const ptsXml = (pts: readonly Pt[]): string => pts.map(ptXml).join('');

function holderXml(tag: string, holder: Holder | undefined): string {
  if (holder === undefined) return '';
  const inner = holder
    .map((e) => {
      switch (e.form) {
        case 'strRef':
          return `<c:strRef><c:f>Sheet1!$A$1</c:f>${e.cache ? `<c:strCache><c:ptCount val="${e.pts.length}"/>${ptsXml(e.pts)}</c:strCache>` : ''}</c:strRef>`;
        case 'numRef':
          return `<c:numRef><c:f>Sheet1!$B$1</c:f>${e.cache ? `<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${e.pts.length}"/>${ptsXml(e.pts)}</c:numCache>` : ''}</c:numRef>`;
        case 'strLit':
          return `<c:strLit><c:ptCount val="${e.pts.length}"/>${ptsXml(e.pts)}</c:strLit>`;
        case 'numLit':
          return `<c:numLit><c:ptCount val="${e.pts.length}"/>${ptsXml(e.pts)}</c:numLit>`;
        case 'multi':
          return `<c:multiLvlStrRef><c:f>Sheet1!$A$1:$B$3</c:f>${e.cache ? `<c:multiLvlStrCache>${e.levels.map((l) => `<c:lvl>${ptsXml(l)}</c:lvl>`).join('')}</c:multiLvlStrCache>` : ''}</c:multiLvlStrRef>`;
      }
    })
    .join('');
  return `<c:${tag}>${inner}</c:${tag}>`;
}

/** The points a holder yields: the highest-priority spelling present, its cache (or first level) if it has one. */
function holderPoints(holder: Holder | undefined): readonly Pt[] {
  if (holder === undefined) return [];
  for (const form of FORM_PRIORITY) {
    const entry = holder.find((e) => e.form === form);
    if (entry === undefined) continue;
    // Literals have no cache element; references and multi-level references do.
    if (!entry.cache && form !== 'strLit' && form !== 'numLit') return [];
    return form === 'multi' ? (entry.levels[0] ?? []) : entry.pts;
  }
  return [];
}

/**
 * Cached points as a dense array: each point lands at its `idx` (an invalid one takes the position after the previous point),
 * positions at or above MAX_POINTS are dropped, a later point at the same position wins, gaps and missing `c:v` take `fill`.
 */
function dense<T>(pts: readonly Pt[], map: (raw: string) => T, fill: T): T[] {
  const placed = new Map<number, T>();
  let next = 0;
  for (const p of pts) {
    const at = idxOf(p.idx) ?? next;
    next = at + 1;
    if (at >= MAX_POINTS) continue;
    placed.set(at, p.v === undefined ? fill : map(p.v));
  }
  const length = placed.size === 0 ? 0 : Math.max(...placed.keys()) + 1;
  return Array.from({ length }, (_, i) => (placed.has(i) ? (placed.get(i) as T) : fill));
}

/** Number grammar of the cached `c:v` text: optional sign, digits with optional fraction, optional exponent; anything else (or overflow) is 0. */
function numberOf(raw: string): number {
  const s = raw.trim();
  if (!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(s)) return 0;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

const textOf = (raw: string): string => raw.trim();

// ---------------------------------------------------------------------------------------------
// Series
// ---------------------------------------------------------------------------------------------

type BoolEl = 'absent' | 'bare' | '1' | '0' | 'true' | 'false' | 'TRUE' | 'False' | ' 0 ' | 'yes';
const BOOL_ELS: readonly BoolEl[] = ['absent', 'absent', 'bare', '1', '0', 'true', 'false', 'TRUE', 'False', ' 0 ', 'yes'];

interface DLblsPlan {
  readonly showVal: BoolEl;
  readonly showPercent: BoolEl;
  readonly delete: BoolEl;
}

const arbDLbls: fc.Arbitrary<DLblsPlan | undefined> = fc.option(
  fc.record({ showVal: fc.constantFrom(...BOOL_ELS), showPercent: fc.constantFrom(...BOOL_ELS), delete: fc.constantFrom(...BOOL_ELS) }),
  { nil: undefined, freq: 3 },
);

const boolEl = (name: string, v: BoolEl): string => (v === 'absent' ? '' : v === 'bare' ? `<c:${name}/>` : `<c:${name} val="${v}"/>`);
const dLblsXml = (d: DLblsPlan | undefined): string =>
  d === undefined ? '' : `<c:dLbls>${boolEl('delete', d.delete)}${boolEl('showVal', d.showVal)}${boolEl('showPercent', d.showPercent)}</c:dLbls>`;

/** CT_Boolean (§21.2.2): present without `val` is true; `0` / `false` (any case, padded) is false; anything else is true. */
const isOn = (v: BoolEl): boolean => (v === 'absent' ? false : v === 'bare' ? true : !['0', 'false'].includes(v.trim().toLowerCase()));
const dLblsShown = (d: DLblsPlan | undefined): boolean => d !== undefined && !isOn(d.delete) && (isOn(d.showVal) || isOn(d.showPercent));

type ColorSpec =
  | { readonly k: 'srgb'; readonly val: string; readonly alpha: number | undefined }
  | { readonly k: 'scheme'; readonly val: string; readonly alpha: number | undefined }
  | { readonly k: 'sys'; readonly val: string; readonly alpha: number | undefined }
  | { readonly k: 'empty' };
type FillSpec = ColorSpec | { readonly k: 'noFill' };

interface SpPrPlan {
  readonly fill: FillSpec | undefined;
  readonly ln: { readonly fill: FillSpec | undefined } | undefined;
}

const HEXES = ['FF0000', '00FF00', '0000FF', '4472C4', 'ED7D31', '0A0B0C', '808080', '#12AB34', ' 1f2e3d ', 'GG0000', '12345', 'FFF', ''] as const;
const SCHEMES = ['accent1', 'accent2', 'tx1', 'bg1', 'dk1', 'lt1', 'accent9', 'tx2'] as const;

const arbAlpha = fc.option(fc.constantFrom(0, 25000, 50000, 99000, 100000), { nil: undefined, freq: 2 });
const arbColor: fc.Arbitrary<ColorSpec> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ k: fc.constant('srgb' as const), val: fc.constantFrom(...HEXES), alpha: arbAlpha }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('scheme' as const), val: fc.constantFrom(...SCHEMES), alpha: arbAlpha }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('sys' as const), val: fc.constantFrom('FF0000', 'windowText', '00FF00'), alpha: arbAlpha }) },
  { weight: 1, arbitrary: fc.constant<ColorSpec>({ k: 'empty' }) },
);
const arbFill: fc.Arbitrary<FillSpec | undefined> = fc.oneof(
  { weight: 5, arbitrary: arbColor },
  { weight: 1, arbitrary: fc.constant<FillSpec>({ k: 'noFill' }) },
  { weight: 3, arbitrary: fc.constant<undefined>(undefined) },
);
const arbSpPr: fc.Arbitrary<SpPrPlan | undefined> = fc.option(
  fc.record({ fill: arbFill, ln: fc.option(fc.record({ fill: arbFill }), { nil: undefined }) }),
  { nil: undefined, freq: 2 },
);

function colorXml(c: ColorSpec): string {
  const alpha = (a: number | undefined): string => (a === undefined ? '' : `<a:alpha val="${a}"/>`);
  switch (c.k) {
    case 'srgb':
      return `<a:srgbClr val="${esc(c.val)}">${alpha(c.alpha)}</a:srgbClr>`;
    case 'scheme':
      return `<a:schemeClr val="${c.val}">${alpha(c.alpha)}</a:schemeClr>`;
    case 'sys':
      return `<a:sysClr val="windowText" lastClr="${esc(c.val)}">${alpha(c.alpha)}</a:sysClr>`;
    case 'empty':
      return '';
  }
}

const fillXml = (f: FillSpec | undefined): string => (f === undefined ? '' : f.k === 'noFill' ? '<a:noFill/>' : `<a:solidFill>${colorXml(f)}</a:solidFill>`);
const spPrXml = (s: SpPrPlan | undefined): string =>
  s === undefined ? '' : `<c:spPr>${fillXml(s.fill)}${s.ln === undefined ? '' : `<a:ln w="9525">${fillXml(s.ln.fill)}</a:ln>`}</c:spPr>`;

function normalizeHex(raw: string): string | undefined {
  const v = raw.trim().replace(/^#/, '');
  return /^[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : undefined;
}

const ALIASES: Readonly<Record<string, string>> = { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' };

/** The `#rrggbb` a solid fill resolves to (alpha dropped), or undefined when it cannot be resolved. */
function colorOf(c: FillSpec | undefined, theme: boolean): string | undefined {
  if (c === undefined || c.k === 'noFill' || c.k === 'empty') return undefined;
  if (c.k === 'srgb') {
    const hex = normalizeHex(c.val);
    return hex === undefined ? undefined : `#${hex}`;
  }
  if (c.k === 'sys') {
    const hex = normalizeHex(c.val);
    return hex === undefined ? '#000000' : `#${hex}`;
  }
  if (!theme) return undefined;
  const slot = THEME.colors[c.val] ?? THEME.colors[ALIASES[c.val] ?? ''];
  return slot === undefined ? undefined : `#${slot.toLowerCase()}`;
}

function seriesColor(s: SpPrPlan | undefined, theme: boolean): string | undefined {
  if (s === undefined) return undefined;
  return colorOf(s.fill, theme) ?? (s.ln === undefined ? undefined : colorOf(s.ln.fill, theme));
}

interface NamePlan {
  /** `c:strRef/c:strCache` (cache `false`: the reference has no cache). */
  readonly strRef: { readonly cache: boolean; readonly pts: readonly Pt[] } | undefined;
  /** Direct `c:v` under `c:tx`. */
  readonly v: string | undefined;
}

const arbName: fc.Arbitrary<NamePlan | undefined> = fc.option(
  fc.record({
    strRef: fc.option(fc.record({ cache: fc.boolean(), pts: arbPts(TEXT_V) }), { nil: undefined }),
    v: fc.option(fc.constantFrom('Direct', ' Padded ', '', ' '), { nil: undefined }),
  }),
  { nil: undefined, freq: 8 },
);

const nameXml = (n: NamePlan | undefined): string =>
  n === undefined
    ? ''
    : `<c:tx>${n.strRef === undefined ? '' : `<c:strRef><c:f>Sheet1!$B$1</c:f>${n.strRef.cache ? `<c:strCache><c:ptCount val="1"/>${ptsXml(n.strRef.pts)}</c:strCache>` : ''}</c:strRef>`}${n.v === undefined ? '' : `<c:v>${esc(n.v)}</c:v>`}</c:tx>`;

interface SerPlan {
  readonly name: NamePlan | undefined;
  readonly spPr: SpPrPlan | undefined;
  readonly cat: Holder | undefined;
  readonly val: Holder | undefined;
  readonly yVal: Holder | undefined;
  readonly xVal: Holder | undefined;
  readonly dLbls: DLblsPlan | undefined;
  /** A same-named element in a foreign namespace that must never be read. */
  readonly decoy: boolean;
}

const arbSer: fc.Arbitrary<SerPlan> = fc.record({
  name: arbName,
  spPr: arbSpPr,
  cat: fc.option(arbHolder(TEXT_V), { nil: undefined, freq: 6 }),
  val: fc.option(arbHolder(NUM_V), { nil: undefined, freq: 6 }),
  yVal: fc.option(arbHolder(NUM_V), { nil: undefined, freq: 3 }),
  xVal: fc.option(arbHolder(NUM_V), { nil: undefined, freq: 4 }),
  dLbls: arbDLbls,
  decoy: fc.boolean(),
});

function serXml(s: SerPlan, index: number): string {
  const decoy = s.decoy
    ? `<x:val xmlns:x="${DECOY_NS}"><c:numLit><c:pt idx="0"><c:v>666</c:v></c:pt></c:numLit></x:val><x:tx xmlns:x="${DECOY_NS}"><c:v>DECOY</c:v></x:tx>`
    : '';
  return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>${decoy}${nameXml(s.name)}${spPrXml(s.spPr)}${holderXml('cat', s.cat)}${holderXml('xVal', s.xVal)}${holderXml('val', s.val)}${holderXml('yVal', s.yVal)}${dLblsXml(s.dLbls)}</c:ser>`;
}

// ---------------------------------------------------------------------------------------------
// Groups, chart, title, meta
// ---------------------------------------------------------------------------------------------

type ElemName = 'barChart' | 'bar3DChart' | 'lineChart' | 'line3DChart' | 'pieChart' | 'pie3DChart' | 'ofPieChart' | 'doughnutChart' | 'areaChart' | 'area3DChart' | 'scatterChart';
const ELEMS: readonly ElemName[] = ['barChart', 'bar3DChart', 'lineChart', 'line3DChart', 'pieChart', 'pie3DChart', 'ofPieChart', 'doughnutChart', 'areaChart', 'area3DChart', 'scatterChart'];

/** Chart element → kind, from ECMA-376 §21.2.2 (bar charts split by `c:barDir`). */
function kindOf(elem: ElemName, barDir: BarDirPlan): 'column' | 'bar' | 'line' | 'pie' | 'doughnut' | 'area' | 'scatter' {
  switch (elem) {
    case 'barChart':
    case 'bar3DChart':
      return barDir === 'bar' ? 'bar' : 'column';
    case 'lineChart':
    case 'line3DChart':
      return 'line';
    case 'pieChart':
    case 'pie3DChart':
    case 'ofPieChart':
      return 'pie';
    case 'doughnutChart':
      return 'doughnut';
    case 'areaChart':
    case 'area3DChart':
      return 'area';
    case 'scatterChart':
      return 'scatter';
  }
}

type BarDirPlan = 'absent' | 'bar' | 'col' | 'other' | 'noVal';
interface GroupPlan {
  readonly elem: ElemName;
  readonly barDir: BarDirPlan;
  readonly dLbls: DLblsPlan | undefined;
  readonly series: readonly SerPlan[];
}

const arbGroup: fc.Arbitrary<GroupPlan> = fc.record({
  elem: fc.constantFrom(...ELEMS),
  barDir: fc.constantFrom<BarDirPlan>('absent', 'bar', 'col', 'other', 'noVal'),
  dLbls: arbDLbls,
  series: fc.array(arbSer, { maxLength: 3 }),
});

const barDirXml = (b: BarDirPlan): string => (b === 'absent' ? '' : b === 'noVal' ? '<c:barDir/>' : `<c:barDir val="${b}"/>`);

/** One title run: a bare `a:t`, one inside `a:r`, or one inside `a:fld`. */
interface Run {
  readonly wrap: 'r' | 'fld' | 'bare';
  readonly text: string;
}
interface TitlePlan {
  /** `c:title` has a `c:tx`. */
  readonly tx: boolean;
  readonly rich: readonly (readonly Run[])[] | undefined;
  readonly strRef: { readonly cache: boolean; readonly pts: readonly Pt[] } | undefined;
  readonly decoyText: boolean;
}

const RUN_TEXT = ['Sales', 'Q1 ', ' by region', '', ' ', 'Revenue', 'a&b'] as const;
const arbTitle: fc.Arbitrary<TitlePlan | undefined> = fc.option(
  fc.record({
    tx: fc.oneof({ weight: 6, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
    rich: fc.option(fc.array(fc.array(fc.record({ wrap: fc.constantFrom<'r' | 'fld' | 'bare'>('r', 'fld', 'bare'), text: fc.constantFrom(...RUN_TEXT) }), { maxLength: 3 }), { maxLength: 3 }), { nil: undefined, freq: 4 }),
    strRef: fc.option(fc.record({ cache: fc.boolean(), pts: arbPts(TEXT_V) }), { nil: undefined, freq: 3 }),
    decoyText: fc.boolean(),
  }),
  { nil: undefined, freq: 3 },
);

function titleXml(t: TitlePlan | undefined): string {
  if (t === undefined) return '';
  if (!t.tx) return '<c:title><c:overlay val="0"/></c:title>';
  const runXml = (r: Run): string => (r.wrap === 'r' ? `<a:r><a:rPr/><a:t>${esc(r.text)}</a:t></a:r>` : r.wrap === 'fld' ? `<a:fld><a:t>${esc(r.text)}</a:t></a:fld>` : `<a:t>${esc(r.text)}</a:t>`);
  const decoy = t.decoyText ? `<x:t xmlns:x="${DECOY_NS}">DECOY</x:t>` : '';
  const rich = t.rich === undefined ? '' : `<c:rich><a:bodyPr/>${t.rich.map((p) => `<a:p>${decoy}${p.map(runXml).join('')}</a:p>`).join('')}</c:rich>`;
  const ref = t.strRef === undefined ? '' : `<c:strRef><c:f>Sheet1!$A$1</c:f>${t.strRef.cache ? `<c:strCache><c:ptCount val="1"/>${ptsXml(t.strRef.pts)}</c:strCache>` : ''}</c:strRef>`;
  return `<c:title><c:tx>${rich}${ref}</c:tx></c:title>`;
}

/** The title text: rich paragraphs (non-empty ones joined by a space, trimmed), else the first non-empty cached reference text. */
function titleOf(t: TitlePlan | undefined): string | undefined {
  if (t === undefined || !t.tx) return undefined;
  if (t.rich !== undefined) {
    const text = t.rich
      .map((p) => p.map((r) => r.text).join(''))
      .filter((s) => s !== '')
      .join(' ')
      .trim();
    if (text !== '') return text;
  }
  if (t.strRef === undefined || !t.strRef.cache) return undefined;
  return dense(t.strRef.pts, textOf, '').find((s) => s !== '');
}

interface MetaPlan {
  readonly title: string | undefined;
  readonly alt: string | undefined;
  readonly widthPt: number | undefined;
  readonly heightPt: number | undefined;
}

const arbMeta: fc.Arbitrary<MetaPlan> = fc.record({
  title: fc.constantFrom<string | undefined>(undefined, undefined, '', 'Meta title'),
  alt: fc.constantFrom<string | undefined>(undefined, undefined, '', 'Alt text'),
  widthPt: fc.constantFrom<number | undefined>(undefined, 0, 360.5),
  heightPt: fc.constantFrom<number | undefined>(undefined, 0, 200),
});

type RootForm = 'chartSpace' | 'chart' | 'nested' | 'decoyOnly';
const NOISE = ['layout', 'catAx', 'valAx', 'legend', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__', 'unknownChart'] as const;

interface ChartPlan {
  readonly root: RootForm;
  readonly plotArea: boolean;
  readonly title: TitlePlan | undefined;
  readonly groups: readonly GroupPlan[];
  /** Noise elements in the chart namespace, written before / between the groups. */
  readonly noise: readonly (typeof NOISE)[number][];
  readonly foreignGroup: boolean;
  readonly theme: boolean;
  readonly meta: MetaPlan;
}

const arbChart: fc.Arbitrary<ChartPlan> = fc.record({
  root: fc.oneof(
    { weight: 6, arbitrary: fc.constant<RootForm>('chartSpace') },
    { weight: 2, arbitrary: fc.constant<RootForm>('chart') },
    { weight: 2, arbitrary: fc.constant<RootForm>('nested') },
    { weight: 1, arbitrary: fc.constant<RootForm>('decoyOnly') },
  ),
  plotArea: fc.oneof({ weight: 12, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  title: arbTitle,
  groups: fc.array(arbGroup, { maxLength: 3 }),
  noise: fc.array(fc.constantFrom(...NOISE), { maxLength: 3 }),
  foreignGroup: fc.boolean(),
  theme: fc.boolean(),
  meta: arbMeta,
});

function chartXml(plan: ChartPlan): string {
  let index = 0;
  const groups = plan.groups
    .map((g) => `<c:${g.elem}>${barDirXml(g.barDir)}${g.series.map((s) => serXml(s, index++)).join('')}${dLblsXml(g.dLbls)}</c:${g.elem}>`)
    .join('');
  const noise = plan.noise.map((n) => `<c:${n}/>`).join('');
  const foreign = plan.foreignGroup
    ? `<x:barChart xmlns:x="${DECOY_NS}"><c:ser><c:val><c:numLit><c:pt idx="0"><c:v>9</c:v></c:pt></c:numLit></c:val></c:ser></x:barChart>`
    : '';
  const plot = plan.plotArea ? `<c:plotArea>${noise}${foreign}${groups}</c:plotArea>` : '';
  const chart = `<c:chart>${titleXml(plan.title)}${plot}</c:chart>`;
  const decoyChart = `<x:chart xmlns:x="${DECOY_NS}"><c:plotArea>${groups}</c:plotArea></x:chart>`;
  switch (plan.root) {
    case 'chartSpace':
      return `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="${C_NS}" xmlns:a="${A_NS}">${chart}</c:chartSpace>`;
    case 'chart':
      return `<c:chart xmlns:c="${C_NS}" xmlns:a="${A_NS}">${titleXml(plan.title)}${plot}</c:chart>`;
    case 'nested':
      return `<c:chartSpace xmlns:c="${C_NS}" xmlns:a="${A_NS}" xmlns:mc="urn:mc"><mc:AlternateContent><mc:Choice>${decoyChart}${chart}</mc:Choice></mc:AlternateContent></c:chartSpace>`;
    case 'decoyOnly':
      return `<c:chartSpace xmlns:c="${C_NS}" xmlns:a="${A_NS}">${decoyChart}</c:chartSpace>`;
  }
}

interface Expected {
  readonly kinds: readonly string[];
  readonly node: Record<string, unknown>;
}

function expectedChart(plan: ChartPlan): Expected | undefined {
  if (plan.root === 'decoyOnly' || !plan.plotArea) return undefined;
  const kinds: string[] = [];
  const series: Array<Record<string, unknown>> = [];
  const secondary: Array<Record<string, unknown>> = [];
  let position = 0;
  let categories: string[] | undefined;
  let showDataLabels = false;
  for (const g of plan.groups) {
    const kind = kindOf(g.elem, g.barDir);
    if (!kinds.includes(kind)) kinds.push(kind);
    if (dLblsShown(g.dLbls)) showDataLabels = true;
    // Series of the first chart type are primary; any other chart type is the combo overlay.
    const target = kind === kinds[0] ? series : secondary;
    for (const s of g.series) {
      const here = position++;
      if (dLblsShown(s.dLbls)) showDataLabels = true;
      const scatter = kind === 'scatter';
      const values = dense(holderPoints(s.val ?? s.yVal), numberOf, 0);
      const xValues = scatter ? dense(holderPoints(s.xVal), numberOf, 0) : [];
      if (categories === undefined) {
        let cats = dense(holderPoints(s.cat), textOf, '');
        if (cats.length === 0 && scatter) cats = dense(holderPoints(s.xVal), textOf, '');
        categories = cats;
      }
      const cached = s.name?.strRef !== undefined && s.name.strRef.cache ? dense(s.name.strRef.pts, textOf, '').find((t) => t !== '') : undefined;
      const direct = s.name?.v === undefined ? '' : s.name.v.trim();
      const name = s.name === undefined ? `Series ${here + 1}` : (cached ?? (direct !== '' ? direct : `Series ${here + 1}`));
      target.push({
        name,
        values,
        xValues: scatter && xValues.length > 0 ? xValues : undefined,
        color: seriesColor(s.spPr, plan.theme),
      });
    }
  }
  const first = kinds[0];
  if (first === undefined) return undefined;
  const title = titleOf(plan.title) ?? (plan.meta.title !== undefined && plan.meta.title !== '' ? plan.meta.title : undefined);
  const alt = plan.meta.alt !== undefined && plan.meta.alt !== '' ? plan.meta.alt : (title ?? 'Chart');
  return {
    kinds,
    node: {
      kind: 'chart',
      chartKind: first,
      title,
      categories: categories ?? [],
      series,
      secondarySeries: secondary.length > 0 ? secondary : undefined,
      secondaryChartKind: secondary.length > 0 ? kinds[1] : undefined,
      showDataLabels: showDataLabels ? true : undefined,
      widthPt: plan.meta.widthPt,
      heightPt: plan.meta.heightPt,
      alt,
    },
  };
}

const metaOf = (m: MetaPlan): ChartMeta => ({
  partPath: 'word/charts/chart1.xml',
  ...(m.title !== undefined ? { title: m.title } : {}),
  ...(m.alt !== undefined ? { alt: m.alt } : {}),
  ...(m.widthPt !== undefined ? { widthPt: m.widthPt } : {}),
  ...(m.heightPt !== undefined ? { heightPt: m.heightPt } : {}),
});

/** Both entry points, each as canonical JSON text (a result that is not plain data, such as a sparse array, still compares). */
function observeChart(xml: string, theme: boolean, meta: ChartMeta): { detailed: string; plain: string } {
  const t = theme ? THEME : undefined;
  return {
    detailed: canonJson(attempt(() => resultView(parseChartPartDetailed(xml, t, meta)))),
    plain: canonJson(attempt(() => resultView(parseChartPart(xml, t, meta)))),
  };
}

function checkChart(label: string, got: { detailed: string; plain: string } | undefined, want: Expected | undefined): Verdict {
  if (got === undefined) return violation('chart', 'driver produced no observation', 'one observation', { actual: undefined, expected: label });
  const expectedDetailed = want === undefined ? NO_CHART : want;
  const expectedPlain = want === undefined ? NO_CHART : want.node;
  if (got.detailed !== canonJson(expectedDetailed)) {
    return violation('detailed', `parseChartPartDetailed: ${got.detailed}; expected ${canonJson(expectedDetailed)}`, 'ChartML mapping', {
      actual: got.detailed,
      expected: canonJson(expectedDetailed),
    });
  }
  if (got.plain !== canonJson(expectedPlain)) {
    return violation('plain', `parseChartPart: ${got.plain}; expected ${canonJson(expectedPlain)}`, 'parseChartPart is the node of parseChartPartDetailed', {
      actual: got.plain,
      expected: canonJson(expectedPlain),
    });
  }
  return pass;
}

const chartObservation = (observations: ReadonlyArray<Observation>): { detailed: string; plain: string } | undefined =>
  observations.find((o) => o.checkpoint === 'chart')?.value as { detailed: string; plain: string } | undefined;

// ---------------------------------------------------------------------------------------------
// 1. Generated charts
// ---------------------------------------------------------------------------------------------


oracleProperty({
  id: 'chart.cached-data-mapping',
  owns: [
    'packages/core/src/formats/docx/chart.ts#parseChartPartDetailed',
    'packages/core/src/formats/docx/chart.ts#parseChartPart',
    'packages/core/src/formats/docx/chart.ts#chartBool',
    'packages/core/src/formats/docx/chart.ts#dLblsShowValues',
    'packages/core/src/formats/docx/chart.ts#cChild',
    'packages/core/src/formats/docx/chart.ts#readPoints',
    'packages/core/src/formats/docx/chart.ts#toNumber',
    'packages/core/src/formats/docx/chart.ts#toText',
    'packages/core/src/formats/docx/chart.ts#cacheOf',
    'packages/core/src/formats/docx/chart.ts#readStrings',
    'packages/core/src/formats/docx/chart.ts#readNumbers',
    'packages/core/src/formats/docx/chart.ts#seriesName',
    'packages/core/src/formats/docx/chart.ts#toHexColor',
    'packages/core/src/formats/docx/chart.ts#seriesColor',
    'packages/core/src/formats/docx/chart.ts#chartTitle',
    'packages/core/src/formats/docx/chart.ts#MAX_POINTS',
    'packages/core/src/formats/docx/chart.ts#CHART_ELEMENT_KIND',
  ],
  law: {
    statement:
      'parseChartPartDetailed reads a ChartML part into a ChartNode from its cached data: the 11 chart elements map to column / bar (c:barDir "bar" only) / line / pie / doughnut / area / scatter with the first one as chartKind and every distinct kind listed in order (combo charts: series of the first kind are primary, series of every other kind become secondarySeries typed by the second kind); categories come from the first series only (strRef / numRef / strLit / numLit / multiLvlStrRef first level, in that priority; scatter falls back to xVal); values come from c:val else c:yVal with each c:pt placed at its idx (an invalid idx takes the next position, positions at or above 10 000 are dropped, gaps and missing c:v become 0 or ""), non-numeric text becoming 0; scatter series keep non-empty xValues; names come from the cached strRef text, else the direct c:v, else "Series N"; colors are #rrggbb from the solid fill (alpha dropped, scheme colors via the theme), else the line fill; the title is the rich text paragraphs joined by a space, else the cached strRef text, else the part meta title; alt is the meta alt, else the title, else "Chart"; data labels are on when a group or series c:dLbls shows values or percentages and is not deleted; elements in foreign namespaces and unknown chart-namespace names (including Object.prototype names) are ignored; malformed XML, a missing plot area or no recognised chart element give undefined; parseChartPart is the node of parseChartPartDetailed.',
    authority: 'ECMA-376 Part 1 §21.2 DrawingML Charts: §21.2.2 (c:ser, c:cat, c:val, c:xVal, c:yVal, c:tx, c:pt idx, c:dLbls, c:barDir, c:title), §21.2.2.* CT_Boolean; §20.1.2.3 colors',
    limits: 'Up to three groups of up to three series with up to five cached points each, 11 element types, five idx spellings class, five numeric spelling classes; colors from a pool of exactly-round-tripping hex values and a four-color theme; no gradient fills, no color transforms other than alpha.',
  },
  histories: { arbitrary: arbChart, runs: 400, fixedSeeds: [15, 2026, 88] },
  work: { ratio: 1 },
  model(plan: ChartPlan) {
    return expectedChart(plan) ?? null;
  },
  driver(plan: ChartPlan, observe) {
    observe('chart', observeChart(chartXml(plan), plan.theme, metaOf(plan.meta)));
  },
  check(plan: ChartPlan, observations: ReadonlyArray<Observation>, expected): Verdict {
    return checkChart(JSON.stringify(plan).slice(0, 60), chartObservation(observations), (expected as Expected | null) ?? undefined);
  },
});

// ---------------------------------------------------------------------------------------------
// 2. Named charts: literal ChartML in, literal ChartNode out
// ---------------------------------------------------------------------------------------------

interface NamedChart {
  readonly label: string;
  readonly xml: string;
  readonly theme: boolean;
  readonly meta: MetaPlan;
  readonly expected: Expected | null;
}

const NO_META: MetaPlan = { title: undefined, alt: undefined, widthPt: undefined, heightPt: undefined };
const space = (inner: string): string => `<c:chartSpace xmlns:c="${C_NS}" xmlns:a="${A_NS}"><c:chart>${inner}</c:chart></c:chartSpace>`;
const plot = (inner: string, before = ''): string => space(`${before}<c:plotArea><c:layout/>${inner}</c:plotArea>`);
const cats = (...labels: string[]): string => `<c:cat><c:strRef><c:f>S!$A$2</c:f><c:strCache><c:ptCount val="${labels.length}"/>${labels.map((l, i) => `<c:pt idx="${i}"><c:v>${l}</c:v></c:pt>`).join('')}</c:strCache></c:strRef></c:cat>`;
const nums = (tag: string, ...v: Array<number | string>): string => `<c:${tag}><c:numRef><c:f>S!$B$2</c:f><c:numCache><c:ptCount val="${v.length}"/>${v.map((n, i) => `<c:pt idx="${i}"><c:v>${n}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:${tag}>`;
const tx = (name: string): string => `<c:tx><c:strRef><c:f>S!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${name}</c:v></c:pt></c:strCache></c:strRef></c:tx>`;
const ser = (inner: string): string => `<c:ser>${inner}</c:ser>`;
const node = (chartKind: string, rest: Record<string, unknown>): Record<string, unknown> => ({ kind: 'chart', chartKind, alt: 'Chart', categories: [], series: [], ...rest });
const want = (kinds: string[], n: Record<string, unknown>): Expected => ({ kinds, node: n });
const oneSeries = ser(`${tx('Revenue')}${cats('A', 'B', 'C')}${nums('val', 1, 2.5, 3)}`);
const oneSeriesExpected = { categories: ['A', 'B', 'C'], series: [{ name: 'Revenue', values: [1, 2.5, 3] }] };

const KIND_CASES: ReadonlyArray<readonly [string, string, string]> = [
  ['barChart', '<c:barDir val="col"/>', 'column'],
  ['barChart', '<c:barDir val="bar"/>', 'bar'],
  ['barChart', '', 'column'],
  ['barChart', '<c:barDir/>', 'column'],
  ['barChart', '<c:barDir val="BAR"/>', 'column'],
  ['bar3DChart', '<c:barDir val="bar"/>', 'bar'],
  ['bar3DChart', '<c:barDir val="col"/>', 'column'],
  ['lineChart', '', 'line'],
  ['line3DChart', '', 'line'],
  ['pieChart', '', 'pie'],
  ['pie3DChart', '', 'pie'],
  ['ofPieChart', '', 'pie'],
  ['doughnutChart', '', 'doughnut'],
  ['areaChart', '', 'area'],
  ['area3DChart', '', 'area'],
  ['scatterChart', '', 'scatter'],
  ['lineChart', '<c:barDir val="bar"/>', 'line'],
];

const NAMED: readonly NamedChart[] = [
  ...KIND_CASES.map(
    ([elem, dir, kind]): NamedChart => ({
      label: `${elem} ${dir || '(no barDir)'} is ${kind}`,
      xml: plot(`<c:${elem}>${dir}${oneSeries}</c:${elem}>`),
      theme: false,
      meta: NO_META,
      expected: want([kind], node(kind, oneSeriesExpected)),
    }),
  ),
  {
    label: 'a combo of bar and line keeps the first kind as chartKind, lists both kinds and moves the line series to secondarySeries with global Series N names',
    xml: plot(
      `<c:barChart><c:barDir val="col"/>${ser(`${cats('A', 'B')}${nums('val', 1, 2)}`)}</c:barChart><c:lineChart>${ser(`${cats('X', 'Y')}${nums('val', 3, 4)}`)}${ser(`${tx('Named')}${nums('val', 5, 6)}`)}</c:lineChart>`,
    ),
    theme: false,
    meta: NO_META,
    expected: want(['column', 'line'], node('column', { categories: ['A', 'B'], series: [{ name: 'Series 1', values: [1, 2] }], secondaryChartKind: 'line', secondarySeries: [{ name: 'Series 2', values: [3, 4] }, { name: 'Named', values: [5, 6] }] })),
  },
  {
    label: 'a column and a bar group are two distinct kinds; two groups of one kind list it once and share the primary series',
    xml: plot(`<c:barChart><c:barDir val="col"/>${oneSeries}</c:barChart><c:barChart><c:barDir val="bar"/>${oneSeries}</c:barChart><c:barChart><c:barDir val="col"/>${oneSeries}</c:barChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['column', 'bar'], node('column', { categories: ['A', 'B', 'C'], series: [0, 1].map(() => ({ name: 'Revenue', values: [1, 2.5, 3] })), secondaryChartKind: 'bar', secondarySeries: [{ name: 'Revenue', values: [1, 2.5, 3] }] })),
  },
  {
    label: 'a scatter series keeps xVal as xValues and categories from xVal when it has no cat',
    xml: plot(`<c:scatterChart>${ser(`${tx('S')}${nums('xVal', 1, 2, 3)}${nums('yVal', 10, 20, 30)}`)}</c:scatterChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['scatter'], node('scatter', { categories: ['1', '2', '3'], series: [{ name: 'S', values: [10, 20, 30], xValues: [1, 2, 3] }] })),
  },
  {
    label: 'a scatter series with a cat uses it for categories and still keeps xValues',
    xml: plot(`<c:scatterChart>${ser(`${cats('p', 'q')}${nums('xVal', 5, 6)}${nums('yVal', 7, 8)}`)}</c:scatterChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['scatter'], node('scatter', { categories: ['p', 'q'], series: [{ name: 'Series 1', values: [7, 8], xValues: [5, 6] }] })),
  },
  {
    label: 'a scatter series without xVal has no xValues',
    xml: plot(`<c:scatterChart>${ser(nums('yVal', 7, 8))}</c:scatterChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['scatter'], node('scatter', { categories: [], series: [{ name: 'Series 1', values: [7, 8] }] })),
  },
  {
    label: 'a non-scatter series ignores xVal',
    xml: plot(`<c:lineChart>${ser(`${nums('xVal', 5, 6)}${nums('val', 7, 8)}`)}</c:lineChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: [], series: [{ name: 'Series 1', values: [7, 8] }] })),
  },
  {
    label: 'c:val wins over c:yVal',
    xml: plot(`<c:scatterChart>${ser(`${nums('yVal', 1)}${nums('val', 2)}`)}</c:scatterChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['scatter'], node('scatter', { categories: [], series: [{ name: 'Series 1', values: [2] }] })),
  },
  {
    label: 'categories come only from the first series even when it has none',
    xml: plot(`<c:lineChart>${ser(nums('val', 1))}${ser(`${cats('late')}${nums('val', 2)}`)}</c:lineChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: [], series: [{ name: 'Series 1', values: [1] }, { name: 'Series 2', values: [2] }] })),
  },
  {
    label: 'sparse idx fills gaps with 0 (values) and "" (categories); out-of-order points are placed by idx; the last duplicate idx wins',
    xml: plot(
      `<c:lineChart>${ser(
        `<c:cat><c:strLit><c:pt idx="3"><c:v> d </c:v></c:pt><c:pt idx="1"><c:v>b</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strLit></c:cat><c:val><c:numLit><c:pt idx="4"><c:v>4</c:v></c:pt><c:pt idx="1"><c:v>1</c:v></c:pt></c:numLit></c:val>`,
      )}</c:lineChart>`,
    ),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: ['', 'B', '', 'd'], series: [{ name: 'Series 1', values: [0, 1, 0, 0, 4] }] })),
  },
  {
    label: 'a point without idx takes the position after the previous one, and an invalid idx does too',
    xml: plot(
      `<c:lineChart>${ser(`<c:val><c:numLit><c:pt idx="2"><c:v>2</c:v></c:pt><c:pt><c:v>3</c:v></c:pt><c:pt idx="x"><c:v>4</c:v></c:pt><c:pt idx="-1"><c:v>5</c:v></c:pt><c:pt idx="1.5"><c:v>6</c:v></c:pt></c:numLit></c:val>`)}</c:lineChart>`,
    ),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: [], series: [{ name: 'Series 1', values: [0, 0, 2, 3, 4, 5, 6] }] })),
  },
  {
    label: 'idx 9999 is kept (10 000 positions) and idx 10000 and beyond are dropped (DoS cap); the sequence continues past a dropped point',
    xml: plot(
      `<c:lineChart>${ser(`<c:val><c:numLit><c:pt idx="9999"><c:v>7</c:v></c:pt></c:numLit></c:val>`)}${ser(`<c:val><c:numLit><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="10000"><c:v>9</c:v></c:pt><c:pt><c:v>8</c:v></c:pt></c:numLit></c:val>`)}${ser(`<c:val><c:numLit><c:pt idx="4000000000"><c:v>9</c:v></c:pt></c:numLit></c:val>`)}</c:lineChart>`,
    ),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: [], series: [{ name: 'Series 1', values: [...Array.from({ length: 9999 }, () => 0), 7] }, { name: 'Series 2', values: [1] }, { name: 'Series 3', values: [] }] })),
  },
  {
    label: 'non-numeric, non-finite and padded c:v text: padded numbers parse, everything else is 0',
    xml: plot(`<c:lineChart>${ser(nums('val', ' 7 ', 'abc', 'NaN', 'Infinity', '-Infinity', '1e3', '.5', '3.', '1,5', '1e999', '-3', ''))}</c:lineChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: [], series: [{ name: 'Series 1', values: [7, 0, 0, 0, 0, 1000, 0.5, 3, 0, 0, -3, 0] }] })),
  },
  {
    label: 'a point without c:v is 0 / "" and a numeric cache read as categories keeps the text',
    xml: plot(`<c:lineChart>${ser(`<c:cat><c:numRef><c:numCache><c:pt idx="0"><c:v> 2020 </c:v></c:pt><c:pt idx="1"/></c:numCache></c:numRef></c:cat><c:val><c:numLit><c:pt idx="0"/><c:pt idx="1"><c:v>5</c:v></c:pt></c:numLit></c:val>`)}</c:lineChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: ['2020', ''], series: [{ name: 'Series 1', values: [0, 5] }] })),
  },
  {
    label: 'multiLvlStrRef categories use the first (innermost) level only',
    xml: plot(`<c:barChart><c:barDir val="col"/>${ser(`<c:cat><c:multiLvlStrRef><c:f>S!$A$2:$B$3</c:f><c:multiLvlStrCache><c:ptCount val="2"/><c:lvl><c:pt idx="0"><c:v>Jan</c:v></c:pt><c:pt idx="1"><c:v>Feb</c:v></c:pt></c:lvl><c:lvl><c:pt idx="0"><c:v>2020</c:v></c:pt></c:lvl></c:multiLvlStrCache></c:multiLvlStrRef></c:cat>${nums('val', 1, 2)}`)}</c:barChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['column'], node('column', { categories: ['Jan', 'Feb'], series: [{ name: 'Series 1', values: [1, 2] }] })),
  },
  {
    label: 'holder spellings are tried in the order strRef, numRef, strLit, numLit, multiLvlStrRef',
    xml: plot(
      `<c:lineChart>${ser(`<c:cat><c:numLit><c:pt idx="0"><c:v>numLit</c:v></c:pt></c:numLit><c:strLit><c:pt idx="0"><c:v>strLit</c:v></c:pt></c:strLit><c:numRef><c:numCache><c:pt idx="0"><c:v>numRef</c:v></c:pt></c:numCache></c:numRef></c:cat>`)}${ser(`<c:cat><c:numLit><c:pt idx="0"><c:v>numLit</c:v></c:pt></c:numLit><c:multiLvlStrRef><c:multiLvlStrCache><c:lvl><c:pt idx="0"><c:v>multi</c:v></c:pt></c:lvl></c:multiLvlStrCache></c:multiLvlStrRef></c:cat>`)}</c:lineChart>`,
    ),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: ['numRef'], series: [{ name: 'Series 1', values: [] }, { name: 'Series 2', values: [] }] })),
  },
  {
    label: 'a strRef without a cache hides the lower-priority spellings (no fall-through)',
    xml: plot(`<c:lineChart>${ser(`<c:cat><c:strRef><c:f>S!A1</c:f></c:strRef><c:strLit><c:pt idx="0"><c:v>lit</c:v></c:pt></c:strLit></c:cat>`)}</c:lineChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: [], series: [{ name: 'Series 1', values: [] }] })),
  },
  {
    label: 'series name: cached strRef text beats the direct v, which beats Series N; blanks are skipped',
    xml: plot(
      `<c:lineChart>${ser(`<c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>  </c:v></c:pt><c:pt idx="1"><c:v> Cached </c:v></c:pt></c:strCache></c:strRef><c:v>Direct</c:v></c:tx>`)}${ser(`<c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v/></c:pt></c:strCache></c:strRef><c:v> Direct </c:v></c:tx>`)}${ser(`<c:tx><c:v>   </c:v></c:tx>`)}${ser(`<c:tx><c:strRef><c:f>S!A1</c:f></c:strRef></c:tx>`)}${ser('')}</c:lineChart>`,
    ),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { categories: [], series: [{ name: 'Cached', values: [] }, { name: 'Direct', values: [] }, { name: 'Series 3', values: [] }, { name: 'Series 4', values: [] }, { name: 'Series 5', values: [] }] })),
  },
  {
    label: 'series colors: srgb hex, alpha dropped, scheme through the theme, line fill fallback, noFill and unresolvable fills',
    xml: plot(
      `<c:barChart><c:barDir val="col"/>${[
        '<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>',
        '<c:spPr><a:solidFill><a:srgbClr val="0A0B0C"><a:alpha val="50000"/></a:srgbClr></a:solidFill></c:spPr>',
        '<c:spPr><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></c:spPr>',
        '<c:spPr><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></c:spPr>',
        '<c:spPr><a:solidFill><a:schemeClr val="accent9"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:ln></c:spPr>',
        '<c:spPr><a:noFill/><a:ln><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln></c:spPr>',
        '<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln></c:spPr>',
        '<c:spPr><a:noFill/></c:spPr>',
        '<c:spPr><a:solidFill><a:srgbClr val="nothex"/></a:solidFill></c:spPr>',
        '<c:spPr><a:solidFill><a:sysClr val="windowText" lastClr="00FF00"/></a:solidFill></c:spPr>',
        '<c:spPr><a:ln><a:solidFill><a:srgbClr val="808080"/></a:solidFill></a:ln></c:spPr>',
        '<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>',
        '',
      ]
        .map((sp) => ser(sp))
        .join('')}</c:barChart>`,
    ),
    theme: true,
    meta: NO_META,
    expected: want(
      ['column'],
      node('column', {
        series: ['#ff0000', '#0a0b0c', '#4472c4', '#000000', '#00ff00', '#0000ff', '#ff0000', undefined, undefined, '#00ff00', '#808080', undefined, undefined].map((color, i) => ({ name: `Series ${i + 1}`, values: [], color })),
      }),
    ),
  },
  {
    label: 'scheme colors without a theme are unresolved and fall back to the line fill',
    xml: plot(`<c:lineChart>${ser('<c:spPr><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln></c:spPr>')}${ser('<c:spPr><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></c:spPr>')}</c:lineChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { series: [{ name: 'Series 1', values: [], color: '#ff0000' }, { name: 'Series 2', values: [] }] })),
  },
  {
    label: 'alpha at 100% keeps the plain hex and a translucent fill is still reported as an opaque #rrggbb',
    xml: plot(`<c:lineChart>${ser('<c:spPr><a:solidFill><a:srgbClr val="FF0000"><a:alpha val="100000"/></a:srgbClr></a:solidFill></c:spPr>')}${ser('<c:spPr><a:solidFill><a:srgbClr val="00FF00"><a:alpha val="0"/></a:srgbClr></a:solidFill></c:spPr>')}${ser('<c:spPr><a:solidFill><a:srgbClr val="0000FF"><a:alpha val="25000"/></a:srgbClr></a:solidFill></c:spPr>')}</c:lineChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { series: [{ name: 'Series 1', values: [], color: '#ff0000' }, { name: 'Series 2', values: [], color: '#00ff00' }, { name: 'Series 3', values: [], color: '#0000ff' }] })),
  },
  {
    label: 'title: rich paragraphs are joined by a space, runs concatenated, blank paragraphs dropped, text trimmed',
    xml: plot(`<c:lineChart>${oneSeries}</c:lineChart>`, '<c:title><c:tx><c:rich><a:p><a:r><a:t> Annual </a:t></a:r><a:r><a:t>sales</a:t></a:r></a:p><a:p/><a:p><a:fld><a:t>2020</a:t></a:fld></a:p></c:rich></c:tx></c:title>'),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { ...oneSeriesExpected, title: 'Annual sales 2020', alt: 'Annual sales 2020' })),
  },
  {
    label: 'title: text in a foreign namespace is not read',
    xml: plot(`<c:lineChart>${oneSeries}</c:lineChart>`, `<c:title><c:tx><c:rich><a:p><x:t xmlns:x="${DECOY_NS}">DECOY</x:t><a:r><a:t>Real</a:t></a:r></a:p></c:rich></c:tx></c:title>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { ...oneSeriesExpected, title: 'Real', alt: 'Real' })),
  },
  {
    label: 'title: an empty rich text falls back to the cached strRef text, then to the meta title',
    xml: plot(`<c:lineChart>${oneSeries}</c:lineChart>`, '<c:title><c:tx><c:rich><a:p><a:r><a:t>  </a:t></a:r></a:p></c:rich><c:strRef><c:strCache><c:pt idx="0"><c:v/></c:pt><c:pt idx="1"><c:v> From ref </c:v></c:pt></c:strCache></c:strRef></c:tx></c:title>'),
    theme: false,
    meta: { ...NO_META, title: 'Meta' },
    expected: want(['line'], node('line', { ...oneSeriesExpected, title: 'From ref', alt: 'From ref' })),
  },
  {
    label: 'title: nothing usable in c:tx falls back to the meta title; an empty meta title is no title',
    xml: plot(`<c:lineChart>${oneSeries}</c:lineChart>`, '<c:title><c:tx><c:rich><a:p/></c:rich></c:tx></c:title>'),
    theme: false,
    meta: { ...NO_META, title: 'Meta' },
    expected: want(['line'], node('line', { ...oneSeriesExpected, title: 'Meta', alt: 'Meta' })),
  },
  {
    label: 'title: a c:title without c:tx and an empty meta title give no title and alt "Chart"',
    xml: plot(`<c:lineChart>${oneSeries}</c:lineChart>`, '<c:title><c:overlay val="0"/></c:title>'),
    theme: false,
    meta: { ...NO_META, title: '' },
    expected: want(['line'], node('line', oneSeriesExpected)),
  },
  {
    label: 'alt: the meta alt wins over the title; an empty alt does not; width and height are copied (zero included)',
    xml: plot(`<c:lineChart>${oneSeries}</c:lineChart>`, '<c:title><c:tx><c:rich><a:p><a:r><a:t>T</a:t></a:r></a:p></c:rich></c:tx></c:title>'),
    theme: false,
    meta: { title: undefined, alt: 'Described', widthPt: 0, heightPt: 120.5 },
    expected: want(['line'], node('line', { ...oneSeriesExpected, title: 'T', alt: 'Described', widthPt: 0, heightPt: 120.5 })),
  },
  {
    label: 'alt: an empty meta alt falls back to the title',
    xml: plot(`<c:lineChart>${oneSeries}</c:lineChart>`, '<c:title><c:tx><c:rich><a:p><a:r><a:t>T</a:t></a:r></a:p></c:rich></c:tx></c:title>'),
    theme: false,
    meta: { ...NO_META, alt: '' },
    expected: want(['line'], node('line', { ...oneSeriesExpected, title: 'T', alt: 'T' })),
  },
  // --- data labels --------------------------------------------------------------------------
  ...(
    [
      ['<c:showVal val="1"/>', true],
      ['<c:showVal/>', true],
      ['<c:showVal val="true"/>', true],
      ['<c:showVal val="TRUE"/>', true],
      ['<c:showVal val="0"/>', false],
      ['<c:showVal val="false"/>', false],
      ['<c:showVal val=" False "/>', false],
      ['<c:showPercent val="1"/>', true],
      ['<c:showPercent/>', true],
      ['<c:showPercent val="0"/>', false],
      ['<c:showVal val="1"/><c:delete val="1"/>', false],
      ['<c:showVal val="1"/><c:delete/>', false],
      ['<c:showPercent val="1"/><c:delete val="true"/>', false],
      ['<c:showVal val="1"/><c:delete val="0"/>', true],
      ['<c:showVal val="1"/><c:delete val="false"/>', true],
      ['<c:showCatName val="1"/><c:showSerName val="1"/>', false],
      ['', false],
    ] as const
  ).flatMap(([inner, on]): NamedChart[] => [
    {
      label: `group dLbls ${inner || '(empty)'} => data labels ${on}`,
      xml: plot(`<c:barChart><c:barDir val="col"/>${oneSeries}<c:dLbls>${inner}</c:dLbls></c:barChart>`),
      theme: false,
      meta: NO_META,
      expected: want(['column'], node('column', { ...oneSeriesExpected, showDataLabels: on ? true : undefined })),
    },
    {
      label: `series dLbls ${inner || '(empty)'} => data labels ${on}`,
      xml: plot(`<c:barChart><c:barDir val="col"/>${ser(`${tx('Revenue')}${cats('A', 'B', 'C')}${nums('val', 1, 2.5, 3)}<c:dLbls>${inner}</c:dLbls>`)}</c:barChart>`),
      theme: false,
      meta: NO_META,
      expected: want(['column'], node('column', { ...oneSeriesExpected, showDataLabels: on ? true : undefined })),
    },
  ]),
  {
    label: 'data labels on any later series or group turn them on for the chart',
    xml: plot(`<c:lineChart>${oneSeries}${ser(`${nums('val', 1)}<c:dLbls><c:showVal val="1"/></c:dLbls>`)}</c:lineChart><c:barChart><c:barDir val="col"/>${oneSeries}</c:barChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line', 'column'], node('line', { ...oneSeriesExpected, series: [{ name: 'Revenue', values: [1, 2.5, 3] }, { name: 'Series 2', values: [1] }], secondaryChartKind: 'column', secondarySeries: [{ name: 'Revenue', values: [1, 2.5, 3] }], showDataLabels: true })),
  },
  {
    label: 'a chart-level dLbls outside a group or series is not read',
    xml: plot(`<c:lineChart>${oneSeries}</c:lineChart><c:dLbls><c:showVal val="1"/></c:dLbls>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', oneSeriesExpected)),
  },
  {
    label: 'a delete on the group does not hide a series that shows values',
    xml: plot(`<c:lineChart>${ser(`${nums('val', 1)}<c:dLbls><c:showVal val="1"/></c:dLbls>`)}<c:dLbls><c:delete val="1"/></c:dLbls></c:lineChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', { series: [{ name: 'Series 1', values: [1] }], showDataLabels: true })),
  },
  // --- structure ------------------------------------------------------------------------------
  {
    label: 'the chart element can be the root, or deeper inside the part',
    xml: `<c:chart xmlns:c="${C_NS}"><c:plotArea><c:lineChart>${oneSeries}</c:lineChart></c:plotArea></c:chart>`,
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', oneSeriesExpected)),
  },
  {
    label: 'a direct c:chart child wins over a c:chart nested earlier in a sibling subtree',
    xml: `<c:chartSpace xmlns:c="${C_NS}"><c:userShapes><c:chart><c:plotArea><c:pieChart>${oneSeries}</c:pieChart></c:plotArea></c:chart></c:userShapes><c:chart><c:plotArea><c:areaChart>${oneSeries}</c:areaChart></c:plotArea></c:chart></c:chartSpace>`,
    theme: false,
    meta: NO_META,
    expected: want(['area'], node('area', oneSeriesExpected)),
  },
  {
    label: 'a chart nested below other elements is found by a descendant search',
    xml: `<c:chartSpace xmlns:c="${C_NS}"><w:wrap xmlns:w="urn:w"><w:inner><c:chart><c:plotArea><c:pieChart>${oneSeries}</c:pieChart></c:plotArea></c:chart></w:inner></w:wrap></c:chartSpace>`,
    theme: false,
    meta: NO_META,
    expected: want(['pie'], node('pie', oneSeriesExpected)),
  },
  {
    label: 'unknown chart-namespace elements are skipped, including Object.prototype member names',
    xml: plot(`<c:constructor/><c:toString/><c:hasOwnProperty/><c:__proto__/><c:valueOf/><c:surfaceChart>${oneSeries}</c:surfaceChart><c:lineChart>${oneSeries}</c:lineChart>`),
    theme: false,
    meta: NO_META,
    expected: want(['line'], node('line', oneSeriesExpected)),
  },
  {
    label: 'a plot area with only Object.prototype names has no chart element',
    xml: plot('<c:constructor/><c:toString/><c:__proto__/>'),
    theme: false,
    meta: NO_META,
    expected: null,
  },
  {
    label: 'chart elements in a foreign namespace are ignored',
    xml: plot(`<x:barChart xmlns:x="${DECOY_NS}">${oneSeries}</x:barChart>`),
    theme: false,
    meta: NO_META,
    expected: null,
  },
  { label: 'a chart without a plot area is undefined', xml: space('<c:title/>'), theme: false, meta: NO_META, expected: null },
  { label: 'a part without a chart is undefined', xml: `<c:chartSpace xmlns:c="${C_NS}"/>`, theme: false, meta: NO_META, expected: null },
  { label: 'a plot area without any chart element is undefined', xml: plot('<c:catAx/><c:valAx/>'), theme: false, meta: NO_META, expected: null },
  { label: 'malformed XML is undefined, not an exception', xml: '<c:chartSpace xmlns:c="x"><c:chart>', theme: false, meta: NO_META, expected: null },
  { label: 'empty input is undefined', xml: '', theme: false, meta: NO_META, expected: null },
  { label: 'a group without series is still a chart (kind from the group, no series, no categories)', xml: plot('<c:areaChart/>'), theme: false, meta: NO_META, expected: want(['area'], node('area', {})) },
  { label: 'the chart element in another namespace is not a chart', xml: `<x:chartSpace xmlns:x="${DECOY_NS}"><x:chart><x:plotArea/></x:chart></x:chartSpace>`, theme: false, meta: NO_META, expected: null },
];

oracleProperty({
  id: 'chart.named-charts',
  owns: [
    'packages/core/src/formats/docx/chart.ts#parseChartPartDetailed',
    'packages/core/src/formats/docx/chart.ts#parseChartPart',
    'packages/core/src/formats/docx/chart.ts#chartBool',
    'packages/core/src/formats/docx/chart.ts#dLblsShowValues',
    'packages/core/src/formats/docx/chart.ts#cChild',
    'packages/core/src/formats/docx/chart.ts#readPoints',
    'packages/core/src/formats/docx/chart.ts#toNumber',
    'packages/core/src/formats/docx/chart.ts#toText',
    'packages/core/src/formats/docx/chart.ts#cacheOf',
    'packages/core/src/formats/docx/chart.ts#readStrings',
    'packages/core/src/formats/docx/chart.ts#readNumbers',
    'packages/core/src/formats/docx/chart.ts#seriesName',
    'packages/core/src/formats/docx/chart.ts#toHexColor',
    'packages/core/src/formats/docx/chart.ts#seriesColor',
    'packages/core/src/formats/docx/chart.ts#chartTitle',
    'packages/core/src/formats/docx/chart.ts#MAX_POINTS',
    'packages/core/src/formats/docx/chart.ts#CHART_ELEMENT_KIND',
  ],
  law: {
    statement:
      'Literal ChartML maps to its literal ChartNode: every one of the 11 chart elements and bar directions, combo charts (kinds, primary vs secondary series, global Series N names), scatter x/y data, all five holder spellings and their priority, sparse / duplicate / invalid idx and the 10 000-position cap, numeric fallback to 0, series names (cache, direct v, Series N), series colors (hex, alpha, theme, line fallback, noFill), titles (rich, cached reference, meta), alt text, data labels (showVal, showPercent, delete, group vs series) and structural failures (malformed XML, no plot area, no chart element, foreign namespaces, Object.prototype names).',
    authority: 'ECMA-376 Part 1 §21.2 DrawingML Charts; core/src/formats/docx/chart.ts contract',
    limits: 'A fixed corpus; breadth is the job of chart.cached-data-mapping.',
  },
  histories: NAMED,
  work: { ratio: 1 },
  model(plan: NamedChart) {
    return plan.expected;
  },
  driver(plan: NamedChart, observe) {
    observe('chart', observeChart(plan.xml, plan.theme, metaOf(plan.meta)));
  },
  check(plan: NamedChart, observations: ReadonlyArray<Observation>, expected): Verdict {
    return checkChart(plan.label, chartObservation(observations), (expected as Expected | null) ?? undefined);
  },
});
