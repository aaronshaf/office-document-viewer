import type { BlockNode } from '@office-document-viewer/core';

import type { RenderContext } from './context.js';
import {
  bordersToCss,
  cellDiagonalBackground,
  escapeAttr,
  escapeHtml,
  isDarkTheme,
  isLightHexColor,
  pt,
  splitStylePair,
  styleAttr,
} from './escape.js';
import { renderBlocks } from './blocks.js';

function cellHideMarkEmptyContent(cell: Extract<BlockNode, { kind: 'table' }>['rows'][number]['cells'][number]): boolean {
  if (cell.hideMark !== true) {
    return false;
  }
  if (cell.blocks.length !== 1) {
    return false;
  }
  const block = cell.blocks[0];
  if (block === undefined || block.kind !== 'paragraph') {
    return false;
  }
  if (block.children.length === 0) {
    return true;
  }
  return block.children.every((child) => child.kind === 'text' && child.text.length === 0);
}

type TableRowIR = Extract<BlockNode, { kind: 'table' }>['rows'][number];

interface CellPlacement {
  readonly col: number;
  readonly span: number;
}

/** Resolves each cell's starting grid column, honouring columns still occupied by earlier row spans. */
function placeRows(rows: readonly TableRowIR[]): CellPlacement[][] {
  const occupiedUntil: number[] = [];
  return rows.map((row, rowIdx) => {
    let col = 0;
    return row.cells.map((cell) => {
      while ((occupiedUntil[col] ?? -1) > rowIdx) {
        col += 1;
      }
      const span = Math.max(1, cell.colSpan);
      const rowSpan = Math.max(1, cell.rowSpan);
      for (let c = col; c < col + span; c += 1) {
        occupiedUntil[c] = rowIdx + rowSpan;
      }
      const placement: CellPlacement = { col, span };
      col += span;
      return placement;
    });
  });
}

interface HeaderAccessibility {
  headerAttrs(rowIdx: number, cellIdx: number): string;
  bodyAttrs(rowIdx: number, cellIdx: number): string;
}

const NO_ATTRS: HeaderAccessibility = { headerAttrs: () => '', bodyAttrs: () => '' };

/**
 * Header cell semantics: `scope="col"` for simple single-row headers; deterministic ids plus
 * `headers` wiring on body cells when the header is multi-row or uses spans.
 */
function buildHeaderAccessibility(
  headerRows: readonly TableRowIR[],
  bodyRows: readonly TableRowIR[],
  tableIdx: number,
): HeaderAccessibility {
  if (headerRows.length === 0) {
    return NO_ATTRS;
  }
  const complex =
    headerRows.length > 1 ||
    headerRows.some((r) => r.cells.some((c) => c.colSpan > 1 || c.rowSpan > 1));
  if (!complex) {
    return { headerAttrs: () => ' scope="col"', bodyAttrs: () => '' };
  }

  const headerPlacements = placeRows(headerRows);
  const bodyPlacements = placeRows(bodyRows);
  const headerCells: { id: string; col: number; end: number }[] = [];
  headerRows.forEach((row, r) => {
    row.cells.forEach((_cell, c) => {
      const p = headerPlacements[r]![c]!;
      headerCells.push({ id: `t${tableIdx}-h${r}-${c}`, col: p.col, end: p.col + p.span });
    });
  });

  return {
    headerAttrs(rowIdx, cellIdx) {
      const cell = headerRows[rowIdx]!.cells[cellIdx]!;
      const scope = cell.colSpan > 1 ? 'colgroup' : 'col';
      return ` id="t${tableIdx}-h${rowIdx}-${cellIdx}" scope="${scope}"`;
    },
    bodyAttrs(rowIdx, cellIdx) {
      const p = bodyPlacements[rowIdx]![cellIdx]!;
      const ids = headerCells.filter((h) => h.col < p.col + p.span && p.col < h.end).map((h) => h.id);
      return ids.length > 0 ? ` headers="${ids.join(' ')}"` : '';
    },
  };
}

function tableAnchorAttrs(tableIdx: number, tableNodeId: string, tableId?: string): string {
  const idAttr = tableId !== undefined && tableId.length > 0 ? ` id="${escapeAttr(tableId)}"` : '';
  return `${idAttr} data-odv-table-idx="${tableIdx}" data-odv-node-id="${escapeAttr(tableNodeId)}"`;
}

function renderTable(table: Extract<BlockNode, { kind: 'table' }>, ctx: RenderContext): string {
  const tableIdx = ++ctx.tableCounter;
  const tableNodeId =
    table.id !== undefined && table.id.length > 0 ? table.id : `table-${tableIdx}`;
  const anchorAttrs = tableAnchorAttrs(tableIdx, tableNodeId, table.id);
  const hasExplicitCols = table.columnWidthsPt.some((w) => w > 0);
  const colgroup = hasExplicitCols
    ? `<colgroup${anchorAttrs}>${table.columnWidthsPt
        .map((w) => (w > 0 ? `<col${styleAttr({ width: pt(w) })} />` : '<col />'))
        .join('')}</colgroup>`
    : `<colgroup${anchorAttrs}></colgroup>`;

  const tableStyle: Record<string, string | undefined> = {};
  if (table.widthPct !== undefined) {
    tableStyle['width'] = `${table.widthPct}%`;
  } else if (table.widthPt !== undefined) {
    tableStyle['width'] = pt(table.widthPt);
    // ECMA-376 §17.4.63: an absolute `w:tblW` (`w:type="dxa"`) is the table's preferred width and
    // must overflow the text column rather than clamp to 100% (wml.tbl.absoluteWidthOverflow).
    // Inline `max-width` beats `.odv-columns .odv-table[data-fixed-width] { max-width: 100% }`;
    // reflow still wins with `max-width: 100% !important`.
    tableStyle['max-width'] = 'none';
  }
  if (table.alignment === 'center') {
    tableStyle['margin-left'] = 'auto';
    tableStyle['margin-right'] = 'auto';
  } else if (table.alignment === 'right') {
    tableStyle['margin-left'] = 'auto';
    tableStyle['margin-right'] = '0';
  } else if (table.indentPt !== undefined && table.indentPt !== 0) {
    // ECMA-376 §17.4.51: `w:tblInd` is a signed leading-edge indent; negative values hang into the margin.
    tableStyle['margin-left'] = pt(table.indentPt);
  }
  const borderCss = bordersToCss(table.borders);
  if (borderCss) {
    Object.assign(tableStyle, Object.fromEntries(borderCss.split('; ').map(splitStylePair)));
  }
  if (table.cellSpacingPt !== undefined && table.cellSpacingPt > 0) {
    tableStyle['border-collapse'] = 'separate';
    tableStyle['border-spacing'] = pt(table.cellSpacingPt);
  }
  if (table.layout === 'fixed') {
    tableStyle['table-layout'] = 'fixed';
  }

  // §17.13.5: Final drops tracked-deleted rows, Original drops tracked-inserted rows, All Markup keeps both marked.
  const rows = table.rows.filter(
    (r) =>
      !(r.revision?.kind === 'del' && ctx.revisionMode === 'final') &&
      !(r.revision?.kind === 'ins' && ctx.revisionMode === 'original'),
  );
  // ECMA-376 §17.4.50: w:tblHeader only applies to a leading contiguous prefix of rows.
  let headerEnd = 0;
  while (headerEnd < rows.length && rows[headerEnd]!.isHeader) {
    headerEnd += 1;
  }
  const headerRows = rows.slice(0, headerEnd);
  const bodyRows = rows.slice(headerEnd);

  const a11y = buildHeaderAccessibility(headerRows, bodyRows, tableIdx);

  const renderRow = (row: (typeof rows)[number], cellTag: 'th' | 'td', rowIdx: number): string => {
    const cells = row.cells
      .map((cell, cellIdx) => {
        const cellStyle: Record<string, string | undefined> = {};
        if (cell.backgroundColor !== undefined) {
          cellStyle['background-color'] = cell.backgroundColor;
          if (isDarkTheme(ctx.theme) && isLightHexColor(cell.backgroundColor)) {
            cellStyle['color'] = '#111827';
          }
        }
        if (cell.verticalAlign !== undefined) {
          cellStyle['vertical-align'] = cell.verticalAlign;
        }
        if (cell.paddingPt !== undefined) {
          cellStyle['padding'] = `${pt(cell.paddingPt.top)} ${pt(cell.paddingPt.right)} ${pt(cell.paddingPt.bottom)} ${pt(cell.paddingPt.left)}`;
        }
        if (cell.textDirection === 'tbRl') {
          cellStyle['writing-mode'] = 'vertical-rl';
          cellStyle['text-orientation'] = 'mixed';
        } else if (cell.textDirection === 'btLr') {
          cellStyle['writing-mode'] = 'sideways-lr';
        }
        const cellBorder = bordersToCss(cell.borders);
        if (cellBorder) {
          Object.assign(cellStyle, Object.fromEntries(cellBorder.split('; ').map(splitStylePair)));
        }
        const diagonalBg = cellDiagonalBackground(cell);
        if (diagonalBg !== undefined) {
          cellStyle['background-image'] = diagonalBg;
        }
        // ECMA-376 §17.4.29: w:noWrap is ignored in fixed-layout tables and only keeps short
        // autofit labels on one line without forcing text wider than its column to overflow.
        // §17.4.9 / §17.4.29: the wrap test uses the content box inside w:tcMar, not the grid
        // edge; CSS nowrap on a padded 13-col grid (zenodo-17538602) grows columns past tblGrid.
        if (cell.noWrap === true && table.layout !== 'fixed') {
          const maxCellLineLen = cell.blocks.reduce((maxLen, blk) => {
            if (blk.kind !== 'paragraph') return maxLen;
            let len = 0;
            for (const ch of blk.children) {
              if (ch.kind === 'text') len += ch.text.length;
              else if (ch.kind === 'field') len += ch.fallbackText.length;
            }
            return Math.max(maxLen, len);
          }, 0);
          // Use the cell's grid width, not the cell ordinal (gridBefore / merged cells shift indices).
          const colW = cell.widthPt ?? 0;
          const innerW = Math.max(0, colW - (cell.paddingPt?.left ?? 0) - (cell.paddingPt?.right ?? 0));
          const fitsColumn = colW <= 0 || maxCellLineLen * 5.2 <= innerW * 1.15;
          if (fitsColumn) {
            cellStyle['white-space'] = 'nowrap';
          }
        }
        const cellClasses: string[] = [];
        if (cell.textDirection === 'btLr') {
          cellClasses.push('odv-cell-btlr');
        }
        if (cell.hideMark === true) {
          cellClasses.push('odv-cell-hide-mark');
        }
        const cellClass = cellClasses.length > 0 ? ` class="${cellClasses.join(' ')}"` : '';
        const colspan = cell.colSpan > 1 ? ` colspan="${cell.colSpan}"` : '';
        const rowspan = cell.rowSpan > 1 ? ` rowspan="${cell.rowSpan}"` : '';
        const prevContainer = ctx.containerHasLightBg;
        const cellBg = cell.backgroundColor;
        if (cellBg !== undefined && isLightHexColor(cellBg)) {
          ctx.containerHasLightBg = true;
        }
        const prevCellDepth = ctx.tableCellDepth;
        ctx.tableCellDepth += 1;
        const content = cellHideMarkEmptyContent(cell) ? '' : renderBlocks(cell.blocks, ctx);
        ctx.tableCellDepth = prevCellDepth;
        ctx.containerHasLightBg = prevContainer;
        const a11yAttrs = cellTag === 'th' ? a11y.headerAttrs(rowIdx, cellIdx) : a11y.bodyAttrs(rowIdx, cellIdx);
        return `<${cellTag}${cellClass}${colspan}${rowspan}${a11yAttrs}${styleAttr(cellStyle)}>${content}</${cellTag}>`;
      })
      .join('');
    const rowStyle: Record<string, string | undefined> = {};
    // ECMA-376 §17.4.81: hRule="auto" sizes row height from content and ignores val.
    if (row.heightPt !== undefined && row.heightPt > 0 && row.heightRule !== 'auto') {
      if (row.heightRule === 'exact') {
        rowStyle['height'] = pt(row.heightPt);
        rowStyle['max-height'] = pt(row.heightPt);
      } else {
        rowStyle['height'] = pt(row.heightPt);
      }
    }
    if (row.cantSplit === true) {
      rowStyle['break-inside'] = 'avoid';
    }
    const rowClass =
      ctx.showMarkup && row.revision?.kind === 'ins'
        ? ' class="odv-tr-ins"'
        : ctx.showMarkup && row.revision?.kind === 'del'
          ? ' class="odv-tr-del"'
          : '';
    return `<tr${rowClass}${styleAttr(rowStyle)}>${cells}</tr>`;
  };

  const thead =
    headerRows.length > 0
      ? `<thead>${headerRows.map((r, i) => renderRow(r, 'th', i)).join('')}</thead>`
      : '';
  const tbody = `<tbody>${bodyRows.map((r, i) => renderRow(r, 'td', i)).join('')}</tbody>`;

  const captionParts: string[] = [];
  if (table.caption !== undefined && table.caption.trim() !== '') {
    captionParts.push(table.caption.trim());
  }
  if (table.description !== undefined && table.description.trim() !== '') {
    captionParts.push(table.description.trim());
  }
  const captionHtml =
    captionParts.length > 0
      ? `<caption class="odv-visually-hidden">${escapeHtml(captionParts.join(' — '))}</caption>`
      : '';

  const tableDir = table.bidiVisual === true ? ' dir="rtl"' : '';
  const fixedWidthAttr =
    table.widthPt !== undefined && table.widthPt > 0 && table.widthPct === undefined ? ' data-fixed-width="true"' : '';
  return `<table class="odv-table"${tableDir}${fixedWidthAttr}${styleAttr(tableStyle)}>${captionHtml}${colgroup}${thead}${tbody}</table>`;
}

export { renderTable, cellHideMarkEmptyContent };
