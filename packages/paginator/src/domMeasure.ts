import {
  naturalFontLineFactor,
  snapLineHeightToGridPt,
  type BlockNode,
  type InlineNode,
  type ParagraphBlock,
  type RunStyle,
  type TableBlock,
  type TableRow,
} from '@office-document-viewer/core';
import {
  applySuppressTopAutoLeadingToHeights,
  createHeuristicMeasureAdapter,
} from './heuristicMeasure.js';
import type { LineHeightContext, MeasureAdapter } from './types.js';

const DEFAULT_FONT_PT = 11;
const DEFAULT_IMAGE_PT = 72;
const TAB_PT = 36;
const CELL_PAD_X_PT = 5.4;
const CELL_PAD_Y_PT = 2;
const DEFAULT_COLUMN_PT = 100;
const HEADING_SCALE: readonly number[] = [1.9, 1.5, 1.3, 1.15, 1.05, 1];
const PX_TO_PT = 72 / 96;
const DEFAULT_LINE_TOLERANCE_PX = 2;

export interface DomMeasureRect {
  readonly top: number;
  readonly bottom: number;
  readonly height: number;
  readonly width?: number;
}

export interface DomMeasureRectList {
  readonly length: number;
  [index: number]: DomMeasureRect | undefined;
}

export interface DomMeasureNode {
  textContent: string | null;
}

export interface DomMeasureRange {
  selectNodeContents(node: DomMeasureNode): void;
  getClientRects(): DomMeasureRectList | readonly DomMeasureRect[];
}

export interface DomMeasureStyle {
  position: string;
  left: string;
  top: string;
  visibility: string;
  pointerEvents: string;
  boxSizing: string;
  display: string;
  width: string;
  height: string;
  margin: string;
  marginLeft: string;
  marginRight: string;
  padding: string;
  paddingTop: string;
  paddingRight: string;
  paddingBottom: string;
  paddingLeft: string;
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  fontStyle: string;
  textDecoration: string;
  textTransform: string;
  textAlign: string;
  textIndent: string;
  lineHeight: string;
  verticalAlign: string;
  direction: string;
  borderCollapse: string;
  tableLayout: string;
  overflowWrap: string;
  whiteSpace: string;
}

export interface DomMeasureElement extends DomMeasureNode {
  readonly style: DomMeasureStyle;
  colSpan?: number;
  appendChild(node: DomMeasureNode): unknown;
  remove?(): void;
  removeChild?(node: DomMeasureNode): unknown;
  setAttribute?(name: string, value: string): void;
  getBoundingClientRect(): DomMeasureRect;
}

export interface DomMeasureDocument {
  readonly body: DomMeasureElement | null;
  createElement(tagName: string): DomMeasureElement;
  createTextNode(data: string): DomMeasureNode;
  createRange?(): DomMeasureRange;
}

export type DomMeasureHost = DomMeasureDocument;

export interface DomMeasureOptions {
  readonly defaultFontFamily?: string;
  readonly lineTolerancePx?: number;
  readonly fallback?: MeasureAdapter;
}

export function pxToPt(px: number): number {
  return px * PX_TO_PT;
}

function paragraphDefaultFontPt(p: ParagraphBlock): number {
  const scale = p.headingLevel !== undefined ? (HEADING_SCALE[p.headingLevel - 1] ?? 1) : 1;
  return DEFAULT_FONT_PT * scale;
}

function applyRunStyle(el: DomMeasureElement, style: RunStyle, defaultFontPt: number): void {
  const s = el.style;
  if (style.fontFamily !== undefined) s.fontFamily = style.fontFamily;
  s.fontSize = `${style.fontSizePt ?? defaultFontPt}pt`;
  if (style.bold === true) s.fontWeight = 'bold';
  if (style.italic === true) s.fontStyle = 'italic';
  if (style.underline !== undefined && style.underline !== 'none') {
    s.textDecoration = 'underline';
  }
  if (style.strikethrough !== undefined && style.strikethrough !== 'none') {
    s.textDecoration = s.textDecoration ? `${s.textDecoration} line-through` : 'line-through';
  }
  if (style.verticalAlign === 'superscript') {
    s.verticalAlign = 'super';
    s.fontSize = `${(style.fontSizePt ?? defaultFontPt) * 0.7}pt`;
  } else if (style.verticalAlign === 'subscript') {
    s.verticalAlign = 'sub';
    s.fontSize = `${(style.fontSizePt ?? defaultFontPt) * 0.7}pt`;
  }
  if (style.textTransform === 'uppercase') s.textTransform = 'uppercase';
}

function appendInlines(
  doc: DomMeasureDocument,
  parent: DomMeasureElement,
  nodes: readonly InlineNode[],
  defaultFontPt: number,
): boolean {
  let hasContent = false;
  for (const n of nodes) {
    switch (n.kind) {
      case 'text': {
        if (n.text.length === 0) break;
        const span = doc.createElement('span');
        applyRunStyle(span, n.style, defaultFontPt);
        span.appendChild(doc.createTextNode(n.text));
        parent.appendChild(span);
        hasContent = true;
        break;
      }
      case 'field': {
        if (n.fallbackText.length === 0) break;
        const span = doc.createElement('span');
        applyRunStyle(span, n.style, defaultFontPt);
        span.appendChild(doc.createTextNode(n.fallbackText));
        parent.appendChild(span);
        hasContent = true;
        break;
      }
      case 'footnoteRef': {
        const sup = doc.createElement('sup');
        sup.style.fontSize = `${defaultFontPt * 0.7}pt`;
        sup.appendChild(doc.createTextNode(n.marker));
        parent.appendChild(sup);
        hasContent = true;
        break;
      }
      case 'hyperlink':
        if (appendInlines(doc, parent, n.children, defaultFontPt)) {
          hasContent = true;
        }
        break;
      case 'tab': {
        const tab = doc.createElement('span');
        tab.style.display = 'inline-block';
        tab.style.width = `${TAB_PT}pt`;
        tab.appendChild(doc.createTextNode('\u00A0'));
        parent.appendChild(tab);
        hasContent = true;
        break;
      }
      case 'break':
        if (n.breakType === 'line') {
          parent.appendChild(doc.createElement('br'));
          hasContent = true;
        }
        break;
      case 'image': {
        const box = doc.createElement('span');
        box.style.display = 'inline-block';
        box.style.width = `${n.widthPt ?? DEFAULT_IMAGE_PT}pt`;
        box.style.height = `${n.heightPt ?? DEFAULT_IMAGE_PT}pt`;
        parent.appendChild(box);
        hasContent = true;
        break;
      }
      case 'bookmark':
        break;
    }
  }
  return hasContent;
}

function dominantParagraphFontFamily(p: ParagraphBlock, defaultFontFamily?: string): string | undefined {
  const walk = (nodes: readonly InlineNode[]): string | undefined => {
    for (const n of nodes) {
      if (n.kind === 'text' || n.kind === 'field') {
        if (n.style.fontFamily !== undefined) return n.style.fontFamily;
      } else if (n.kind === 'hyperlink') {
        const hit = walk(n.children);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  };
  return walk(p.children) ?? defaultFontFamily;
}

function applyParagraphLineHeight(
  el: DomMeasureElement,
  p: ParagraphBlock,
  defaultFontFamily?: string,
  ctx?: LineHeightContext,
): void {
  const factor = naturalFontLineFactor(dominantParagraphFontFamily(p, defaultFontFamily), ctx?.noLeading);
  const rule = p.style.lineHeightRule ?? 'auto';
  const lh =
    rule === 'exact' || rule === 'atLeast'
      ? (p.style.lineHeightPt ?? p.style.lineHeight)
      : p.style.lineHeight;
  if (lh === undefined || !(lh > 0)) {
    el.style.lineHeight = `${factor}`;
  } else if (rule === 'exact' || rule === 'atLeast') {
    el.style.lineHeight = `${lh}pt`;
  } else {
    el.style.lineHeight = `${factor * lh}`;
  }
}

function postProcessDomLineHeightsPt(
  paragraph: ParagraphBlock,
  lines: readonly number[],
  ctx?: LineHeightContext,
): readonly number[] {
  if (lines.length === 0) return lines;
  const extra =
    paragraph.style.lineSpacingExtraPt !== undefined && paragraph.style.lineSpacingExtraPt > 0
      ? paragraph.style.lineSpacingExtraPt
      : 0;
  const rule = paragraph.style.lineHeightRule ?? 'auto';
  const lhSpec =
    rule === 'exact' || rule === 'atLeast'
      ? (paragraph.style.lineHeightPt ?? paragraph.style.lineHeight)
      : paragraph.style.lineHeight;
  let out = lines.map((h) => {
    let raw = h;
    if (extra > 0) raw += extra;
    if (rule === 'exact' && lhSpec !== undefined && lhSpec > 0) raw = lhSpec;
    return snapLineHeightToGridPt(raw, ctx?.lineGridPitchPt, paragraph.style.snapToGrid);
  });
  out = [...applySuppressTopAutoLeadingToHeights(paragraph, out, ctx)];
  return out;
}

function renderParagraph(
  doc: DomMeasureDocument,
  p: ParagraphBlock,
  includeSpacing: boolean,
  defaultFontFamily?: string,
  ctx?: LineHeightContext,
): DomMeasureElement {
  const el = doc.createElement('p');
  el.style.margin = '0';
  el.style.padding = '0';
  el.style.boxSizing = 'border-box';
  el.style.overflowWrap = 'break-word';
  if (defaultFontFamily !== undefined) el.style.fontFamily = defaultFontFamily;

  const defaultFontPt = paragraphDefaultFontPt(p);
  el.style.fontSize = `${defaultFontPt}pt`;
  applyParagraphLineHeight(el, p, defaultFontFamily, ctx);

  const st = p.style;
  if (st.alignment !== undefined) el.style.textAlign = st.alignment;
  if (st.indentLeftPt !== undefined) el.style.marginLeft = `${st.indentLeftPt}pt`;
  if (st.indentRightPt !== undefined) el.style.marginRight = `${st.indentRightPt}pt`;
  if (st.firstLineIndentPt !== undefined) el.style.textIndent = `${st.firstLineIndentPt}pt`;
  if (st.direction !== undefined) el.style.direction = st.direction;
  if (includeSpacing) {
    if (st.spaceBeforePt !== undefined && st.spaceBeforePt > 0) {
      el.style.paddingTop = `${st.spaceBeforePt}pt`;
    }
    if (st.spaceAfterPt !== undefined && st.spaceAfterPt > 0) {
      el.style.paddingBottom = `${st.spaceAfterPt}pt`;
    }
  }

  const hasContent = appendInlines(doc, el, p.children, defaultFontPt);
  if (!hasContent) {
    el.appendChild(doc.createTextNode('\u200B'));
  }
  return el;
}

function renderTableRow(
  doc: DomMeasureDocument,
  row: TableRow,
  columnWidthsPt: readonly number[],
  defaultFontFamily?: string,
  ctx?: LineHeightContext,
): DomMeasureElement {
  const tr = doc.createElement('tr');
  if (row.heightPt !== undefined && row.heightPt > 0) {
    tr.style.height = `${row.heightPt}pt`;
  }
  let col = 0;
  for (const cell of row.cells) {
    const td = doc.createElement('td');
    const span = Math.max(1, cell.colSpan);
    if (span > 1) {
      td.colSpan = span;
      td.setAttribute?.('colspan', String(span));
    }
    let widthPt = 0;
    for (let c = col; c < col + span; c++) {
      widthPt += columnWidthsPt[c] ?? DEFAULT_COLUMN_PT;
    }
    col += span;
    td.style.boxSizing = 'border-box';
    td.style.width = `${Math.max(1, widthPt)}pt`;
    td.style.paddingTop = `${cell.paddingPt?.top ?? CELL_PAD_Y_PT}pt`;
    td.style.paddingRight = `${cell.paddingPt?.right ?? CELL_PAD_X_PT}pt`;
    td.style.paddingBottom = `${cell.paddingPt?.bottom ?? CELL_PAD_Y_PT}pt`;
    td.style.paddingLeft = `${cell.paddingPt?.left ?? CELL_PAD_X_PT}pt`;
    if (cell.verticalAlign !== undefined) {
      td.style.verticalAlign = cell.verticalAlign;
    }

    if (cell.blocks.length === 0) {
      const empty = doc.createElement('p');
      empty.style.margin = '0';
      empty.style.padding = '0';
      empty.style.fontSize = `${DEFAULT_FONT_PT}pt`;
      empty.style.lineHeight = `${naturalFontLineFactor(defaultFontFamily, undefined)}`;
      empty.appendChild(doc.createTextNode('\u200B'));
      td.appendChild(empty);
    } else {
      for (const block of cell.blocks) {
        const rendered = renderBlock(doc, block, widthPt, defaultFontFamily, ctx);
        if (rendered !== null) td.appendChild(rendered);
      }
    }
    tr.appendChild(td);
  }
  return tr;
}

function resolveTableColumnWidths(table: TableBlock, availableWidthPt: number): number[] {
  if (table.columnWidthsPt.length > 0) {
    return [...table.columnWidthsPt];
  }
  const cols = Math.max(1, ...table.rows.map((r) => r.cells.length));
  const w = Math.max(1, availableWidthPt) / cols;
  return Array.from({ length: cols }, () => w);
}

function renderTable(
  doc: DomMeasureDocument,
  table: TableBlock,
  availableWidthPt: number,
  defaultFontFamily?: string,
  ctx?: LineHeightContext,
): DomMeasureElement {
  const el = doc.createElement('table');
  el.style.borderCollapse = 'collapse';
  el.style.tableLayout = 'fixed';
  el.style.margin = '0';
  el.style.padding = '0';
  const widths = resolveTableColumnWidths(table, availableWidthPt);
  const totalW = widths.reduce((sum, w) => sum + w, 0);
  if (totalW > 0) el.style.width = `${totalW}pt`;
  for (const row of table.rows) {
    el.appendChild(renderTableRow(doc, row, widths, defaultFontFamily, ctx));
  }
  return el;
}

function renderBlock(
  doc: DomMeasureDocument,
  block: BlockNode,
  availableWidthPt: number,
  defaultFontFamily?: string,
  ctx?: LineHeightContext,
): DomMeasureElement | null {
  switch (block.kind) {
    case 'pageBreak':
      return null;
    case 'paragraph':
      return renderParagraph(doc, block, true, defaultFontFamily, ctx);
    case 'table':
      return renderTable(doc, block, availableWidthPt, defaultFontFamily, ctx);
  }
}

function groupLineRectsToHeightsPt(
  rectList: DomMeasureRectList | readonly DomMeasureRect[],
  tolerancePx: number,
): number[] {
  const rects: DomMeasureRect[] = [];
  for (let i = 0; i < rectList.length; i++) {
    const r = rectList[i];
    if (r !== undefined && Number.isFinite(r.top) && Number.isFinite(r.height) && r.height > 0) {
      rects.push(r);
    }
  }
  if (rects.length === 0) return [];

  rects.sort((a, b) => a.top - b.top);
  const groups: Array<{ minTop: number; maxBottom: number; repTop: number }> = [];
  for (const r of rects) {
    const bottom = Number.isFinite(r.bottom) ? r.bottom : r.top + r.height;
    const last = groups[groups.length - 1];
    if (
      last !== undefined &&
      (Math.abs(r.top - last.repTop) <= tolerancePx ||
        (r.top < last.maxBottom - tolerancePx && bottom > last.minTop + tolerancePx))
    ) {
      last.minTop = Math.min(last.minTop, r.top);
      last.maxBottom = Math.max(last.maxBottom, bottom);
    } else {
      groups.push({ minTop: r.top, maxBottom: bottom, repTop: r.top });
    }
  }

  return groups
    .map((g) => pxToPt(Math.max(0, g.maxBottom - g.minTop)))
    .filter((h) => Number.isFinite(h) && h > 0);
}

/**
 * Browser DOM-backed `MeasureAdapter`. Mounts a single offscreen, `aria-hidden`
 * measurement sandbox onto `hostDocument.body`, reuses it across calls, and
 * removes it on `dispose()`. Falls back to `createHeuristicMeasureAdapter()`
 * when the host cannot produce non-zero layout measurements.
 */
export function createDomMeasureAdapter(
  hostDocument: DomMeasureDocument,
  options: DomMeasureOptions = {},
): MeasureAdapter & { dispose(): void } {
  const fallback = options.fallback ?? createHeuristicMeasureAdapter();
  const tolerancePx = options.lineTolerancePx ?? DEFAULT_LINE_TOLERANCE_PX;
  const defaultFontFamily = options.defaultFontFamily;

  let sandbox: DomMeasureElement | null = null;
  let disposed = false;

  const ensureSandbox = (): DomMeasureElement | null => {
    if (disposed) return null;
    if (sandbox !== null) return sandbox;
    const body = hostDocument.body;
    if (body === null) return null;
    const el = hostDocument.createElement('div');
    el.setAttribute?.('aria-hidden', 'true');
    el.style.position = 'fixed';
    el.style.left = '-99999px';
    el.style.top = '0';
    el.style.visibility = 'hidden';
    el.style.pointerEvents = 'none';
    el.style.boxSizing = 'border-box';
    el.style.margin = '0';
    el.style.padding = '0';
    body.appendChild(el);
    sandbox = el;
    return sandbox;
  };

  const clearSandbox = (box: DomMeasureElement): void => {
    box.textContent = '';
  };

  return {
    measureBlockHeightPt(block, availableWidthPt, ctx) {
      if (block.kind === 'pageBreak') return 0;
      const box = ensureSandbox();
      if (box === null) return fallback.measureBlockHeightPt(block, availableWidthPt, ctx);
      clearSandbox(box);
      box.style.width = `${Math.max(1, availableWidthPt)}pt`;
      const el = renderBlock(hostDocument, block, availableWidthPt, defaultFontFamily, ctx);
      if (el === null) return 0;
      box.appendChild(el);
      const hPx = el.getBoundingClientRect().height;
      clearSandbox(box);
      if (!Number.isFinite(hPx) || hPx <= 0) {
        return fallback.measureBlockHeightPt(block, availableWidthPt, ctx);
      }
      return pxToPt(hPx);
    },

    measureParagraphLineHeightsPt(paragraph, availableWidthPt, ctx) {
      const box = ensureSandbox();
      if (box === null || typeof hostDocument.createRange !== 'function') {
        return fallback.measureParagraphLineHeightsPt(paragraph, availableWidthPt, ctx);
      }
      clearSandbox(box);
      box.style.width = `${Math.max(1, availableWidthPt)}pt`;
      const pEl = renderParagraph(hostDocument, paragraph, false, defaultFontFamily, ctx);
      box.appendChild(pEl);
      const range = hostDocument.createRange();
      range.selectNodeContents(pEl);
      const lines = groupLineRectsToHeightsPt(range.getClientRects(), tolerancePx);
      clearSandbox(box);
      if (lines.length === 0) {
        return fallback.measureParagraphLineHeightsPt(paragraph, availableWidthPt, ctx);
      }
      return postProcessDomLineHeightsPt(paragraph, lines, ctx);
    },

    measureTableRowHeightPt(row, columnWidthsPt, ctx) {
      const box = ensureSandbox();
      if (box === null) return fallback.measureTableRowHeightPt(row, columnWidthsPt, ctx);
      clearSandbox(box);
      const totalWidthPt = columnWidthsPt.reduce((sum, w) => sum + w, 0);
      box.style.width = totalWidthPt > 0 ? `${totalWidthPt}pt` : 'auto';
      const table = hostDocument.createElement('table');
      table.style.borderCollapse = 'collapse';
      table.style.tableLayout = 'fixed';
      table.style.margin = '0';
      table.style.padding = '0';
      if (totalWidthPt > 0) table.style.width = `${totalWidthPt}pt`;
      const tr = renderTableRow(hostDocument, row, columnWidthsPt, defaultFontFamily, ctx);
      table.appendChild(tr);
      box.appendChild(table);
      const trHeightPx = tr.getBoundingClientRect().height;
      const heightPx = trHeightPx > 0 ? trHeightPx : table.getBoundingClientRect().height;
      clearSandbox(box);
      if (!Number.isFinite(heightPx) || heightPx <= 0) {
        return fallback.measureTableRowHeightPt(row, columnWidthsPt, ctx);
      }
      return pxToPt(heightPx);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      if (sandbox !== null) {
        if (typeof sandbox.remove === 'function') {
          sandbox.remove();
        } else {
          hostDocument.body?.removeChild?.(sandbox);
        }
        sandbox = null;
      }
    },
  };
}
