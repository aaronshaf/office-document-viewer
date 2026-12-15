import type { BlockNode, BorderEdge, BoxBorders, BoxSpacingPt, TableBlock, TableCell, TableRow } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, type XmlElement } from '../../xml/parser.js';
import { emuToPt, parseIntAttr, parseToggleAttr } from '../ooxml/units.js';
import type { Theme } from '../ooxml/theme.js';
import { parseSolidFill, type ColorMap } from './shapes.js';
import { parseTextBody, type TextParseContext } from './text.js';

type MutableCell = { -readonly [K in keyof TableCell]: TableCell[K] };

interface CellBuilder {
  cell: MutableCell;
  gridStart: number;
}

function parseBorderEdge(ln: XmlElement | undefined, theme: Theme | undefined, colorMap: ColorMap | undefined): BorderEdge | undefined {
  if (ln === undefined) return undefined;
  // `<a:lnT><a:noFill/></a:lnT>` explicitly disables the border.
  if (childElements(ln, NS.a, 'noFill')[0] !== undefined) return { style: 'none', widthPt: 0 };
  const w = parseIntAttr(ln, 'w', NS.a);
  const color = parseSolidFill(ln, theme, colorMap);
  return { style: 'single', widthPt: w !== undefined && w > 0 ? emuToPt(w) : 0.75, ...(color !== undefined ? { color } : {}) };
}

function parseTcBorders(tcPr: XmlElement | undefined, theme: Theme | undefined, colorMap: ColorMap | undefined): BoxBorders | undefined {
  if (tcPr === undefined) return undefined;
  const top = parseBorderEdge(childElements(tcPr, NS.a, 'lnT')[0], theme, colorMap);
  const right = parseBorderEdge(childElements(tcPr, NS.a, 'lnR')[0], theme, colorMap);
  const bottom = parseBorderEdge(childElements(tcPr, NS.a, 'lnB')[0], theme, colorMap);
  const left = parseBorderEdge(childElements(tcPr, NS.a, 'lnL')[0], theme, colorMap);
  if (top === undefined && right === undefined && bottom === undefined && left === undefined) return undefined;
  return {
    ...(top !== undefined ? { top } : {}),
    ...(right !== undefined ? { right } : {}),
    ...(bottom !== undefined ? { bottom } : {}),
    ...(left !== undefined ? { left } : {}),
  };
}

/** ECMA-376 §21.1.3.17 default cell margins: 91440 EMU (7.2pt) left/right, 45720 EMU (3.6pt) top/bottom. */
const DEFAULT_CELL_MARGINS_PT: BoxSpacingPt = { left: 7.2, right: 7.2, top: 3.6, bottom: 3.6 };

function parseMargins(tcPr: XmlElement | undefined): BoxSpacingPt {
  const pick = (name: string, fallback: number): number => {
    const v = parseIntAttr(tcPr, name, null) ?? parseIntAttr(tcPr, name, NS.a);
    return v !== undefined ? emuToPt(v) : fallback;
  };
  return {
    top: pick('marT', DEFAULT_CELL_MARGINS_PT.top),
    right: pick('marR', DEFAULT_CELL_MARGINS_PT.right),
    bottom: pick('marB', DEFAULT_CELL_MARGINS_PT.bottom),
    left: pick('marL', DEFAULT_CELL_MARGINS_PT.left),
  };
}

function parseCellAnchor(tcPr: XmlElement | undefined): TableCell['verticalAlign'] {
  const v = getAttr(tcPr, null, 'anchor') ?? getAttr(tcPr, NS.a, 'anchor');
  return v === 't' ? 'top' : v === 'ctr' ? 'middle' : v === 'b' ? 'bottom' : undefined;
}

function isAttrTrue(el: XmlElement | undefined, name: string): boolean {
  if (el === undefined) return false;
  const v = getAttr(el, null, name) ?? getAttr(el, NS.a, name);
  return v === '1' || v === 'true' || v === 'on';
}

function isVMergeContinue(tc: XmlElement, tcPr: XmlElement | undefined): boolean {
  if (isAttrTrue(tc, 'vMerge')) return true;
  const vm = tcPr === undefined ? undefined : childElements(tcPr, NS.a, 'vMerge')[0];
  if (vm === undefined) return false;
  const val = getAttr(vm, null, 'val');
  return val === 'cont' || val === 'continue';
}

function isHMergeContinue(tc: XmlElement, tcPr: XmlElement | undefined): boolean {
  if (isAttrTrue(tc, 'hMerge')) return true;
  const hm = tcPr === undefined ? undefined : childElements(tcPr, NS.a, 'hMerge')[0];
  if (hm === undefined) return false;
  return parseToggleAttr(hm) === 'on' && getAttr(hm, null, 'val') === 'cont';
}

function tcSpanAttr(tc: XmlElement, tcPr: XmlElement | undefined, name: string): number {
  const fromTc = parseIntAttr(tc, name, null) ?? parseIntAttr(tc, name, NS.a);
  if (fromTc !== undefined && fromTc >= 1) return fromTc;
  const fromPr = parseIntAttr(tcPr, name, null) ?? parseIntAttr(tcPr, name, NS.a);
  if (fromPr !== undefined && fromPr >= 1) return fromPr;
  return 1;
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

  const rowBuilders: Array<{ isHeader: boolean; heightPt?: number; cells: CellBuilder[] }> = [];
  let maxCols = gridWidths.length;

  for (const tr of childElements(tbl, NS.a, 'tr')) {
    // `a:tr/@h` (EMU): the minimum row height; content may grow the row.
    const h = parseIntAttr(tr, 'h', null) ?? parseIntAttr(tr, 'h', NS.a);
    const row: { isHeader: boolean; heightPt?: number; cells: CellBuilder[] } = {
      isHeader: false,
      ...(h !== undefined && h > 0 ? { heightPt: emuToPt(h) } : {}),
      cells: [],
    };
    rowBuilders.push(row);
    let col = 0;

    for (const tc of childElements(tr, NS.a, 'tc')) {
      const tcPr = childElements(tc, NS.a, 'tcPr')[0];
      const gridSpan = tcSpanAttr(tc, tcPr, 'gridSpan');
      if (isHMergeContinue(tc, tcPr) || isVMergeContinue(tc, tcPr)) {
        col += 1;
        continue;
      }

      const rowSpanAttr = tcSpanAttr(tc, tcPr, 'rowSpan');
      const blocks: BlockNode[] = parseTextBody(childElements(tc, NS.a, 'txBody')[0], textCtx);
      const fill = parseSolidFill(tcPr, theme, textCtx.colorMap);
      const borders = parseTcBorders(tcPr, theme, textCtx.colorMap);
      const margins = parseMargins(tcPr);
      const verticalAlign = parseCellAnchor(tcPr);
      const cell: MutableCell = {
        colSpan: gridSpan,
        rowSpan: rowSpanAttr,
        blocks,
        ...(fill !== undefined ? { backgroundColor: fill } : {}),
        ...(borders !== undefined ? { borders } : {}),
        paddingPt: margins,
        ...(verticalAlign !== undefined ? { verticalAlign } : {}),
      };
      const builder: CellBuilder = { cell, gridStart: col };
      row.cells.push(builder);
      col += gridSpan;
      maxCols = Math.max(maxCols, col);
    }
  }

  const rows: TableRow[] = rowBuilders.map((rb) => ({
    isHeader: rb.isHeader,
    cantSplit: false,
    ...(rb.heightPt !== undefined ? { heightPt: rb.heightPt, heightRule: 'atLeast' as const } : {}),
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