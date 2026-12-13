import type { BlockNode, BorderEdge, BoxBorders, BoxSpacingPt, TableBlock, TableCell, TableRow } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, type XmlElement } from '../../xml/parser.js';
import { emuToPt, parseIntAttr, parseToggleAttr } from '../ooxml/units.js';
import type { Theme } from '../ooxml/theme.js';
import { parseSolidFill } from './shapes.js';
import { parseTextBody, type TextParseContext } from './text.js';

type MutableCell = { -readonly [K in keyof TableCell]: TableCell[K] };

interface CellBuilder {
  cell: MutableCell;
  gridStart: number;
}

function parseBorderEdge(ln: XmlElement | undefined, theme: Theme | undefined): BorderEdge | undefined {
  if (ln === undefined) return undefined;
  const w = parseIntAttr(ln, 'w', NS.a);
  const color = parseSolidFill(ln, theme);
  return { style: 'single', widthPt: w !== undefined && w > 0 ? emuToPt(w) : 0.75, ...(color !== undefined ? { color } : {}) };
}

function parseTcBorders(tcPr: XmlElement | undefined, theme: Theme | undefined): BoxBorders | undefined {
  if (tcPr === undefined) return undefined;
  const top = parseBorderEdge(childElements(tcPr, NS.a, 'lnT')[0], theme);
  const right = parseBorderEdge(childElements(tcPr, NS.a, 'lnR')[0], theme);
  const bottom = parseBorderEdge(childElements(tcPr, NS.a, 'lnB')[0], theme);
  const left = parseBorderEdge(childElements(tcPr, NS.a, 'lnL')[0], theme);
  if (top === undefined && right === undefined && bottom === undefined && left === undefined) return undefined;
  return {
    ...(top !== undefined ? { top } : {}),
    ...(right !== undefined ? { right } : {}),
    ...(bottom !== undefined ? { bottom } : {}),
    ...(left !== undefined ? { left } : {}),
  };
}

function parseMargins(tcPr: XmlElement | undefined): BoxSpacingPt | undefined {
  if (tcPr === undefined) return undefined;
  const pick = (name: string): number | undefined => {
    const v = parseIntAttr(tcPr, name, NS.a);
    return v !== undefined ? emuToPt(v) : undefined;
  };
  const top = pick('marT');
  const right = pick('marR');
  const bottom = pick('marB');
  const left = pick('marL');
  if (top === undefined && right === undefined && bottom === undefined && left === undefined) return undefined;
  return { top: top ?? 0, right: right ?? 0, bottom: bottom ?? 0, left: left ?? 0 };
}

function isVMergeContinue(tcPr: XmlElement | undefined): boolean {
  const vm = tcPr === undefined ? undefined : childElements(tcPr, NS.a, 'vMerge')[0];
  if (vm === undefined) return false;
  const val = getAttr(vm, null, 'val');
  return val === 'cont' || val === 'continue';
}

function isHMergeContinue(tcPr: XmlElement | undefined): boolean {
  const hm = tcPr === undefined ? undefined : childElements(tcPr, NS.a, 'hMerge')[0];
  if (hm === undefined) return false;
  return parseToggleAttr(hm) === 'on' && getAttr(hm, null, 'val') === 'cont';
}

export function parseDrawingTable(tbl: XmlElement, theme: Theme | undefined, textCtx: TextParseContext): TableBlock {
  const gridWidths: number[] = [];
  const tblGrid = childElements(tbl, NS.a, 'tblGrid')[0];
  if (tblGrid !== undefined) {
    for (const col of childElements(tblGrid, NS.a, 'gridCol')) {
      const w = parseIntAttr(col, 'w', NS.a);
      gridWidths.push(w !== undefined && w > 0 ? emuToPt(w) : 0);
    }
  }

  const rowBuilders: Array<{ isHeader: boolean; cells: CellBuilder[] }> = [];
  const openMerges = new Map<number, CellBuilder>();
  let maxCols = gridWidths.length;

  for (const tr of childElements(tbl, NS.a, 'tr')) {
    const row: { isHeader: boolean; cells: CellBuilder[] } = { isHeader: false, cells: [] };
    rowBuilders.push(row);
    let col = 0;

    for (const tc of childElements(tr, NS.a, 'tc')) {
      while (openMerges.has(col)) col++;
      const tcPr = childElements(tc, NS.a, 'tcPr')[0];
      const gridSpan = parseIntAttr(tcPr, 'gridSpan', NS.a) ?? 1;
      if (isHMergeContinue(tcPr) || isVMergeContinue(tcPr)) {
        col += gridSpan;
        continue;
      }

      const rowSpanAttr = parseIntAttr(tcPr, 'rowSpan', NS.a) ?? 1;
      const blocks: BlockNode[] = parseTextBody(childElements(tc, NS.a, 'txBody')[0], textCtx);
      const fill = parseSolidFill(tcPr, theme);
      const borders = parseTcBorders(tcPr, theme);
      const margins = parseMargins(tcPr);
      const cell: MutableCell = {
        colSpan: gridSpan,
        rowSpan: rowSpanAttr,
        blocks,
        ...(fill !== undefined ? { backgroundColor: fill } : {}),
        ...(borders !== undefined ? { borders } : {}),
        ...(margins !== undefined ? { paddingPt: margins } : {}),
      };
      const builder: CellBuilder = { cell, gridStart: col };
      row.cells.push(builder);
      if (rowSpanAttr > 1) {
        for (let c = col; c < col + gridSpan; c++) openMerges.set(c, builder);
      }
      col += gridSpan;
      maxCols = Math.max(maxCols, col);
    }

    const nextMerges = new Map<number, CellBuilder>();
    openMerges.forEach((builder, c) => {
      builder.cell.rowSpan += 1;
      nextMerges.set(c, builder);
    });
    openMerges.clear();
    nextMerges.forEach((b, c) => openMerges.set(c, b));
  }

  const rows: TableRow[] = rowBuilders.map((rb) => ({
    isHeader: rb.isHeader,
    cantSplit: false,
    cells: rb.cells.map((b) => ({ ...b.cell })),
  }));

  const widthPt = gridWidths.reduce((a, b) => a + b, 0);

  return {
    kind: 'table',
    columnWidthsPt: gridWidths.length > 0 ? gridWidths : Array.from({ length: maxCols }, () => 0),
    rows,
    ...(widthPt > 0 ? { widthPt } : {}),
  };
}