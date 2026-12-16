import type { BlockNode, BoxBorders, ParagraphBlock, TableBlock, TableCell, TableRow } from '../../ir/types.js';
import { childElements, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';
import {
  MAX_REPEAT,
  intAttr,
  repeatCount,
  tb,
  type OdtCtx,
  type ParseBlocksFn,
} from './odtTypes.js';

function emptyParagraph(): ParagraphBlock {
  return { kind: 'paragraph', style: {}, pagination: {}, children: [] };
}

interface TableState {
  readonly columns: Array<number | undefined>;
  readonly rows: TableRow[];
}

function collectColumns(el: XmlElement, ctx: OdtCtx, state: TableState): void {
  for (const c of childElements(el, ODF_NS.table)) {
    if (c.localName === 'table-column') {
      const width = ctx.styles.resolve('table-column', tb(c, 'style-name'), ctx.scope).columnWidthPt;
      const n = Math.min(repeatCount(tb(c, 'number-columns-repeated')), Math.max(0, MAX_REPEAT - state.columns.length));
      for (let i = 0; i < n; i++) state.columns.push(width);
    } else if (c.localName === 'table-columns' || c.localName === 'table-header-columns' || c.localName === 'table-column-group') {
      collectColumns(c, ctx, state);
    }
  }
}

function collectRows(el: XmlElement, ctx: OdtCtx, state: TableState, header: boolean, parseBlocks: ParseBlocksFn): void {
  for (const c of childElements(el, ODF_NS.table)) {
    if (c.localName === 'table-row') {
      const rowStyle = ctx.styles.resolve('table-row', tb(c, 'style-name'), ctx.scope);
      const cells = parseRowCells(c, ctx, state, parseBlocks);
      const heightPt = rowStyle.rowHeightPt ?? rowStyle.minRowHeightPt;
      const heightRule = heightPt !== undefined ? (rowStyle.rowHeightPt !== undefined ? 'exact' : 'atLeast') : undefined;
      const row: TableRow = {
        isHeader: header,
        cantSplit: rowStyle.rowKeepTogether === true,
        ...(heightPt !== undefined ? { heightPt } : {}),
        ...(heightRule !== undefined ? { heightRule } : {}),
        cells,
      };
      const n = repeatCount(tb(c, 'number-rows-repeated'));
      for (let i = 0; i < n; i++) {
        if (i > 0) {
          ctx.tableCellBudget -= cells.length;
          if (ctx.tableCellBudget < 0) {
            ctx.diag.warn('TABLE_LIMIT', ctx.part, 'Table exceeds the supported size; remaining rows skipped', 'table:table-row');
            return;
          }
        }
        state.rows.push(row);
      }
    } else if (c.localName === 'table-header-rows') {
      collectRows(c, ctx, state, true, parseBlocks);
    } else if (c.localName === 'table-rows' || c.localName === 'table-row-group') {
      collectRows(c, ctx, state, header, parseBlocks);
    }
  }
}

function parseRowCells(row: XmlElement, ctx: OdtCtx, state: TableState, parseBlocks: ParseBlocksFn): TableCell[] {
  const cells: TableCell[] = [];
  let col = 0;
  for (const c of childElements(row, ODF_NS.table)) {
    if (c.localName === 'covered-table-cell') {
      col += repeatCount(tb(c, 'number-columns-repeated'));
      continue;
    }
    if (c.localName !== 'table-cell') continue;
    const colSpan = intAttr(tb(c, 'number-columns-spanned'));
    const rowSpan = intAttr(tb(c, 'number-rows-spanned'));
    const repeat = repeatCount(tb(c, 'number-columns-repeated'));
    ctx.tableCellBudget -= 1;
    if (ctx.tableCellBudget < 0) {
      ctx.diag.warn('TABLE_LIMIT', ctx.part, 'Table exceeds the supported size; remaining cells skipped', 'table:table-cell');
      return cells;
    }

    const style = ctx.styles.resolve('table-cell', tb(c, 'style-name'), ctx.scope).cell;
    const blocks: BlockNode[] = [];
    const savedHoist = ctx.hoist;
    ctx.hoist = undefined;
    parseBlocks(c, ctx, blocks, undefined);
    ctx.hoist = savedHoist;
    if (blocks.length === 0) blocks.push(emptyParagraph());

    let widthPt: number | undefined = 0;
    for (let i = col; i < col + colSpan; i++) {
      const w = state.columns[i];
      if (w === undefined) {
        widthPt = undefined;
        break;
      }
      widthPt += w;
    }

    const borders: BoxBorders = style.borders;
    const pad = style.padding;
    const hasPad = pad.top !== undefined || pad.right !== undefined || pad.bottom !== undefined || pad.left !== undefined;
    const cell: TableCell = {
      colSpan,
      rowSpan,
      ...(widthPt !== undefined ? { widthPt } : {}),
      ...(style.backgroundColor !== undefined ? { backgroundColor: style.backgroundColor } : {}),
      ...(Object.keys(borders).length > 0 ? { borders } : {}),
      ...(hasPad ? { paddingPt: { top: pad.top ?? 0, right: pad.right ?? 0, bottom: pad.bottom ?? 0, left: pad.left ?? 0 } } : {}),
      ...(style.verticalAlign !== undefined ? { verticalAlign: style.verticalAlign } : {}),
      blocks,
    };
    for (let i = 0; i < repeat; i++) {
      cells.push(cell);
      if (i > 0) ctx.tableCellBudget -= 1;
    }
    col += colSpan * repeat;
  }
  return cells;
}

export function parseOdfTable(el: XmlElement, ctx: OdtCtx, out: BlockNode[], parseBlocks: ParseBlocksFn): void {
  const tableStyle = ctx.styles.resolve('table', tb(el, 'style-name'), ctx.scope);
  const state: TableState = { columns: [], rows: [] };
  collectColumns(el, ctx, state);
  collectRows(el, ctx, state, false, parseBlocks);

  const known = state.columns.filter((w): w is number => w !== undefined);
  const knownSum = known.reduce((a, b) => a + b, 0);
  const unknown = state.columns.length - known.length;
  let columnWidthsPt = state.columns.map((w) => w ?? 0);
  if (unknown > 0 && tableStyle.tableWidthPt !== undefined && tableStyle.tableWidthPt > knownSum) {
    const share = (tableStyle.tableWidthPt - knownSum) / unknown;
    columnWidthsPt = state.columns.map((w) => w ?? share);
  }
  const widthPt = tableStyle.tableWidthPt ?? (unknown === 0 && known.length > 0 ? knownSum : undefined);

  const table: TableBlock = {
    kind: 'table',
    columnWidthsPt,
    ...(widthPt !== undefined ? { widthPt } : {}),
    rows: state.rows,
  };
  out.push(table);
}

// ---------------------------------------------------------------------------
// Metadata / scripts
// ---------------------------------------------------------------------------
