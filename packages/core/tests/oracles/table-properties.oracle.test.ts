import fc from 'fast-check';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import { EMPTY_RELATIONSHIPS } from '../../src/archive/opc.js';
import { DiagnosticCollector } from '../../src/diagnostics.js';
import type { DocxContext } from '../../src/formats/docx/context.js';
import { parseCellBlocks } from '../../src/formats/docx/blocks.js';
import {
  EMPTY_NUMBERING,
  NumberingState,
  applyShade,
  applyTint,
  emptyStyleSheet,
  parseTable,
  parseXml,
  type ConditionalFormat,
  type StyleDef,
  type StyleSheet,
  type TableBlock,
  type TableStyleProps,
  type Theme,
} from '../../src/index.js';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

// ---------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------

/** Conditional-format types, in the order table.ts documents they are applied (later wins). */
const COND_ORDER = [
  'band1Horz',
  'band2Horz',
  'band1Vert',
  'band2Vert',
  'firstCol',
  'lastCol',
  'firstRow',
  'lastRow',
  'nwCell',
  'neCell',
  'swCell',
  'seCell',
] as const;
type CondType = (typeof COND_ORDER)[number];

/** ECMA-376 §17.4.8 `w:cnfStyle/@w:val` bit order. */
const CNF_ORDER: readonly CondType[] = [
  'firstRow',
  'lastRow',
  'firstCol',
  'lastCol',
  'band1Vert',
  'band2Vert',
  'band1Horz',
  'band2Horz',
  'nwCell',
  'neCell',
  'swCell',
  'seCell',
];
/** Row-level `cnfStyle` flags that a row may legitimately assert. */
const ROW_CNF = new Set<CondType>(['firstRow', 'lastRow', 'band1Horz', 'band2Horz']);

const SIDES = ['top', 'right', 'bottom', 'left'] as const;
type Side = (typeof SIDES)[number];
const TABLE_EDGES = ['top', 'right', 'bottom', 'left', 'insideH', 'insideV'] as const;
type TableEdge = (typeof TABLE_EDGES)[number];

const HEX = ['FF0000', '00FF00', '0000FF', 'FFFF00', '00FFFF', 'FF00FF', '808080', '123456'] as const;

/** A colour as written in WordprocessingML: a literal, `auto`, or a theme slot with optional tint/shade. */
type ColorSpec =
  | { readonly kind: 'hex'; readonly hex: string }
  | { readonly kind: 'auto' }
  | { readonly kind: 'theme'; readonly tint?: string; readonly shade?: string };

interface EdgeDef {
  readonly val: 'nil' | 'single' | 'double' | 'dotted' | 'dashed' | 'thick';
  readonly sz: number | undefined;
  readonly color: ColorSpec;
}

/** A border edge in a plan: absent or one of the generated border definitions. */
type EdgeSpec = undefined | EdgeDef;
type EdgeMap<K extends string> = Partial<Record<K, EdgeSpec>>;

/** Cell shading as written: nothing, `nil`, `auto`, a literal fill or a theme fill. */
type ShdSpec = undefined | 'nil' | 'auto' | { readonly kind: 'hex'; readonly hex: string } | { readonly kind: 'theme'; readonly tint?: string; readonly shade?: string };

const THEME: Theme = { colors: { accent1: '4472C4' }, majorFont: {}, minorFont: {} };

interface Look {
  readonly firstRow: boolean;
  readonly lastRow: boolean;
  readonly firstColumn: boolean;
  readonly lastColumn: boolean;
  readonly noHBand: boolean;
  readonly noVBand: boolean;
}

type PAlign = undefined | 'left' | 'center' | 'right';
type BoldToggle = undefined | 'on' | 'off';

interface CondLayer {
  readonly fill: string | undefined;
  readonly edges: EdgeMap<Side>;
  readonly pAlign: PAlign;
  readonly bold: BoldToggle;
}

interface StyleLayer {
  readonly edges: EdgeMap<TableEdge>;
  readonly fill: string | undefined;
  readonly mar: Partial<Record<Side, number>>;
  readonly pAlign: PAlign;
  readonly bold: BoldToggle;
  readonly cond: readonly CondLayer[]; // index → COND_ORDER
}

interface CellPlan {
  readonly body: 'paragraph' | 'run' | 'empty';
  readonly shd: ShdSpec;
  readonly edges: EdgeMap<Side>;
  readonly mar: Partial<Record<Side, number>>;
  readonly tcW: undefined | { readonly type: 'dxa' | 'pct' | undefined; readonly w: number };
  readonly vAlign: undefined | 'top' | 'center' | 'bottom' | 'both';
  readonly cnf: string | undefined;
}

interface RowPlan {
  readonly gridBefore: number;
  readonly gridAfter: number;
  readonly height: number | undefined;
  readonly cnf: string | undefined;
  readonly cells: readonly CellPlan[];
}

interface TblW {
  readonly type: 'dxa' | 'pct' | 'auto' | undefined;
  readonly w: string;
}

interface Plan {
  readonly cols: number;
  readonly gridWidths: readonly number[] | undefined; // twips; undefined → no tblGrid
  /** `w:tblLook` element: absent, or any mix of explicit attributes and a hex `w:val` mask. */
  readonly lookPresent: boolean;
  readonly maskPresent: boolean;
  readonly attrPresent: readonly boolean[]; // per flag, in LOOK_FLAGS order
  readonly look: Look; // values of the attributes
  readonly maskLook: Look; // bits of the mask
  /** Which spelling (0..2) each tblLook flag uses when written as an attribute. */
  readonly attrSpelling: readonly number[];
  /** How row/cell `cnfStyle` flags are written. */
  readonly cnfMode: 'val' | 'attrs' | 'both' | 'badVal';
  readonly styleMode: 'none' | 'T0' | 'T1' | 'default';
  readonly t0: StyleLayer;
  readonly t1: StyleLayer;
  readonly directEdges: EdgeMap<TableEdge>;
  readonly directFill: string | undefined;
  readonly directMar: Partial<Record<Side, number>>;
  readonly tblW: TblW | undefined;
  readonly jc: string | undefined;
  readonly tblJc: string | undefined;
  readonly tblInd: undefined | { readonly type: 'dxa' | 'pct' | undefined; readonly w: number };
  readonly rows: readonly RowPlan[];
}

const DEFAULT_LOOK: Look = { firstRow: true, lastRow: false, firstColumn: true, lastColumn: false, noHBand: false, noVBand: true };

// ---------------------------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------------------------

const arbHex = fc.constantFrom(...HEX);
const arbOptHex = fc.option(arbHex, { nil: undefined });
const EDGE_DEFS: readonly EdgeDef[] = [
  { val: 'nil', sz: undefined, color: { kind: 'auto' } },
  { val: 'single', sz: undefined, color: { kind: 'hex', hex: 'FF0000' } },
  { val: 'single', sz: 12, color: { kind: 'hex', hex: '00FF00' } },
  { val: 'double', sz: 4, color: { kind: 'hex', hex: '0000FF' } },
  { val: 'dotted', sz: undefined, color: { kind: 'hex', hex: 'FFFF00' } },
  { val: 'dashed', sz: 8, color: { kind: 'hex', hex: '00FFFF' } },
  { val: 'thick', sz: 24, color: { kind: 'hex', hex: 'FF00FF' } },
  { val: 'single', sz: undefined, color: { kind: 'auto' } },
  { val: 'single', sz: undefined, color: { kind: 'theme' } },
  { val: 'single', sz: 12, color: { kind: 'theme', tint: '99' } },
  { val: 'single', sz: 4, color: { kind: 'theme', shade: 'BF' } },
];
const arbEdge: fc.Arbitrary<EdgeSpec> = fc.constantFrom<EdgeSpec>(undefined, undefined, ...EDGE_DEFS);
const arbShd = fc.constantFrom<ShdSpec>(
  undefined,
  undefined,
  'nil',
  'auto',
  ...HEX.map((hex): ShdSpec => ({ kind: 'hex', hex })),
  { kind: 'theme' },
  { kind: 'theme', tint: '99' },
  { kind: 'theme', shade: 'BF' },
);
const arbPAlign = fc.constantFrom<PAlign>(undefined, undefined, 'left', 'center', 'right');
const arbBold = fc.constantFrom<BoldToggle>(undefined, undefined, 'on', 'off');
const arbTwips = fc.constantFrom(0, 40, 100, 216, 360);
const arbOptTwips = fc.option(arbTwips, { nil: undefined });
const arbBit = fc.constantFrom('0', '1');
/** cnfStyle overrides are rarer than the computed selection, so the computed path gets most of the budget. */
const arbCnf = fc.oneof(
  { weight: 4, arbitrary: fc.constant<string | undefined>(undefined) },
  { weight: 1, arbitrary: fc.array(arbBit, { minLength: 12, maxLength: 12 }).map((bits): string | undefined => bits.join('')) },
);

function arbEdgeMap<K extends string>(keys: readonly K[]): fc.Arbitrary<EdgeMap<K>> {
  return fc.array(arbEdge, { minLength: keys.length, maxLength: keys.length }).map((vals) => {
    const out: EdgeMap<K> = {};
    keys.forEach((k, i) => {
      if (vals[i] !== undefined) out[k] = vals[i];
    });
    return out;
  });
}

const arbMar: fc.Arbitrary<Partial<Record<Side, number>>> = fc
  .array(arbOptTwips, { minLength: 4, maxLength: 4 })
  .map((vals) => {
    const out: Partial<Record<Side, number>> = {};
    SIDES.forEach((s, i) => {
      if (vals[i] !== undefined) out[s] = vals[i];
    });
    return out;
  });

const arbCond: fc.Arbitrary<CondLayer> = fc.record({ fill: arbOptHex, edges: arbEdgeMap(SIDES), pAlign: arbPAlign, bold: arbBold });

const arbStyleLayer: fc.Arbitrary<StyleLayer> = fc.record({
  edges: arbEdgeMap(TABLE_EDGES),
  fill: arbOptHex,
  mar: arbMar,
  pAlign: arbPAlign,
  bold: arbBold,
  cond: fc.array(arbCond, { minLength: COND_ORDER.length, maxLength: COND_ORDER.length }),
});

const arbLook: fc.Arbitrary<Look> = fc.record({
  firstRow: fc.boolean(),
  lastRow: fc.boolean(),
  firstColumn: fc.constantFrom(true, true, false),
  lastColumn: fc.boolean(),
  noHBand: fc.boolean(),
  noVBand: fc.constantFrom(false, false, true),
});

const arbCell: fc.Arbitrary<CellPlan> = fc.record({
  body: fc.constantFrom<'paragraph' | 'run' | 'empty'>('paragraph', 'run', 'run', 'empty'),
  shd: arbShd,
  edges: arbEdgeMap(SIDES),
  mar: arbMar,
  tcW: fc.option(
    fc.record({
      type: fc.constantFrom<'dxa' | 'pct' | undefined>('dxa', 'dxa', 'pct', undefined),
      w: fc.constantFrom(0, 720, 1440, 2000),
    }),
    { nil: undefined },
  ),
  vAlign: fc.constantFrom<undefined | 'top' | 'center' | 'bottom' | 'both'>(undefined, 'top', 'center', 'bottom', 'both'),
  cnf: arbCnf,
});

const arbTblW: fc.Arbitrary<TblW | undefined> = fc.option(
  fc.record({
    type: fc.constantFrom<'dxa' | 'pct' | 'auto' | undefined>('dxa', 'pct', 'auto', undefined),
    w: fc.constantFrom('0', '2880', '8640', '2500', '5000', '12000', '50%', '150%', '0%'),
  }),
  { nil: undefined },
);

const arbAlign = fc.constantFrom<string | undefined>(undefined, 'left', 'start', 'center', 'right', 'end', 'both');

const arbTable: fc.Arbitrary<Plan> = fc
  .tuple(fc.integer({ min: 3, max: 4 }), fc.integer({ min: 1, max: 4 }))
  .chain(([cols, rowCount]) => {
    const arbRow = fc
      .record({ gridBefore: fc.constantFrom(0, 0, 1), gridAfter: fc.constantFrom(0, 0, 1) })
      .chain(({ gridBefore, gridAfter }) =>
        fc.record({
          gridBefore: fc.constant(gridBefore),
          gridAfter: fc.constant(gridAfter),
          height: fc.constantFrom<number | undefined>(undefined, 0, 240, 480),
          cnf: arbCnf,
          cells: fc.array(arbCell, { minLength: cols - gridBefore - gridAfter, maxLength: cols - gridBefore - gridAfter }),
        }),
      );
    return fc.record({
      cols: fc.constant(cols),
      gridWidths: fc.option(
        fc.array(fc.constantFrom(0, 1440, 2160, 2880), { minLength: cols, maxLength: cols }),
        { nil: undefined },
      ),
      lookPresent: fc.constantFrom(true, true, false),
      maskPresent: fc.boolean(),
      attrPresent: fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
      look: arbLook,
      maskLook: arbLook,
      cnfMode: fc.constantFrom<'val' | 'attrs' | 'both' | 'badVal'>('val', 'val', 'attrs', 'both', 'badVal'),
      attrSpelling: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 6, maxLength: 6 }),
      styleMode: fc.constantFrom<'none' | 'T0' | 'T1' | 'default'>('none', 'T0', 'T1', 'default'),
      t0: arbStyleLayer,
      t1: arbStyleLayer,
      directEdges: arbEdgeMap(TABLE_EDGES),
      directFill: arbOptHex,
      directMar: arbMar,
      tblW: arbTblW,
      jc: arbAlign,
      tblJc: arbAlign,
      tblInd: fc.option(
        fc.record({
          type: fc.constantFrom<'dxa' | 'pct' | undefined>('dxa', 'pct', undefined),
          w: fc.constantFrom(-720, 0, 360, 1440),
        }),
        { nil: undefined },
      ),
      rows: fc.array(arbRow, { minLength: rowCount, maxLength: rowCount }),
    });
  })
  .map((plan) => normalize(plan as Plan));

const LOOK_FLAGS = ['firstRow', 'lastRow', 'firstColumn', 'lastColumn', 'noHBand', 'noVBand'] as const;

/** The effective `tblLook` flags: an explicit attribute, else the hex mask bit, else the default. */
function effectiveLook(plan: Plan): Look {
  if (!plan.lookPresent) return DEFAULT_LOOK;
  const out = {} as { -readonly [K in keyof Look]: boolean };
  LOOK_FLAGS.forEach((name, i) => {
    out[name] = plan.attrPresent[i] ? plan.look[name] : plan.maskPresent ? plan.maskLook[name] : DEFAULT_LOOK[name];
  });
  return out;
}

/** Without a `w:tblGrid` the last column is unknowable while parsing, so plans never ask for one. */
function normalize(plan: Plan): Plan {
  if (plan.gridWidths !== undefined || !effectiveLook(plan).lastColumn) return plan;
  // Force the effective flag off through whichever source supplies it.
  return {
    ...plan,
    look: { ...plan.look, lastColumn: false },
    maskLook: { ...plan.maskLook, lastColumn: false },
    ...(plan.lookPresent && !plan.attrPresent[3] && !plan.maskPresent ? { lookPresent: false } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// XML + sheet construction
// ---------------------------------------------------------------------------------------------

function edgeXml(name: string, e: EdgeSpec): string {
  if (e === undefined) return '';
  if (e.val === 'nil') return `<w:${name} w:val="nil"/>`;
  const sz = e.sz === undefined ? '' : ` w:sz="${e.sz}"`;
  return `<w:${name} w:val="${e.val}"${sz} ${colorAttrs(e.color, { val: 'color', theme: 'themeColor', tint: 'themeTint', shade: 'themeShade' })}/>`;
}

function shdXml(shd: NonNullable<ShdSpec>): string {
  if (shd === 'nil') return '<w:shd w:val="nil"/>';
  if (shd === 'auto') return '<w:shd w:val="clear" w:fill="auto"/>';
  if (shd.kind === 'hex') return `<w:shd w:val="clear" w:color="auto" w:fill="${shd.hex}"/>`;
  return `<w:shd w:val="clear" w:color="auto" ${colorAttrs(shd, { val: 'fill', theme: 'themeFill', tint: 'themeFillTint', shade: 'themeFillShade' })}/>`;
}

function marXml(tag: string, mar: Partial<Record<Side, number>>): string {
  const inner = SIDES.map((s) => (mar[s] === undefined ? '' : `<w:${s} w:w="${mar[s]}" w:type="dxa"/>`)).join('');
  return inner === '' ? '' : `<w:${tag}>${inner}</w:${tag}>`;
}

function bordersXml(tag: string, edges: EdgeMap<string>, keys: readonly string[]): string {
  const inner = keys.map((k) => edgeXml(k, edges[k])).join('');
  return inner === '' ? '' : `<w:${tag}>${inner}</w:${tag}>`;
}

function lookXml(plan: Plan): string {
  if (!plan.lookPresent) return '';
  const attrs: string[] = [];
  LOOK_FLAGS.forEach((name, i) => {
    if (!plan.attrPresent[i]) return;
    const spelling = (plan.look[name] ? ['1', 'true', 'on'] : ['0', 'false', 'off'])[plan.attrSpelling[i] ?? 0]!;
    attrs.push(`w:${name}="${spelling}"`);
  });
  if (plan.maskPresent) {
    const l = plan.maskLook;
    const mask =
      (l.firstRow ? 0x20 : 0) | (l.lastRow ? 0x40 : 0) | (l.firstColumn ? 0x80 : 0) | (l.lastColumn ? 0x100 : 0) | (l.noHBand ? 0x200 : 0) | (l.noVBand ? 0x400 : 0);
    attrs.push(`w:val="${mask.toString(16).padStart(4, '0')}"`);
  }
  return `<w:tblLook ${attrs.join(' ')}/>`;
}

const CNF_ATTRS: Readonly<Record<CondType, string>> = {
  firstRow: 'firstRow',
  lastRow: 'lastRow',
  firstCol: 'firstColumn',
  lastCol: 'lastColumn',
  band1Vert: 'oddVBand',
  band2Vert: 'evenVBand',
  band1Horz: 'oddHBand',
  band2Horz: 'evenHBand',
  nwCell: 'firstRowFirstColumn',
  neCell: 'firstRowLastColumn',
  swCell: 'lastRowFirstColumn',
  seCell: 'lastRowLastColumn',
};

function cnfXml(bits: string | undefined, mode: Plan['cnfMode']): string {
  if (bits === undefined) return '';
  const attrs = CNF_ORDER.map((type, i) => `w:${CNF_ATTRS[type]}="${bits[i] === '1' ? 'on' : '0'}"`).join(' ');
  switch (mode) {
    case 'val':
      return `<w:cnfStyle w:val="${bits}"/>`;
    case 'attrs':
      return `<w:cnfStyle ${attrs}/>`;
    case 'both':
      return `<w:cnfStyle w:val="${bits}" ${attrs}/>`;
    case 'badVal':
      // A malformed mask carries no information; the attributes still apply.
      return `<w:cnfStyle w:val="10x" ${attrs}/>`;
  }
}

function colorAttrs(color: ColorSpec, names: { val: string; theme: string; tint: string; shade: string }): string {
  switch (color.kind) {
    case 'hex':
      return `w:${names.val}="${color.hex}"`;
    case 'auto':
      return `w:${names.val}="auto"`;
    case 'theme':
      return `w:${names.val}="auto" w:${names.theme}="accent1"${color.tint !== undefined ? ` w:${names.tint}="${color.tint}"` : ''}${color.shade !== undefined ? ` w:${names.shade}="${color.shade}"` : ''}`;
  }
}

function tablePlanXml(plan: Plan): string {
  const tblPr: string[] = [];
  if (plan.styleMode === 'T0' || plan.styleMode === 'T1') tblPr.push(`<w:tblStyle w:val="${plan.styleMode}"/>`);
  if (plan.tblW !== undefined) tblPr.push(`<w:tblW${plan.tblW.type === undefined ? '' : ` w:type="${plan.tblW.type}"`} w:w="${plan.tblW.w}"/>`);
  if (plan.jc !== undefined) tblPr.push(`<w:jc w:val="${plan.jc}"/>`);
  if (plan.tblJc !== undefined) tblPr.push(`<w:tblJc w:val="${plan.tblJc}"/>`);
  if (plan.tblInd !== undefined) tblPr.push(`<w:tblInd${plan.tblInd.type === undefined ? '' : ` w:type="${plan.tblInd.type}"`} w:w="${plan.tblInd.w}"/>`);
  tblPr.push(bordersXml('tblBorders', plan.directEdges, TABLE_EDGES));
  if (plan.directFill !== undefined) tblPr.push(`<w:shd w:val="clear" w:color="auto" w:fill="${plan.directFill}"/>`);
  tblPr.push(marXml('tblCellMar', plan.directMar));
  tblPr.push(lookXml(plan));
  const grid =
    plan.gridWidths === undefined ? '' : `<w:tblGrid>${plan.gridWidths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`;

  const rows = plan.rows
    .map((row) => {
      const trPr: string[] = [];
      if (row.cnf !== undefined) trPr.push(cnfXml(row.cnf, plan.cnfMode));
      if (row.height !== undefined) trPr.push(`<w:trHeight w:val="${row.height}"/>`);
      if (row.gridBefore > 0) trPr.push(`<w:gridBefore w:val="${row.gridBefore}"/>`);
      if (row.gridAfter > 0) trPr.push(`<w:gridAfter w:val="${row.gridAfter}"/>`);
      const cells = row.cells
        .map((cell) => {
          const tcPr: string[] = [];
          if (cell.cnf !== undefined) tcPr.push(cnfXml(cell.cnf, plan.cnfMode));
          if (cell.tcW !== undefined) tcPr.push(`<w:tcW${cell.tcW.type === undefined ? '' : ` w:type="${cell.tcW.type}"`} w:w="${cell.tcW.w}"/>`);
          tcPr.push(bordersXml('tcBorders', cell.edges, SIDES));
          if (cell.shd !== undefined) tcPr.push(shdXml(cell.shd));
          tcPr.push(marXml('tcMar', cell.mar));
          if (cell.vAlign !== undefined) tcPr.push(`<w:vAlign w:val="${cell.vAlign}"/>`);
          const body = cell.body === 'empty' ? '' : cell.body === 'run' ? '<w:p><w:r><w:t>x</w:t></w:r></w:p>' : '<w:p/>';
          return `<w:tc><w:tcPr>${tcPr.join('')}</w:tcPr>${body}</w:tc>`;
        })
        .join('');
      return `<w:tr><w:trPr>${trPr.join('')}</w:trPr>${cells}</w:tr>`;
    })
    .join('');
  return `<w:tbl xmlns:w="${W_NS}"><w:tblPr>${tblPr.join('')}</w:tblPr>${grid}${rows}</w:tbl>`;
}

interface BorderObject {
  style: 'single' | 'double' | 'dotted' | 'dashed' | 'thick' | 'none';
  widthPt: number;
  color?: string;
}

function resolveHex(color: ColorSpec): string | undefined {
  if (color.kind === 'hex') return color.hex;
  if (color.kind === 'auto') return undefined;
  let hex = THEME.colors.accent1!;
  if (color.tint !== undefined) hex = applyTint(hex, color.tint);
  if (color.shade !== undefined) hex = applyShade(hex, color.shade);
  return hex;
}

/** The IR border an edge definition must produce. */
function edgeObject(e: EdgeDef): BorderObject {
  if (e.val === 'nil') return { style: 'none', widthPt: 0 };
  const hex = resolveHex(e.color);
  return { style: e.val, widthPt: (e.sz ?? 4) / 8, ...(hex !== undefined ? { color: `#${hex.toLowerCase()}` } : {}) };
}

function styleDef(id: string, basedOn: string | undefined, layer: StyleLayer): StyleDef {
  const conditional = new Map<string, ConditionalFormat>();
  COND_ORDER.forEach((type, i) => {
    const c = layer.cond[i]!;
    const borders = toTableBorders(c.edges);
    const fmt: ConditionalFormat = {
      rPr: c.bold !== undefined ? { bold: c.bold } : {},
      pPr: c.pAlign !== undefined ? { alignment: c.pAlign } : {},
    };
    if (c.fill !== undefined) fmt.backgroundColor = c.fill;
    if (borders !== undefined) fmt.borders = borders;
    conditional.set(type, fmt);
  });
  const table: TableStyleProps = { conditional };
  const borders = toTableBorders(layer.edges);
  if (borders !== undefined) table.borders = borders;
  if (layer.fill !== undefined) table.backgroundColor = layer.fill;
  const mar = toMargins(layer.mar);
  if (mar !== undefined) table.cellMarginPt = mar;
  return {
    id,
    type: 'table',
    isDefault: false,
    pPr: layer.pAlign !== undefined ? { alignment: layer.pAlign } : {},
    rPr: layer.bold !== undefined ? { bold: layer.bold } : {},
    table,
    ...(basedOn !== undefined ? { basedOn } : {}),
  };
}

function toTableBorders(edges: EdgeMap<string>): Record<string, BorderObject> | undefined {
  const out: Record<string, BorderObject> = {};
  for (const [k, v] of Object.entries(edges)) if (v !== undefined) out[k] = edgeObject(v);
  return Object.keys(out).length > 0 ? out : undefined;
}

function toMargins(mar: Partial<Record<Side, number>>): Partial<Record<Side, number>> | undefined {
  const out: Partial<Record<Side, number>> = {};
  for (const s of SIDES) if (mar[s] !== undefined) out[s] = mar[s]! / 20;
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildSheet(plan: Plan): StyleSheet {
  const base = emptyStyleSheet();
  const styles = new Map<string, StyleDef>();
  styles.set('T0', styleDef('T0', undefined, plan.t0));
  styles.set('T1', styleDef('T1', 'T0', plan.t1));
  return { ...base, styles, ...(plan.styleMode === 'default' ? { defaultTableStyleId: 'T1' } : {}) };
}

function makeContext(styles: StyleSheet): DocxContext {
  return {
    archive: { parts: new Map(), totalBytes: 0, lowerIndex: new Map() },
    theme: THEME,
    styles,
    numbering: new NumberingState(EMPTY_NUMBERING),
    diagnostics: new DiagnosticCollector(),
    assets: {},
    counters: { footnote: 0, endnote: 0, paragraph: 0 },
    headerFooterCache: new Map(),
    partPath: 'word/document.xml',
    rels: EMPTY_RELATIONSHIPS,
    table: undefined,
    fieldStack: [],
    activeCommentIds: new Set<string>(),
  };
}

// ---------------------------------------------------------------------------------------------
// Observation (production side) and model (independent reference)
// ---------------------------------------------------------------------------------------------

interface CellView {
  readonly spacer: boolean;
  readonly colSpan: number;
  readonly fill: string | undefined;
  readonly borders: Record<Side, string | undefined>;
  readonly padding: Record<Side, number> | undefined;
  readonly widthPt: number | undefined;
  readonly vAlign: string | undefined;
  /** First block of the cell: its kind, paragraph alignment, bold run flag and spacing. */
  readonly body: unknown;
}

interface TableView {
  readonly columnWidthsPt: readonly number[];
  readonly widthPt: number | undefined;
  readonly widthPct: number | undefined;
  readonly alignment: string | undefined;
  readonly indentPt: number | undefined;
  readonly outer: Record<Side, string | undefined>;
  readonly rowHeights: readonly (number | undefined)[];
  readonly rows: readonly (readonly CellView[])[];
}

function edgeView(edge: { style: string; widthPt: number; color?: string } | undefined): string | undefined {
  if (edge === undefined) return undefined;
  return `${edge.style}|${edge.widthPt}|${edge.color ?? '-'}`;
}

function sideViews(b: Partial<Record<Side, { style: string; widthPt: number; color?: string }>> | undefined): Record<Side, string | undefined> {
  return { top: edgeView(b?.top), right: edgeView(b?.right), bottom: edgeView(b?.bottom), left: edgeView(b?.left) };
}

function bodyView(blocks: TableBlock['rows'][number]['cells'][number]['blocks']): unknown {
  const first = blocks[0];
  if (first === undefined) return 'none';
  if (first.kind !== 'paragraph') return first.kind;
  const run = first.children.find((n) => n.kind === 'text');
  return {
    kind: 'paragraph',
    alignment: first.style.alignment,
    spaceBeforePt: first.style.spaceBeforePt,
    spaceAfterPt: first.style.spaceAfterPt,
    widowControl: first.pagination.widowControl,
    bold: run?.kind === 'text' ? run.style.bold === true : undefined,
    children: first.children.length,
  };
}

function observeTable(table: TableBlock): TableView {
  return {
    columnWidthsPt: table.columnWidthsPt,
    widthPt: table.widthPt,
    widthPct: table.widthPct,
    alignment: table.alignment,
    indentPt: table.indentPt,
    outer: sideViews(table.borders),
    rowHeights: table.rows.map((r) => r.heightPt),
    rows: table.rows.map((row) =>
      row.cells.map((c) => ({
        spacer: c.blocks.length === 0,
        colSpan: c.colSpan,
        fill: c.backgroundColor,
        borders: sideViews(c.borders),
        padding: c.paddingPt === undefined ? undefined : { top: c.paddingPt.top, right: c.paddingPt.right, bottom: c.paddingPt.bottom, left: c.paddingPt.left },
        widthPt: c.widthPt,
        vAlign: c.verticalAlign,
        body: bodyView(c.blocks),
      })),
    ),
  };
}

function edgeExpect(e: EdgeSpec): string | undefined {
  if (e === undefined) return undefined;
  const o = edgeObject(e);
  return `${o.style}|${o.widthPt}|${o.color ?? '-'}`;
}

/** Style properties after `basedOn` merging (derived overrides base, per edge / per side / per type). */
interface EffectiveStyle {
  readonly edges: EdgeMap<TableEdge>;
  readonly fill: string | undefined;
  readonly mar: Partial<Record<Side, number>>;
  readonly pAlign: PAlign;
  readonly bold: BoldToggle;
  readonly cond: ReadonlyMap<CondType, { fill: string | undefined; edges: EdgeMap<Side>; pAlign: PAlign; bold: BoldToggle }>;
}

function effectiveStyle(plan: Plan): EffectiveStyle {
  const chain: StyleLayer[] = plan.styleMode === 'none' ? [] : plan.styleMode === 'T0' ? [plan.t0] : [plan.t0, plan.t1];
  const edges: EdgeMap<TableEdge> = {};
  const mar: Partial<Record<Side, number>> = {};
  let fill: string | undefined;
  let pAlign: PAlign;
  let bold: BoldToggle;
  const cond = new Map<CondType, { fill: string | undefined; edges: EdgeMap<Side>; pAlign: PAlign; bold: BoldToggle }>();
  for (const type of COND_ORDER) cond.set(type, { fill: undefined, edges: {}, pAlign: undefined, bold: undefined });
  for (const layer of chain) {
    for (const k of TABLE_EDGES) if (layer.edges[k] !== undefined) edges[k] = layer.edges[k];
    for (const s of SIDES) if (layer.mar[s] !== undefined) mar[s] = layer.mar[s]!;
    if (layer.fill !== undefined) fill = layer.fill;
    if (layer.pAlign !== undefined) pAlign = layer.pAlign;
    if (layer.bold !== undefined) bold = layer.bold;
    COND_ORDER.forEach((type, i) => {
      const slot = cond.get(type)!;
      const c = layer.cond[i]!;
      if (c.fill !== undefined) slot.fill = c.fill;
      if (c.pAlign !== undefined) slot.pAlign = c.pAlign;
      if (c.bold !== undefined) slot.bold = c.bold;
      for (const s of SIDES) if (c.edges[s] !== undefined) slot.edges[s] = c.edges[s];
    });
  }
  return { edges, fill, mar, pAlign, bold, cond };
}

function cnfSet(val: string | undefined): Set<CondType> | undefined {
  if (val === undefined) return undefined;
  const out = new Set<CondType>();
  CNF_ORDER.forEach((k, i) => {
    if (val[i] === '1') out.add(k);
  });
  return out.size > 0 ? out : undefined;
}

function modelTable(plan: Plan): TableView {
  const look = effectiveLook(plan);
  const style = effectiveStyle(plan);
  const rowsN = plan.rows.length;
  const colsN = plan.cols;
  const hasGrid = plan.gridWidths !== undefined;

  // Column widths: tblGrid, else the first single-span cell width seen per column.
  const widths: number[] = hasGrid ? plan.gridWidths!.map((w) => w / 20) : new Array<number>(colsN).fill(0);
  if (!hasGrid) {
    for (const row of plan.rows) {
      row.cells.forEach((cell, i) => {
        const g = row.gridBefore + i;
        const w = cellDxaWidth(cell);
        if (w !== undefined && widths[g] === 0) widths[g] = w;
      });
    }
  }
  const sumWidth = (start: number, span: number): number | undefined => {
    let sum = 0;
    for (let i = start; i < start + span; i++) sum += widths[i] ?? 0;
    return sum > 0 ? sum : undefined;
  };

  // Table-level.
  const tblW = plan.tblW;
  let widthPt: number | undefined;
  let widthPct: number | undefined;
  if (tblW !== undefined) {
    if (tblW.type === 'pct') {
      const n = tblW.w.endsWith('%') ? Number.parseFloat(tblW.w) : Number.parseFloat(tblW.w) / 50;
      if (Number.isFinite(n) && n > 0) widthPct = Math.min(100, Math.max(0, n));
    } else if (tblW.type === undefined || tblW.type === 'dxa') {
      const w = Number(tblW.w);
      if (w > 0) widthPt = w / 20;
    }
  }
  const jc = plan.jc ?? plan.tblJc;
  const alignment = jc === 'left' || jc === 'start' ? 'left' : jc === 'center' ? 'center' : jc === 'right' || jc === 'end' ? 'right' : undefined;
  let indentPt: number | undefined;
  if (plan.tblInd !== undefined && (plan.tblInd.type === undefined || plan.tblInd.type === 'dxa') && plan.tblInd.w !== 0) indentPt = plan.tblInd.w / 20;

  const outerEdge = (k: Side): string | undefined => edgeExpect(plan.directEdges[k] ?? style.edges[k]);
  const outer = { top: outerEdge('top'), right: outerEdge('right'), bottom: outerEdge('bottom'), left: outerEdge('left') };

  const DEFAULT_PAD = { top: 0, right: 5.4, bottom: 0, left: 5.4 };
  const tableFill = plan.directFill ?? style.fill;

  const rows: CellView[][] = plan.rows.map((row, r) => {
    const out: CellView[] = [];
    if (row.gridBefore > 0) out.push({ spacer: true, colSpan: row.gridBefore, fill: undefined, borders: sideViews(undefined), padding: undefined, widthPt: sumWidth(0, row.gridBefore), vAlign: undefined, body: 'none' });
    row.cells.forEach((cell, i) => {
      const g = row.gridBefore + i;
      const isFirstRow = look.firstRow && r === 0;
      const isLastRow = look.lastRow && r === rowsN - 1;
      const isFirstCol = look.firstColumn && g === 0;
      const isLastCol = look.lastColumn && hasGrid && g === colsN - 1;

      const keys = new Set<CondType>();
      const dataRow = r - (look.firstRow ? 1 : 0);
      if (!look.noHBand && dataRow >= 0 && !isLastRow) keys.add(dataRow % 2 === 0 ? 'band1Horz' : 'band2Horz');
      const bandCol = g - (look.firstColumn ? 1 : 0);
      if (!look.noVBand && bandCol >= 0 && !isLastCol) keys.add(bandCol % 2 === 0 ? 'band1Vert' : 'band2Vert');
      if (isFirstCol) keys.add('firstCol');
      if (isLastCol) keys.add('lastCol');
      if (isFirstRow) keys.add('firstRow');
      if (isLastRow) keys.add('lastRow');
      if (isFirstRow && isFirstCol) keys.add('nwCell');
      if (isFirstRow && isLastCol) keys.add('neCell');
      if (isLastRow && isFirstCol) keys.add('swCell');
      if (isLastRow && isLastCol) keys.add('seCell');

      const cellCnf = cnfSet(cell.cnf);
      const rowCnf = cnfSet(row.cnf);
      let selected: Set<CondType> = keys;
      if (cellCnf !== undefined) {
        selected = new Set(cellCnf);
        if (rowCnf !== undefined && ![...cellCnf].some((k) => ROW_CNF.has(k))) {
          for (const k of rowCnf) if (ROW_CNF.has(k)) selected.add(k);
        }
      } else if (rowCnf !== undefined) {
        selected = new Set([...keys].filter((k) => !ROW_CNF.has(k)));
        for (const k of rowCnf) if (ROW_CNF.has(k)) selected.add(k);
      }

      let condFill: string | undefined;
      let pAlign = style.pAlign;
      let bold = style.bold;
      const condEdges: EdgeMap<Side> = {};
      for (const type of COND_ORDER) {
        if (!selected.has(type)) continue;
        const c = style.cond.get(type)!;
        if (c.fill !== undefined) condFill = c.fill;
        if (c.pAlign !== undefined) pAlign = c.pAlign;
        if (c.bold !== undefined) bold = c.bold;
        for (const s of SIDES) if (c.edges[s] !== undefined) condEdges[s] = c.edges[s];
      }

      const cellFill = cell.shd === undefined || cell.shd === 'nil' || cell.shd === 'auto' ? undefined : resolveHex(cell.shd);
      const fill = cellFill ?? condFill ?? tableFill;

      // Border precedence: tcBorders > direct tblBorders > conditional > table style; inner edges use insideH/V.
      const edge = (s: Side, outerEdge: boolean): string | undefined => {
        const inner: TableEdge = s === 'top' || s === 'bottom' ? 'insideH' : 'insideV';
        const key: TableEdge = outerEdge ? s : inner;
        return edgeExpect(cell.edges[s] ?? plan.directEdges[key] ?? condEdges[s] ?? style.edges[key]);
      };
      const borders = {
        top: edge('top', r === 0),
        right: edge('right', g === colsN - 1),
        bottom: edge('bottom', r === rowsN - 1),
        left: edge('left', g === 0),
      };

      const padding = { ...DEFAULT_PAD };
      for (const s of SIDES) {
        const v = cell.mar[s] !== undefined ? cell.mar[s]! / 20 : plan.directMar[s] !== undefined ? plan.directMar[s]! / 20 : style.mar[s] !== undefined ? style.mar[s]! / 20 : undefined;
        if (v !== undefined) padding[s] = v;
      }
      const vAlign = cell.vAlign === 'center' ? 'middle' : cell.vAlign === 'bottom' ? 'bottom' : cell.vAlign === 'top' ? 'top' : undefined;
      out.push({
        spacer: false,
        colSpan: 1,
        fill: fill === undefined ? undefined : `#${fill.toLowerCase()}`,
        borders,
        padding,
        widthPt: cellDxaWidth(cell) ?? sumWidth(g, 1),
        vAlign,
        // The table layer's paragraph/run formatting reaches cell paragraphs; an empty cell gets a compact placeholder.
        body:
          cell.body === 'empty'
            ? { kind: 'paragraph', alignment: undefined, spaceBeforePt: 0, spaceAfterPt: 0, widowControl: true, bold: undefined, children: 0 }
            : { kind: 'paragraph', alignment: pAlign, spaceBeforePt: 0, spaceAfterPt: 0, widowControl: true, bold: cell.body === 'run' ? bold === 'on' : undefined, children: cell.body === 'run' ? 1 : 0 },
      });
    });
    if (row.gridAfter > 0) {
      const start = row.gridBefore + row.cells.length;
      out.push({ spacer: true, colSpan: row.gridAfter, fill: undefined, borders: sideViews(undefined), padding: undefined, widthPt: sumWidth(start, row.gridAfter), vAlign: undefined, body: 'none' });
    }
    return out;
  });

  return {
    columnWidthsPt: widths,
    widthPt,
    widthPct,
    alignment,
    indentPt,
    outer,
    rowHeights: plan.rows.map((r) => (r.height !== undefined && r.height > 0 ? r.height / 20 : undefined)),
    rows,
  };
}

function cellDxaWidth(cell: CellPlan): number | undefined {
  const w = cell.tcW;
  if (w === undefined || (w.type !== undefined && w.type !== 'dxa')) return undefined;
  return w.w > 0 ? w.w / 20 : undefined;
}

function drive(plan: Plan, observe: (checkpoint: string, value: unknown) => void): void {
  try {
    const table = parseTable(parseXml(tablePlanXml(plan)), makeContext(buildSheet(plan)), parseCellBlocks);
    observe('table', observeTable(table));
  } catch (error) {
    observe('table', `threw: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function slice(view: unknown, pick: (t: TableView) => unknown): unknown {
  return typeof view === 'string' ? view : pick(view as TableView);
}

const histories = { arbitrary: arbTable, runs: 600, fixedSeeds: [5, 77] };

const byCheckpoint = (observations: ReadonlyArray<Observation>): Map<string, unknown> => new Map(observations.map((o) => [o.checkpoint, o.value]));

// ---------------------------------------------------------------------------------------------
// Laws
// ---------------------------------------------------------------------------------------------

oracleProperty({
  id: 'table.conditional-format-selection',
  owns: [
    'packages/core/src/formats/docx/table.ts#parseTable',
    'packages/core/src/formats/docx/styles.ts#effectiveTableStyle',
  ],
  law: {
    statement:
      'A cell’s background is its own w:shd, else the last applicable conditional format (tblLook flags, first/last row/column, row/column banding that skips special rows/columns, and row/cell cnfStyle overrides, applied in document order), else the direct table shading, else the table style shading, with basedOn merging per conditional type.',
    authority: 'ECMA-376 §17.4.4/§17.7.6 (tblLook, tblStylePr, cnfStyle) & core/src/formats/docx/table.ts COND_ORDER',
    limits: 'Plain grids of 1–4 rows × 3–4 columns with optional gridBefore/gridAfter spacers; no merged cells.',
  },
  histories,
  model: modelTable,
  driver: drive,
  check(_plan, observations: ReadonlyArray<Observation>, expected: TableView): Verdict {
    const t = byCheckpoint(observations).get('table');
    return (
      differs('table', 'cell backgrounds', slice(t, (v) => v.rows.map((r) => r.map((c) => c.fill))), expected.rows.map((r) => r.map((c) => c.fill))) ?? pass
    );
  },
});

oracleProperty({
  id: 'table.border-precedence',
  owns: [
    'packages/core/src/formats/docx/table.ts#parseTable',
    'packages/core/src/formats/docx/styles.ts#effectiveTableStyle',
  ],
  law: {
    statement:
      'Each cell edge resolves tcBorders > direct tblBorders > conditional-format borders > table-style borders, using insideH/insideV for interior edges; explicit nil borders still win; the table’s outer borders are the direct tblBorders over the merged style borders.',
    authority: 'ECMA-376 §17.4.38 (tblBorders), §17.4.66 (tcBorders), §17.7.6 & core/src/formats/docx/table.ts',
    limits: 'Single-line 0.5pt coloured borders and nil; the conditional-format borders cover the four outer sides.',
  },
  histories,
  model: modelTable,
  driver: drive,
  check(_plan, observations: ReadonlyArray<Observation>, expected: TableView): Verdict {
    const t = byCheckpoint(observations).get('table');
    return (
      differs('table', 'cell borders', slice(t, (v) => v.rows.map((r) => r.map((c) => c.borders))), expected.rows.map((r) => r.map((c) => c.borders))) ??
      differs('table', 'table outer borders', slice(t, (v) => v.outer), expected.outer) ??
      pass
    );
  },
});

oracleProperty({
  id: 'table.layout-properties',
  owns: [
    'packages/core/src/formats/docx/table.ts#parseTable',
    'packages/core/src/formats/docx/styles.ts#effectiveTableStyle',
  ],
  law: {
    statement:
      'Table width (dxa/pct), alignment (jc over tblJc), indent, column widths (tblGrid or first single-span tcW), per-cell widths, padding (default < style < tblCellMar < tcMar), vertical alignment, row heights, and gridBefore/gridAfter spacers follow the OOXML property rules.',
    authority: 'ECMA-376 §17.4.64 (tblW), §17.4.28 (jc), §17.4.51 (tblInd), §17.4.81 (tcW), §17.4.84 (vAlign), §17.4.80 (trHeight), §17.4.15 (gridBefore)',
    limits: 'dxa and pct widths only; unsupported width types must be ignored rather than guessed.',
  },
  histories,
  model: modelTable,
  driver: drive,
  check(_plan, observations: ReadonlyArray<Observation>, expected: TableView): Verdict {
    const t = byCheckpoint(observations).get('table');
    if (typeof t === 'string') return differs('table', 'parseTable must not throw', t, 'a parsed table') ?? pass;
    const strip = (v: TableView): unknown => ({
      columnWidthsPt: v.columnWidthsPt,
      widthPt: v.widthPt,
      widthPct: v.widthPct,
      alignment: v.alignment,
      indentPt: v.indentPt,
      rowHeights: v.rowHeights,
      cells: v.rows.map((r) => r.map((c) => ({ spacer: c.spacer, colSpan: c.colSpan, padding: c.padding, widthPt: c.widthPt, vAlign: c.vAlign, body: c.body }))),
    });
    return differs('table', 'table/row/cell layout properties', strip(t as TableView), strip(expected)) ?? pass;
  },
});
