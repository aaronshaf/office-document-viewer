import type { BlockNode, BorderEdge, BoxBorders, BoxSpacingPt, InlineNode, RunRevision, TableBlock, TableCell, TableRow } from '../../ir/types.js';
import { type XmlElement } from '../../xml/parser.js';
import { NS } from '../../xml/namespaces.js';
import { parseIntAttr, parseToggleAttr, twipsToPt } from '../ooxml/units.js';
import { wAttr, wChild, wChildren, wVal } from '../ooxml/wml.js';
import type { DocxContext } from './context.js';
import { pickAlternateContent } from './run.js';
import {
  effectiveStyleParaProps,
  effectiveStyleRunProps,
  effectiveTableStyle,
  mergeParaProps,
  mergeRunProps,
  parseBandSize,
  parseCellMargins,
  parseShadingFill,
  parseTableBidiVisual,
  parseTableLayout,
  parseTableBorders,
  type ConditionalFormat,
  type TableBorders,
  type TableLayer,
} from './styles.js';
import { sanitizeCssColor } from '../../security/sanitize.js';

export type CellBlockParser = (tc: XmlElement, ctx: DocxContext) => BlockNode[];

interface RowBuilder {
  isHeader: boolean;
  cantSplit: boolean;
  heightPt?: number;
  heightRule?: NonNullable<TableRow['heightRule']>;
  revision?: RunRevision;
  cells: CellBuilder[];
}

type MutableCell = { -readonly [K in keyof TableCell]: TableCell[K] };

interface CellBuilder {
  cell: MutableCell;
  rowIdx: number;
  gridStart: number;
  tcBorders: TableBorders | undefined;
  cond: ConditionalFormat | undefined;
  /** Empty placeholder for `w:gridBefore` / `w:gridAfter`; carries no borders or fill. */
  spacer?: boolean;
}

const DEFAULT_CELL_PADDING: BoxSpacingPt = { top: 0, right: 5.4, bottom: 0, left: 5.4 };

interface TableLook {
  firstRow: boolean;
  lastRow: boolean;
  firstColumn: boolean;
  lastColumn: boolean;
  noHBand: boolean;
  noVBand: boolean;
}

function parseLook(tblPr: XmlElement | undefined): TableLook {
  const look = wChild(tblPr, 'tblLook');
  const defaults: TableLook = { firstRow: true, lastRow: false, firstColumn: true, lastColumn: false, noHBand: false, noVBand: true };
  if (look === undefined) return defaults;
  const flag = (name: string): boolean | undefined => {
    const v = wAttr(look, name);
    if (v === undefined) return undefined;
    return v === '1' || v === 'true' || v === 'on';
  };
  const hex = wAttr(look, 'val');
  const mask = hex !== undefined ? Number.parseInt(hex, 16) : undefined;
  const bit = (b: number, fallback: boolean): boolean => (mask !== undefined && Number.isFinite(mask) ? (mask & b) !== 0 : fallback);
  return {
    firstRow: flag('firstRow') ?? bit(0x0020, defaults.firstRow),
    lastRow: flag('lastRow') ?? bit(0x0040, defaults.lastRow),
    firstColumn: flag('firstColumn') ?? bit(0x0080, defaults.firstColumn),
    lastColumn: flag('lastColumn') ?? bit(0x0100, defaults.lastColumn),
    noHBand: flag('noHBand') ?? bit(0x0200, defaults.noHBand),
    noVBand: flag('noVBand') ?? bit(0x0400, defaults.noVBand),
  };
}

/** ECMA-376 §17.4.8 `w:cnfStyle/@w:val`: 12 chars, one per conditional-format flag (in this order). */
const CNF_KEYS = [
  'firstRow',
  'lastRow',
  'firstCol',
  'lastCol',
  'band1Vert',
  'band2Vert',
  'band1Horz',
  'band2Horz',
  'nwCell', // firstRowFirstColumn
  'neCell', // firstRowLastColumn
  'swCell', // lastRowFirstColumn
  'seCell', // lastRowLastColumn
] as const;

/** Application order of conditional formats (later wins). */
const COND_ORDER: readonly string[] = [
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
];

const ROW_CNF_KEYS: ReadonlySet<string> = new Set(['firstRow', 'lastRow', 'band1Horz', 'band2Horz']);

/**
 * Parses a `w:cnfStyle` element into the set of conditional-format keys it flags.
 * Accepts the 12-char bit string in `w:val` and/or the individual boolean attributes.
 * Returns `undefined` when absent or when no flag is set (an all-zero mask carries no information).
 */
export function parseCnfStyle(el: XmlElement | undefined): Set<string> | undefined {
  if (el === undefined) return undefined;
  const keys = new Set<string>();
  const val = wAttr(el, 'val');
  if (val !== undefined && /^[01]{12}$/.test(val)) {
    CNF_KEYS.forEach((k, i) => {
      if (val[i] === '1') keys.add(k);
    });
  }
  const flag = (attr: string, key: string): void => {
    const v = wAttr(el, attr);
    if (v === '1' || v === 'true' || v === 'on') keys.add(key);
  };
  flag('firstRow', 'firstRow');
  flag('lastRow', 'lastRow');
  flag('firstColumn', 'firstCol');
  flag('lastColumn', 'lastCol');
  flag('oddVBand', 'band1Vert');
  flag('evenVBand', 'band2Vert');
  flag('oddHBand', 'band1Horz');
  flag('evenHBand', 'band2Horz');
  flag('firstRowFirstColumn', 'nwCell');
  flag('firstRowLastColumn', 'neCell');
  flag('lastRowFirstColumn', 'swCell');
  flag('lastRowLastColumn', 'seCell');
  return keys.size > 0 ? keys : undefined;
}

function parseTblWidth(tblW: XmlElement | undefined): { widthPt?: number; widthPct?: number } {
  if (tblW === undefined) return {};
  const type = wAttr(tblW, 'type');
  const raw = wAttr(tblW, 'w');
  if (type === 'pct') {
    if (raw === undefined) return {};
    const n = raw.endsWith('%') ? Number.parseFloat(raw) : Number.parseFloat(raw) / 50;
    if (!Number.isFinite(n) || n <= 0) return {};
    return { widthPct: Math.min(100, Math.max(0, n)) };
  }
  const w = widthOf(tblW);
  return w !== undefined ? { widthPt: w } : {};
}

function parseTblAlignment(tblPr: XmlElement | undefined): TableBlock['alignment'] {
  switch (wVal(wChild(tblPr, 'jc')) ?? wVal(wChild(tblPr, 'tblJc'))) {
    case 'left':
    case 'start':
      return 'left';
    case 'center':
      return 'center';
    case 'right':
    case 'end':
      return 'right';
    default:
      return undefined;
  }
}

function parseTblIndent(tblPr: XmlElement | undefined): number | undefined {
  const ind = wChild(tblPr, 'tblInd');
  if (ind === undefined) return undefined;
  const type = wAttr(ind, 'type');
  if (type !== undefined && type !== 'dxa') return undefined;
  const w = parseIntAttr(ind, 'w');
  return w !== undefined && w !== 0 ? twipsToPt(w) : undefined;
}

/**
 * `ST_Border` `nil` / `none` is kept as an explicit `style: 'none'` edge: it wins the precedence merge, so the
 * inherited table/style edge does not bleed through, and consumers draw nothing for it (§17.18.10).
 */
function toBorderEdge(edge: BorderEdge | undefined): BorderEdge | undefined {
  return edge;
}

function widthOf(tcW: XmlElement | undefined): number | undefined {
  if (tcW === undefined) return undefined;
  const type = wAttr(tcW, 'type');
  if (type === 'nil') return undefined;
  if (type !== undefined && type !== 'dxa') return undefined;
  const w = parseIntAttr(tcW, 'w');
  return w !== undefined && w > 0 ? twipsToPt(w) : undefined;
}

const TABLE_WRAPPERS: ReadonlySet<string> = new Set(['ins', 'moveTo', 'customXml', 'smartTag']);

/**
 * Collects `w:tr` rows (of a `w:tbl`) or `w:tc` cells (of a `w:tr`) named `localName`, unwrapping
 * `w:sdt/w:sdtContent`, tracked insertions/moves, `w:customXml`, `w:smartTag` and `mc:AlternateContent`.
 */
export function collectTableChildren(parent: XmlElement, localName: 'tr' | 'tc'): XmlElement[] {
  const out: XmlElement[] = [];
  const visit = (container: XmlElement): void => {
    for (const child of container.children) {
      if (child.type !== 'element') continue;
      if (child.ns === NS.mc && child.localName === 'AlternateContent') {
        const branch = pickAlternateContent(child);
        if (branch) visit(branch);
        continue;
      }
      if (child.ns !== NS.w) continue;
      if (child.localName === localName) out.push(child);
      else if (child.localName === 'sdt') {
        const content = wChild(child, 'sdtContent');
        if (content) visit(content);
      } else if (TABLE_WRAPPERS.has(child.localName)) visit(child);
    }
  };
  visit(parent);
  return out;
}

/** `w:trPr/w:ins` / `w:trPr/w:del` (§17.13.5.17 / §17.13.5.14): a tracked row insertion or deletion (deletion wins when both are present). */
function parseRowRevision(trPr: XmlElement | undefined): RunRevision | undefined {
  const del = wChild(trPr, 'del');
  const el = del ?? wChild(trPr, 'ins');
  if (el === undefined) return undefined;
  const author = nonEmpty(wAttr(el, 'author'));
  const date = nonEmpty(wAttr(el, 'date'));
  return { kind: del !== undefined ? 'del' : 'ins', ...(author !== undefined ? { author } : {}), ...(date !== undefined ? { date } : {}) };
}

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v.trim() === '' ? undefined : v;
}

function isNonEmptyInline(node: InlineNode): boolean {
  switch (node.kind) {
    case 'text':
      return node.text.trim().length > 0;
    case 'hyperlink':
      return node.children.some(isNonEmptyInline);
    case 'ruby':
      return node.base.some(isNonEmptyInline) || node.annotation.trim().length > 0;
    case 'field':
      return node.fallbackText.trim().length > 0 || node.fieldType !== 'unknown';
    case 'image':
    case 'math':
    case 'chart':
    case 'footnoteRef':
      return true;
    case 'break':
    case 'tab':
    case 'bookmark':
      return false;
  }
}

function isNonEmptyBlock(block: BlockNode): boolean {
  if (block.kind === 'table') return true;
  if (block.kind === 'paragraph') return block.children.some(isNonEmptyInline);
  return false;
}

/** `w:tblCellSpacing` in pt (dxa only, > 0). */
function parseCellSpacing(tblPr: XmlElement | undefined): number | undefined {
  const el = wChild(tblPr, 'tblCellSpacing');
  if (el === undefined) return undefined;
  const type = wAttr(el, 'type');
  if (type !== undefined && type !== 'dxa') return undefined;
  const w = parseIntAttr(el, 'w');
  return w !== undefined && w > 0 ? twipsToPt(w) : undefined;
}

/**
 * Parses `w:tbl`. `vMerge` chains are collapsed into exact `rowSpan`s and continuation cells are omitted;
 * `gridSpan` becomes `colSpan`. Nested tables are parsed through `parseCellBlocks`.
 */
export function parseTable(el: XmlElement, ctx: DocxContext, parseCellBlocks: CellBlockParser): TableBlock {
  const sheet = ctx.styles;
  const tblPr = wChild(el, 'tblPr');
  const styleId = wVal(wChild(tblPr, 'tblStyle')) ?? sheet.defaultTableStyleId;
  const tstyle = effectiveTableStyle(sheet, styleId);
  const look = parseLook(tblPr);
  // §17.4.59 / §17.4.60: direct `w:tblPr` band sizes override the table style's; both default to 1.
  const rowBandSize = parseBandSize(tblPr, 'tblStyleRowBandSize') ?? tstyle.rowBandSize ?? 1;
  const colBandSize = parseBandSize(tblPr, 'tblStyleColBandSize') ?? tstyle.colBandSize ?? 1;

  const directBorders = parseTableBorders(wChild(tblPr, 'tblBorders'), ctx.theme);
  const styleBorders: TableBorders = tstyle.borders ?? {};
  const tableBorders: TableBorders = { ...styleBorders, ...(directBorders ?? {}) };
  const tableMargins: Partial<BoxSpacingPt> = { ...(tstyle.cellMarginPt ?? {}), ...(parseCellMargins(wChild(tblPr, 'tblCellMar')) ?? {}) };
  const tableFill = parseShadingFill(wChild(tblPr, 'shd'), ctx.theme) ?? tstyle.backgroundColor;
  const tblW = parseTblWidth(wChild(tblPr, 'tblW'));
  const tblAlign = parseTblAlignment(tblPr);
  const tblIndent = parseTblIndent(tblPr);
  const cellSpacing = parseCellSpacing(tblPr);
  const layout = parseTableLayout(tblPr) ?? tstyle.layout;
  const bidiVisual = parseTableBidiVisual(tblPr) ?? tstyle.bidiVisual ?? false;
  const caption = nonEmpty(wAttr(wChild(tblPr, 'tblCaption'), 'val'));
  const description = nonEmpty(wAttr(wChild(tblPr, 'tblDescription'), 'val'));

  const wholeTable: TableLayer = {
    pPr: effectiveStyleParaProps(sheet, styleId),
    rPr: effectiveStyleRunProps(sheet, styleId),
  };

  const gridWidths: number[] = [];
  for (const gc of wChildren(wChild(el, 'tblGrid'), 'gridCol')) {
    const w = parseIntAttr(gc, 'w');
    gridWidths.push(w !== undefined ? twipsToPt(w) : 0);
  }

  const trs = collectTableChildren(el, 'tr');
  const rowBuilders: Array<{ row: RowBuilder }> = [];
  const openMerges = new Map<number, CellBuilder>();
  let maxCols = gridWidths.length;
  const previousTable = ctx.table;
  // ECMA-376 §17.4.50: w:tblHeader only applies to a contiguous set of rows starting at the first row of the table.
  let inHeaderPrefix = true;

  trs.forEach((tr, rowIdx) => {
    const trPr = wChild(tr, 'trPr');
    const rowCnf = parseCnfStyle(wChild(trPr, 'cnfStyle'));
    const heightEl = wChild(trPr, 'trHeight');
    const heightTw = parseIntAttr(heightEl, 'val');
    const hasTblHeader = parseToggleAttr(wChild(trPr, 'tblHeader')) === 'on';
    if (!hasTblHeader) inHeaderPrefix = false;
    const row: RowBuilder = {
      isHeader: inHeaderPrefix && hasTblHeader,
      cantSplit: parseToggleAttr(wChild(trPr, 'cantSplit')) === 'on',
      cells: [],
    };
    if (heightTw !== undefined && heightTw > 0) row.heightPt = twipsToPt(heightTw);
    const hRule = wAttr(heightEl, 'hRule');
    if (hRule === 'exact' || hRule === 'atLeast' || hRule === 'auto') row.heightRule = hRule;
    const revision = parseRowRevision(trPr);
    if (revision !== undefined) row.revision = revision;
    rowBuilders.push({ row });

    const gridBefore = Math.max(0, parseIntAttr(wChild(trPr, 'gridBefore'), 'val') ?? 0);
    const gridAfter = Math.max(0, parseIntAttr(wChild(trPr, 'gridAfter'), 'val') ?? 0);
    let col = gridBefore;
    const touched = new Set<number>();
    const spacerCell = (start: number, span: number): CellBuilder => ({
      cell: { colSpan: span, rowSpan: 1, blocks: [] },
      rowIdx,
      gridStart: start,
      tcBorders: undefined,
      cond: undefined,
      spacer: true,
    });
    if (gridBefore > 0) row.cells.push(spacerCell(0, gridBefore));

    for (const tc of collectTableChildren(tr, 'tc')) {
      const tcPr = wChild(tc, 'tcPr');
      const span = Math.max(1, parseIntAttr(wChild(tcPr, 'gridSpan'), 'val') ?? 1);
      const vMergeEl = wChild(tcPr, 'vMerge');
      const vMerge = vMergeEl === undefined ? undefined : wVal(vMergeEl) === 'restart' ? 'restart' : 'continue';
      const hMerge = wChild(tcPr, 'hMerge');

      // Legacy horizontal merge: fold into the previous cell.
      if (hMerge !== undefined && wVal(hMerge) !== 'restart') {
        const prev = row.cells[row.cells.length - 1];
        if (prev && prev.spacer !== true) {
          prev.cell.colSpan += span;
          col += span;
          continue;
        }
      }

      if (vMerge === 'continue') {
        const owner = openMerges.get(col);
        if (owner !== undefined) {
          owner.cell.rowSpan += 1;
          touched.add(col);
          col += span;
          ctx.table = wholeTable;
          let extraBlocks: BlockNode[];
          try {
            extraBlocks = parseCellBlocks(tc, ctx).filter(isNonEmptyBlock);
          } finally {
            ctx.table = previousTable;
          }
          if (extraBlocks.length > 0) {
            if (owner.cell.blocks.every((b) => !isNonEmptyBlock(b))) {
              owner.cell.blocks = extraBlocks;
            } else {
              owner.cell.blocks = [...owner.cell.blocks, ...extraBlocks];
            }
          }
          continue;
        }
        ctx.diagnostics.warn('ORPHAN_VMERGE', ctx.partPath, 'vMerge continuation without a restart cell; treated as a normal cell');
      }

      // Conditional formatting selection (cell/row `cnfStyle` masks override the computed selection).
      const keys = new Set<string>();
      const dataRow = look.firstRow ? rowIdx - 1 : rowIdx;
      const isFirstRow = look.firstRow && rowIdx === 0;
      const isLastRow = look.lastRow && rowIdx === trs.length - 1;
      const isFirstCol = look.firstColumn && col === 0;
      const isLastCol = look.lastColumn && gridWidths.length > 0 && col + span >= gridWidths.length;
      if (!look.noHBand && dataRow >= 0 && !isLastRow) keys.add(Math.floor(dataRow / rowBandSize) % 2 === 0 ? 'band1Horz' : 'band2Horz');
      // Banded columns, like banded rows, skip the first/last column when those special formats are on.
      const bandCol = look.firstColumn ? col - 1 : col;
      if (!look.noVBand && bandCol >= 0 && !isLastCol) keys.add(Math.floor(bandCol / colBandSize) % 2 === 0 ? 'band1Vert' : 'band2Vert');
      if (isFirstCol) keys.add('firstCol');
      if (isLastCol) keys.add('lastCol');
      if (isFirstRow) keys.add('firstRow');
      if (isLastRow) keys.add('lastRow');
      if (isFirstRow && isFirstCol) keys.add('nwCell');
      if (isFirstRow && isLastCol) keys.add('neCell');
      if (isLastRow && isFirstCol) keys.add('swCell');
      if (isLastRow && isLastCol) keys.add('seCell');

      const cellCnf = parseCnfStyle(wChild(tcPr, 'cnfStyle'));
      let selected = keys;
      if (cellCnf !== undefined) {
        selected = new Set(cellCnf);
        // Word emits row-level cnfStyle flags on w:trPr and column-level flags on w:tcPr without repeating row bits.
        if (rowCnf !== undefined && ![...cellCnf].some((k) => ROW_CNF_KEYS.has(k))) {
          for (const k of rowCnf) if (ROW_CNF_KEYS.has(k)) selected.add(k);
        }
      } else if (rowCnf !== undefined) {
        selected = new Set([...keys].filter((k) => !ROW_CNF_KEYS.has(k)));
        for (const k of rowCnf) if (ROW_CNF_KEYS.has(k)) selected.add(k);
      }
      const conds: ConditionalFormat[] = [];
      for (const type of COND_ORDER) {
        if (!selected.has(type)) continue;
        const c = tstyle.conditional.get(type);
        if (c) conds.push(c);
      }

      let cond: ConditionalFormat | undefined;
      for (const c of conds) {
        const merged: ConditionalFormat = {
          rPr: mergeRunProps(cond?.rPr ?? {}, c.rPr),
          pPr: mergeParaProps(cond?.pPr ?? {}, c.pPr),
        };
        const bg = c.backgroundColor ?? cond?.backgroundColor;
        if (bg !== undefined) merged.backgroundColor = bg;
        const bd = { ...(cond?.borders ?? {}), ...(c.borders ?? {}) };
        if (Object.keys(bd).length > 0) merged.borders = bd;
        cond = merged;
      }

      const layer: TableLayer = {
        pPr: mergeParaProps(wholeTable.pPr, cond?.pPr),
        rPr: mergeRunProps(wholeTable.rPr, cond?.rPr),
      };

      const tcBorders = parseTableBorders(wChild(tcPr, 'tcBorders'), ctx.theme);
      const fill = parseShadingFill(wChild(tcPr, 'shd'), ctx.theme) ?? cond?.backgroundColor ?? tableFill;
      const cssFill = fill === undefined ? undefined : sanitizeCssColor(fill);
      const margins = parseCellMargins(wChild(tcPr, 'tcMar'));
      const vAlignRaw = wVal(wChild(tcPr, 'vAlign'));
      const verticalAlign = vAlignRaw === 'center' ? 'middle' : vAlignRaw === 'bottom' ? 'bottom' : vAlignRaw === 'top' ? 'top' : undefined;
      const dirRaw = wVal(wChild(tcPr, 'textDirection'));
      const textDirection = dirRaw === 'tbRl' || dirRaw === 'tbRlV' ? 'tbRl' : dirRaw === 'btLr' ? 'btLr' : undefined;
      const width = widthOf(wChild(tcPr, 'tcW'));
      const noWrap = parseToggleAttr(wChild(tcPr, 'noWrap')) === 'on';
      const hideMark = parseToggleAttr(wChild(tcPr, 'hideMark')) === 'on';

      ctx.table = layer;
      let blocks: BlockNode[];
      try {
        blocks = parseCellBlocks(tc, ctx);
      } finally {
        ctx.table = previousTable;
      }
      if (blocks.length === 0) {
        blocks = [{ kind: 'paragraph', style: { spaceBeforePt: 0, spaceAfterPt: 0 }, pagination: { widowControl: true }, children: [] }];
      }

      const cell: MutableCell = {
        colSpan: span,
        rowSpan: 1,
        blocks,
        paddingPt: { ...DEFAULT_CELL_PADDING, ...tableMargins, ...(margins ?? {}) },
        ...(width !== undefined ? { widthPt: width } : {}),
        ...(cssFill !== undefined ? { backgroundColor: cssFill } : {}),
        ...(verticalAlign !== undefined ? { verticalAlign } : {}),
        ...(textDirection !== undefined ? { textDirection } : {}),
        ...(noWrap ? { noWrap: true } : {}),
        ...(hideMark ? { hideMark: true } : {}),
      };
      const builder: CellBuilder = { cell, rowIdx, gridStart: col, tcBorders, cond };
      row.cells.push(builder);

      if (vMerge === 'restart') openMerges.set(col, builder);
      else openMerges.delete(col);
      touched.add(col);
      col += span;
    }

    if (gridAfter > 0) {
      row.cells.push(spacerCell(col, gridAfter));
      col += gridAfter;
    }

    // Close merges not continued in this row.
    for (const key of [...openMerges.keys()]) {
      if (!touched.has(key)) openMerges.delete(key);
    }
    maxCols = Math.max(maxCols, col);
  });

  const columnWidthsPt: number[] = gridWidths.length > 0 ? gridWidths : new Array<number>(maxCols).fill(0);
  if (gridWidths.length === 0) {
    for (const { row } of rowBuilders) {
      for (const b of row.cells) {
        if (b.cell.colSpan === 1 && b.cell.widthPt !== undefined && columnWidthsPt[b.gridStart] === 0) {
          columnWidthsPt[b.gridStart] = b.cell.widthPt;
        }
      }
    }
  }

  const lastRowIdx = rowBuilders.length - 1;
  const gridCols = Math.max(maxCols, 1);
  const rows: TableRow[] = rowBuilders.map(({ row }) => {
    const cells: TableCell[] = row.cells.map((b) => {
      const c = b.cell;
      const endRow = b.rowIdx + c.rowSpan - 1;
      const endCol = b.gridStart + c.colSpan;
      if (b.spacer === true) {
        let sum = 0;
        for (let i = b.gridStart; i < endCol; i++) sum += columnWidthsPt[i] ?? 0;
        if (sum > 0) c.widthPt = sum;
        return c;
      }
      // Precedence: tcPr/tcBorders > tblPr/tblBorders (direct) > tblStylePr conditional > table style borders.
      const pick = (
        direct: BorderEdge | undefined,
        cond: BorderEdge | undefined,
        tblDirect: BorderEdge | undefined,
        tblStyle: BorderEdge | undefined,
      ): BorderEdge | undefined => toBorderEdge(direct ?? tblDirect ?? cond ?? tblStyle);
      const edgeRef = (isOuter: boolean, outer: keyof TableBorders, inner: 'insideH' | 'insideV'): [BorderEdge | undefined, BorderEdge | undefined] => {
        const key = isOuter ? outer : inner;
        return [directBorders?.[key], styleBorders[key]];
      };
      const borders: { -readonly [K in keyof BoxBorders]: BoxBorders[K] } = {};
      const top = pick(b.tcBorders?.top, b.cond?.borders?.top, ...edgeRef(b.rowIdx === 0, 'top', 'insideH'));
      const bottom = pick(b.tcBorders?.bottom, b.cond?.borders?.bottom, ...edgeRef(endRow >= lastRowIdx, 'bottom', 'insideH'));
      const left = pick(b.tcBorders?.left, b.cond?.borders?.left, ...edgeRef(b.gridStart === 0, 'left', 'insideV'));
      const right = pick(b.tcBorders?.right, b.cond?.borders?.right, ...edgeRef(endCol >= gridCols, 'right', 'insideV'));
      if (top) borders.top = top;
      if (right) borders.right = right;
      if (bottom) borders.bottom = bottom;
      if (left) borders.left = left;
      if (Object.keys(borders).length > 0) c.borders = borders;
      if (b.tcBorders?.diagonalDown && b.tcBorders.diagonalDown.style !== 'none') c.diagonalDown = b.tcBorders.diagonalDown;
      if (b.tcBorders?.diagonalUp && b.tcBorders.diagonalUp.style !== 'none') c.diagonalUp = b.tcBorders.diagonalUp;
      if (c.widthPt === undefined) {
        let sum = 0;
        for (let i = b.gridStart; i < endCol; i++) sum += columnWidthsPt[i] ?? 0;
        if (sum > 0) c.widthPt = sum;
      }
      return c;
    });
    return {
      isHeader: row.isHeader,
      cantSplit: row.cantSplit,
      cells,
      ...(row.heightPt !== undefined ? { heightPt: row.heightPt } : {}),
      ...(row.heightRule !== undefined ? { heightRule: row.heightRule } : {}),
      ...(row.revision !== undefined ? { revision: row.revision } : {}),
    };
  });

  const outer: { -readonly [K in keyof BoxBorders]: BoxBorders[K] } = {};
  if (tableBorders.top) outer.top = tableBorders.top;
  if (tableBorders.right) outer.right = tableBorders.right;
  if (tableBorders.bottom) outer.bottom = tableBorders.bottom;
  if (tableBorders.left) outer.left = tableBorders.left;

  return {
    kind: 'table',
    columnWidthsPt,
    rows,
    ...(tblW.widthPt !== undefined ? { widthPt: tblW.widthPt } : {}),
    ...(tblW.widthPct !== undefined ? { widthPct: tblW.widthPct } : {}),
    ...(tblAlign !== undefined ? { alignment: tblAlign } : {}),
    ...(tblIndent !== undefined ? { indentPt: tblIndent } : {}),
    ...(cellSpacing !== undefined ? { cellSpacingPt: cellSpacing } : {}),
    ...(layout !== undefined ? { layout } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(bidiVisual ? { bidiVisual: true } : {}),
    ...(Object.keys(outer).length > 0 ? { borders: outer } : {}),
  };
}
