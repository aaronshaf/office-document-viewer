import type {
  BlockNode,
  InlineNode,
  ParagraphBlock,
  RunStyle,
  TableBlock,
  TableRow,
} from '@office-document-viewer/core';
import type { MeasureAdapter } from './types.js';

const DEFAULT_FONT_PT = 11;
const LINE_FACTOR = 1.2;
const MIN_LINE_WIDTH_PT = 12;
const DEFAULT_IMAGE_PT = 72;
const MIN_MATH_WIDTH_PT = 36;
const DEFAULT_CHART_WIDTH_PT = 320;
const DEFAULT_CHART_HEIGHT_PT = 220;
const TAB_PT = 36;
const CELL_PAD_X_PT = 5.4;
const CELL_PAD_Y_PT = 2;
const DEFAULT_COLUMN_PT = 100;
const HEADING_SCALE: readonly number[] = [1.9, 1.5, 1.3, 1.15, 1.05, 1];

const NARROW = new Set("iljtfI.,;:'|! ()[]");
const WIDE = new Set('mwMW@%');

function charEm(ch: string, bold: boolean, mono: boolean): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x2e80) return 1;
  if (mono) return 0.6;
  let em = 0.5;
  if (NARROW.has(ch)) em = 0.3;
  else if (WIDE.has(ch)) em = 0.85;
  else if (ch >= 'A' && ch <= 'Z') em = 0.65;
  else if (ch >= '0' && ch <= '9') em = 0.55;
  return bold ? em * 1.06 : em;
}

function textWidthPt(text: string, fontPt: number, style: RunStyle): number {
  const bold = style.bold === true;
  const mono = style.fontFamily !== undefined && /mono|courier|consolas/i.test(style.fontFamily);
  let em = 0;
  for (const ch of text) em += charEm(ch, bold, mono);
  return em * fontPt;
}

interface Line {
  font: number;
  image: number;
}

function paragraphDefaultFont(p: ParagraphBlock): number {
  const scale = p.headingLevel !== undefined ? (HEADING_SCALE[p.headingLevel - 1] ?? 1) : 1;
  return DEFAULT_FONT_PT * scale;
}

function lineHeightPt(p: ParagraphBlock, line: Line): number {
  const font = line.font > 0 ? line.font : paragraphDefaultFont(p);
  const lh = p.style.lineHeight;
  const rule = p.style.lineHeightRule ?? 'auto';
  let text: number;
  if (lh === undefined || !(lh > 0)) text = font * LINE_FACTOR;
  else if (rule === 'exact') text = lh;
  else if (rule === 'atLeast') text = Math.max(lh, font * LINE_FACTOR);
  else text = font * LINE_FACTOR * lh;
  return Math.max(text, line.image);
}

function layoutParagraph(p: ParagraphBlock, availableWidthPt: number): number[] {
  const style = p.style;
  const base = availableWidthPt - (style.indentLeftPt ?? 0) - (style.indentRightPt ?? 0);
  const firstIndent = style.firstLineIndentPt ?? 0;
  const lines: Line[] = [];
  let cur: Line = { font: 0, image: 0 };
  let used = 0;
  const capacity = (): number => Math.max(MIN_LINE_WIDTH_PT, base + (lines.length === 0 ? firstIndent : 0));
  const newline = (): void => {
    lines.push(cur);
    cur = { font: 0, image: 0 };
    used = 0;
  };
  const defaultFont = paragraphDefaultFont(p);

  const addText = (text: string, runStyle: RunStyle): void => {
    const font = runStyle.fontSizePt ?? defaultFont;
    for (const token of text.split(/(\s+)/)) {
      if (token === '') continue;
      const isSpace = /^\s+$/.test(token);
      if (isSpace && used === 0) continue;
      let w = textWidthPt(token, font, runStyle);
      cur.font = Math.max(cur.font, font);
      if (!isSpace && used > 0 && used + w > capacity()) newline();
      cur.font = Math.max(cur.font, font);
      // Overlong word: spill over as many full lines as needed.
      while (!isSpace && w > capacity()) {
        w -= capacity();
        newline();
        cur.font = Math.max(cur.font, font);
      }
      used += w;
    }
  };

  const walk = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      switch (n.kind) {
        case 'text':
          if (n.revision?.kind === 'del') break;
          addText(n.text, n.style);
          break;
        case 'field':
          addText(n.fallbackText, n.style);
          break;
        case 'footnoteRef':
          addText(n.marker, { fontSizePt: defaultFont * 0.7 });
          break;
        case 'hyperlink':
          walk(n.children);
          break;
        case 'tab':
          used += TAB_PT;
          break;
        case 'break':
          if (n.breakType === 'line') newline();
          break;
        case 'image': {
          const w = n.widthPt ?? DEFAULT_IMAGE_PT;
          const h = n.heightPt ?? DEFAULT_IMAGE_PT;
          if (used > 0 && used + w > capacity()) newline();
          used += w;
          cur.image = Math.max(cur.image, h);
          break;
        }
        case 'math': {
          const isDisplay = n.display === 'block';
          if (isDisplay && (used > 0 || cur.image > 0)) newline();
          const font = cur.font > 0 ? cur.font : defaultFont;
          const fallback = n.fallbackText.trim();
          const estW = fallback.length > 0 ? textWidthPt(fallback, font, {}) : 0;
          const w = Math.max(MIN_MATH_WIDTH_PT, estW);
          const h = isDisplay ? Math.max(font * 2.2, 24) : font * 1.35;
          if (isDisplay) {
            cur.font = Math.max(cur.font, font);
            cur.image = Math.max(cur.image, h);
            used = capacity();
          } else {
            if (used > 0 && used + w > capacity()) newline();
            cur.font = Math.max(cur.font, font);
            cur.image = Math.max(cur.image, h);
            used += w;
          }
          break;
        }
        case 'ruby':
          walk(n.base);
          break;
        case 'chart': {
          const w = n.widthPt ?? DEFAULT_CHART_WIDTH_PT;
          const h = n.heightPt ?? DEFAULT_CHART_HEIGHT_PT;
          if (used > 0 && used + w > capacity()) newline();
          used += w;
          cur.image = Math.max(cur.image, h);
          break;
        }
        case 'bookmark':
          break;
      }
    }
  };
  walk(p.children);
  lines.push(cur);
  return lines.map((l) => lineHeightPt(p, l));
}

function equalColumns(count: number, availableWidthPt: number): number[] {
  const n = Math.max(1, count);
  return Array.from({ length: n }, () => availableWidthPt / n);
}

function rowHeight(row: TableRow, columnWidthsPt: readonly number[]): number {
  let height = row.heightPt ?? 0;
  let col = 0;
  for (const cell of row.cells) {
    const span = Math.max(1, cell.colSpan);
    let width = 0;
    for (let c = col; c < col + span; c++) width += columnWidthsPt[c] ?? DEFAULT_COLUMN_PT;
    col += span;
    const padL = cell.paddingPt?.left ?? CELL_PAD_X_PT;
    const padR = cell.paddingPt?.right ?? CELL_PAD_X_PT;
    const padT = cell.paddingPt?.top ?? CELL_PAD_Y_PT;
    const padB = cell.paddingPt?.bottom ?? CELL_PAD_Y_PT;
    const inner = Math.max(MIN_LINE_WIDTH_PT, width - padL - padR);
    let content = 0;
    for (const b of cell.blocks) content += blockHeight(b, inner);
    if (cell.blocks.length === 0) content = DEFAULT_FONT_PT * LINE_FACTOR;
    height = Math.max(height, content + padT + padB);
  }
  return row.cells.length === 0 ? Math.max(height, DEFAULT_FONT_PT * LINE_FACTOR) : height;
}

function tableHeight(table: TableBlock, availableWidthPt: number): number {
  const widths =
    table.columnWidthsPt.length > 0
      ? table.columnWidthsPt
      : equalColumns(Math.max(0, ...table.rows.map((r) => r.cells.length)), availableWidthPt);
  let h = 0;
  for (const r of table.rows) h += rowHeight(r, widths);
  return h;
}

function blockHeight(block: BlockNode, availableWidthPt: number): number {
  switch (block.kind) {
    case 'pageBreak':
      return 0;
    case 'table':
      return tableHeight(block, availableWidthPt);
    case 'paragraph': {
      const lines = layoutParagraph(block, availableWidthPt);
      let h = block.style.spaceBeforePt ?? 0;
      for (const l of lines) h += l;
      return h + (block.style.spaceAfterPt ?? 0);
    }
  }
}

/**
 * Deterministic, DOM-free typographic estimator. Identical output in Node, Workers and the
 * browser, with zero layout reads. Accuracy is "good enough for page breaks", not pixel exact.
 */
export function createHeuristicMeasureAdapter(): MeasureAdapter {
  return {
    measureBlockHeightPt: (block, availableWidthPt) => blockHeight(block, availableWidthPt),
    measureParagraphLineHeightsPt: (paragraph, availableWidthPt) =>
      layoutParagraph(paragraph, availableWidthPt),
    measureTableRowHeightPt: (row, columnWidthsPt) => rowHeight(row, columnWidthsPt),
  };
}
