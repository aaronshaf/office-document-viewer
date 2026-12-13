import type { BlockNode, BorderEdge, BoxBorders, BoxSpacingPt, TableBlock, TableCell, TableRow } from '../../ir/types.js';
import { childElements, type XmlElement } from '../../xml/parser.js';
import { NS } from '../../xml/namespaces.js';
import { parseIntAttr, parseToggleAttr, twipsToPt } from '../ooxml/units.js';
import { wAttr, wChild, wChildren, wVal } from '../ooxml/wml.js';
import type { DocxContext } from './context.js';
import {
  effectiveStyleParaProps,
  effectiveStyleRunProps,
  effectiveTableStyle,
  mergeParaProps,
  mergeRunProps,
  parseCellMargins,
  parseShadingFill,
  parseTableBorders,
  type ConditionalFormat,
  type TableBorders,
  type TableLayer,
} from './styles.js';
import { sanitizeCssColor } from '../../security/sanitize.js';

export type CellBlockParser = (tc: XmlElement, ctx: DocxContext) => BlockNode[];

type MutableCell = { -readonly [K in keyof TableCell]: TableCell[K] };

interface CellBuilder {
  cell: MutableCell;
  rowIdx: number;
  gridStart: number;
  tcBorders: TableBorders | undefined;
  cond: ConditionalFormat | undefined;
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

function toBorderEdge(edge: BorderEdge | undefined): BorderEdge | undefined {
  return edge;
}

function widthOf(tcW: XmlElement | undefined): number | undefined {
  if (tcW === undefined) return undefined;
  const type = wAttr(tcW, 'type');
  if (type !== undefined && type !== 'dxa') return undefined;
  const w = parseIntAttr(tcW, 'w');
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

  const directBorders = parseTableBorders(wChild(tblPr, 'tblBorders'), ctx.theme);
  const tableBorders: TableBorders = { ...(tstyle.borders ?? {}), ...(directBorders ?? {}) };
  const tableMargins: Partial<BoxSpacingPt> = { ...(tstyle.cellMarginPt ?? {}), ...(parseCellMargins(wChild(tblPr, 'tblCellMar')) ?? {}) };
  const tableFill = parseShadingFill(wChild(tblPr, 'shd'), ctx.theme) ?? tstyle.backgroundColor;
  const tblW = widthOf(wChild(tblPr, 'tblW'));

  const wholeTable: TableLayer = {
    pPr: effectiveStyleParaProps(sheet, styleId),
    rPr: effectiveStyleRunProps(sheet, styleId),
  };

  const gridWidths: number[] = [];
  for (const gc of wChildren(wChild(el, 'tblGrid'), 'gridCol')) {
    const w = parseIntAttr(gc, 'w');
    gridWidths.push(w !== undefined ? twipsToPt(w) : 0);
  }

  const trs = childElements(el, NS.w, 'tr');
  const rowBuilders: Array<{ row: { isHeader: boolean; cantSplit: boolean; heightPt?: number; cells: CellBuilder[] } }> = [];
  const openMerges = new Map<number, CellBuilder>();
  let maxCols = gridWidths.length;
  const previousTable = ctx.table;

  trs.forEach((tr, rowIdx) => {
    const trPr = wChild(tr, 'trPr');
    const heightEl = wChild(trPr, 'trHeight');
    const heightTw = parseIntAttr(heightEl, 'val');
    const row: { isHeader: boolean; cantSplit: boolean; heightPt?: number; cells: CellBuilder[] } = {
      isHeader: parseToggleAttr(wChild(trPr, 'tblHeader')) === 'on',
      cantSplit: parseToggleAttr(wChild(trPr, 'cantSplit')) === 'on',
      cells: [],
    };
    if (heightTw !== undefined && heightTw > 0) row.heightPt = twipsToPt(heightTw);
    rowBuilders.push({ row });

    let col = parseIntAttr(wChild(trPr, 'gridBefore'), 'val') ?? 0;
    const touched = new Set<number>();

    for (const tc of childElements(tr, NS.w, 'tc')) {
      const tcPr = wChild(tc, 'tcPr');
      const span = Math.max(1, parseIntAttr(wChild(tcPr, 'gridSpan'), 'val') ?? 1);
      const vMergeEl = wChild(tcPr, 'vMerge');
      const vMerge = vMergeEl === undefined ? undefined : wVal(vMergeEl) === 'restart' ? 'restart' : 'continue';
      const hMerge = wChild(tcPr, 'hMerge');

      // Legacy horizontal merge: fold into the previous cell.
      if (hMerge !== undefined && wVal(hMerge) !== 'restart') {
        const prev = row.cells[row.cells.length - 1];
        if (prev) {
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
          continue;
        }
        ctx.diagnostics.warn('ORPHAN_VMERGE', ctx.partPath, 'vMerge continuation without a restart cell; treated as a normal cell');
      }

      // Conditional formatting selection.
      const conds: ConditionalFormat[] = [];
      const addCond = (type: string): void => {
        const c = tstyle.conditional.get(type);
        if (c) conds.push(c);
      };
      const dataRow = look.firstRow ? rowIdx - 1 : rowIdx;
      if (!look.noHBand && dataRow >= 0 && !(look.lastRow && rowIdx === trs.length - 1)) {
        addCond(dataRow % 2 === 0 ? 'band1Horz' : 'band2Horz');
      }
      if (!look.noVBand) addCond((look.firstColumn ? col - 1 : col) % 2 === 0 ? 'band1Vert' : 'band2Vert');
      if (look.firstColumn && col === 0) addCond('firstCol');
      if (look.lastColumn && gridWidths.length > 0 && col + span >= gridWidths.length) addCond('lastCol');
      if (look.firstRow && rowIdx === 0) addCond('firstRow');
      if (look.lastRow && rowIdx === trs.length - 1) addCond('lastRow');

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
      const width = widthOf(wChild(tcPr, 'tcW'));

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
      };
      const builder: CellBuilder = { cell, rowIdx, gridStart: col, tcBorders, cond };
      row.cells.push(builder);

      if (vMerge === 'restart') openMerges.set(col, builder);
      else openMerges.delete(col);
      touched.add(col);
      col += span;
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
      const pick = (
        direct: BorderEdge | undefined,
        cond: BorderEdge | undefined,
        table: BorderEdge | undefined,
      ): BorderEdge | undefined => toBorderEdge(direct ?? cond ?? table);
      const borders: { -readonly [K in keyof BoxBorders]: BoxBorders[K] } = {};
      const top = pick(b.tcBorders?.top, b.cond?.borders?.top, b.rowIdx === 0 ? tableBorders.top : tableBorders.insideH);
      const bottom = pick(b.tcBorders?.bottom, b.cond?.borders?.bottom, endRow >= lastRowIdx ? tableBorders.bottom : tableBorders.insideH);
      const left = pick(b.tcBorders?.left, b.cond?.borders?.left, b.gridStart === 0 ? tableBorders.left : tableBorders.insideV);
      const right = pick(b.tcBorders?.right, b.cond?.borders?.right, endCol >= gridCols ? tableBorders.right : tableBorders.insideV);
      if (top) borders.top = top;
      if (right) borders.right = right;
      if (bottom) borders.bottom = bottom;
      if (left) borders.left = left;
      if (Object.keys(borders).length > 0) c.borders = borders;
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
    ...(tblW !== undefined ? { widthPt: tblW } : {}),
    ...(Object.keys(outer).length > 0 ? { borders: outer } : {}),
  };
}
