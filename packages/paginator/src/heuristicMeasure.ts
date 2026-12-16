import {
  type BlockNode,
  type InlineNode,
  type ParagraphBlock,
  type RunStyle,
  type TableBlock,
  type TableRow,
} from '@office-document-viewer/core';
import type { LineHeightContext, MeasureAdapter } from './types.js';
import {
  applySuppressTopAutoLeadingToHeights,
  defaultNaturalLineHeightPt,
  lineHeightPt,
  resolveBaseFontSizePt,
  resolveParagraphDefaultFontPt,
  type MeasureLine,
} from './measure.js';

export {
  applySuppressTopAutoLeadingToHeights,
  defaultNaturalLineHeightPt,
  lineHeightPt,
} from './measure.js';

const MIN_LINE_WIDTH_PT = 12;
const DEFAULT_IMAGE_PT = 72;
const MIN_MATH_WIDTH_PT = 36;
const DEFAULT_CHART_WIDTH_PT = 320;
const DEFAULT_CHART_HEIGHT_PT = 220;
const TAB_PT = 36;
const CELL_PAD_X_PT = 5.4;
const CELL_PAD_Y_PT = 2;
const DEFAULT_COLUMN_PT = 100;
const NARROW = new Set("iljtfI.,;:'|!()[]-/");
const WIDE = new Set('mwMW@%');

type FontClass = 'serif' | 'sans' | 'mono';

function classifyFont(fontFamily: string | undefined): FontClass {
  if (fontFamily === undefined) return 'sans';
  if (/mono|courier|consolas|menlo/i.test(fontFamily)) return 'mono';
  if (
    /times|garamond|georgia|cambria|century|palatino|baskerville|serif|nimbusrom|stix|crimson|pagella/i.test(
      fontFamily,
    )
  ) {
    return 'serif';
  }
  return 'sans';
}

function charEm(ch: string, bold: boolean, fontClass: FontClass): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0xff61 && code <= 0xffdc) return 0.5;
  if (code >= 0x2e80) return 1;
  if (fontClass === 'mono') return 0.6;
  let em: number;
  if (fontClass === 'serif') {
    em = 0.44;
    if (ch === ' ') em = 0.25;
    else if (NARROW.has(ch)) em = 0.27;
    else if (WIDE.has(ch)) em = 0.78;
    else if (ch >= 'A' && ch <= 'Z') em = 0.62;
    else if (ch >= '0' && ch <= '9') em = 0.5;
    return bold ? em * 1.05 : em;
  }
  em = 0.48;
  if (ch === ' ') em = 0.28;
  else if (NARROW.has(ch)) em = 0.29;
  else if (WIDE.has(ch)) em = 0.82;
  else if (ch >= 'A' && ch <= 'Z') em = 0.64;
  else if (ch >= '0' && ch <= '9') em = 0.52;
  return bold ? em * 1.06 : em;
}

function textWidthPt(text: string, fontPt: number, style: RunStyle): number {
  const bold = style.bold === true;
  const fontClass = classifyFont(style.fontFamily);
  let em = 0;
  for (const ch of text) em += charEm(ch, bold, fontClass);
  // ECMA-376 Part 1 §17.3.2.40 `w:caps` / `w:smallCaps`: when the IR still stores lowercase
  // source characters, the displayed glyphs are wider than `charEm` for those letters.
  // Already-uppercase source is measured with the capital advances above — do not restack.
  if (/[a-z]/.test(text)) {
    if (style.textTransform === 'uppercase') em *= 1.22;
    else if (style.textTransform === 'small-caps') em *= 1.08;
  }
  const spacing = style.letterSpacingPt ?? 0;
  const scale = style.textScalePct !== undefined && style.textScalePct > 0 ? style.textScalePct / 100 : 1;
  // §17.3.2.35 `w:spacing`: n characters contribute n * spacing to the run advance.
  return (em * fontPt + spacing * text.length) * scale;
}

type Line = MeasureLine;

interface FloatReservation {
  readonly nodes: ReadonlySet<InlineNode>;
  readonly widthPt: number;
  readonly heightPt: number;
}

function collectFloatingWraps(nodes: readonly InlineNode[], baseWidthPt: number): FloatReservation {
  const floatNodes = new Set<InlineNode>();
  let widthPt = 0;
  let heightPt = 0;
  const scan = (list: readonly InlineNode[]): void => {
    for (const n of list) {
      if (n.kind === 'image' && (n.layout?.wrap === 'square' || n.layout?.wrap === 'tight')) {
        const w = n.widthPt ?? DEFAULT_IMAGE_PT;
        const h = n.heightPt ?? DEFAULT_IMAGE_PT;
        if (w < 0.7 * baseWidthPt) {
          floatNodes.add(n);
          widthPt += w;
          heightPt = Math.max(heightPt, h);
        }
      } else if (n.kind === 'hyperlink') {
        scan(n.children);
      }
    }
  };
  scan(nodes);
  return {
    nodes: floatNodes,
    widthPt: Math.min(widthPt, Math.max(0, baseWidthPt - MIN_LINE_WIDTH_PT)),
    heightPt,
  };
}

function layoutParagraph(
  p: ParagraphBlock,
  availableWidthPt: number,
  noWrap = false,
  ctx?: LineHeightContext,
): number[] {
  const style = p.style;
  const indentLeft = style.indentLeftPt ?? 0;
  const indentRight = style.indentRightPt ?? 0;
  // ECMA-376 Part 1 §17.3.1.38: a right-aligned tab (TOC / table-of-figures page column)
  // reserves the remainder of the line, so title text wraps before that stop — not at the
  // content-box edge.
  const rightTabPt = style.tabStops
    ?.filter((t) => t.alignment === 'right')
    .reduce((max, t) => Math.max(max, t.positionPt), 0);
  // Only inset the wrap edge when the right tab is clearly inside the content box. A stop
  // at the right margin (typical Writer TOC) is a page-number column, not a wrap limit.
  const wrapRight =
    rightTabPt !== undefined && rightTabPt > 0 && availableWidthPt - indentRight - rightTabPt > 12
      ? rightTabPt
      : availableWidthPt - indentRight;
  const base = Math.max(MIN_LINE_WIDTH_PT, wrapRight - indentLeft);
  const firstIndent = style.firstLineIndentPt ?? 0;
  const floats = noWrap
    ? { nodes: new Set<InlineNode>(), widthPt: 0, heightPt: 0 }
    : collectFloatingWraps(p.children, base);

  const lines: Line[] = [];
  let accHeight = 0;
  let cur: Line = { font: 0, image: 0 };
  let used = 0;
  const capacity = (): number => {
    const floatDed = accHeight < floats.heightPt ? floats.widthPt : 0;
    // Positive first-line indent shortens the first line; hanging (negative) lengthens it.
    const indentDed = lines.length === 0 ? firstIndent : 0;
    return Math.max(MIN_LINE_WIDTH_PT, base - floatDed - indentDed);
  };
  const bumpFont = (font: number, runStyle: RunStyle): void => {
    if (font >= cur.font) {
      cur.font = font;
      if (runStyle.fontFamily !== undefined) cur.fontFamily = runStyle.fontFamily;
    }
  };

  const newline = (): void => {
    accHeight += lineHeightPt(p, cur, ctx);
    lines.push(cur);
    cur = { font: 0, image: 0 };
    used = 0;
  };
  const defaultFont = resolveParagraphDefaultFontPt(p, ctx);

  const addText = (text: string, runStyle: RunStyle): void => {
    const font = runStyle.fontSizePt ?? defaultFont;
    if (noWrap) {
      bumpFont(font, runStyle);
      used += textWidthPt(text, font, runStyle);
      return;
    }
    for (const token of text.split(/(\s+)/)) {
      if (token === '') continue;
      const isSpace = /^\s+$/.test(token);
      if (isSpace && used === 0) continue;
      let w = textWidthPt(token, font, runStyle);
      bumpFont(font, runStyle);
      if (!isSpace && used > 0 && used + w > capacity()) newline();
      bumpFont(font, runStyle);
      // Overlong word: spill over as many full lines as needed.
      while (!isSpace && w > capacity()) {
        w -= capacity();
        newline();
        bumpFont(font, runStyle);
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
        case 'tab': {
          const stops = style.tabStops;
          if (stops !== undefined && stops.length > 0) {
            const lineLeft = indentLeft + (lines.length === 0 ? firstIndent : 0);
            const pos = lineLeft + used;
            const stop = stops.find(
              (s) => s.positionPt > pos + 0.5 && s.alignment !== 'right' && s.alignment !== 'decimal',
            );
            if (stop !== undefined) {
              used = Math.max(used, stop.positionPt - lineLeft);
              break;
            }
          }
          used += TAB_PT;
          break;
        }
        case 'break':
          if (n.breakType === 'line') newline();
          break;
        case 'image': {
          if (floats.nodes.has(n)) break;
          const w = n.widthPt ?? DEFAULT_IMAGE_PT;
          const h = n.heightPt ?? DEFAULT_IMAGE_PT;
          if (!noWrap && used > 0 && used + w > capacity()) newline();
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
            if (!noWrap && used > 0 && used + w > capacity()) newline();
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
          if (!noWrap && used > 0 && used + w > capacity()) newline();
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
  let heights = lines.map((l) => lineHeightPt(p, l, ctx));
  // ODF 1.4 §16.34 / ECMA-376 §17.9.10: a list/outline marker sits on the paragraph's first line,
  // so its resolved font size participates in line 1's box height (e.g. 96pt chapter labels).
  const markerPt = p.list?.markerStyle?.fontSizePt;
  if (markerPt !== undefined && markerPt > 0 && lines.length > 0 && lines[0]!.font < markerPt) {
    heights[0] = Math.max(
      heights[0]!,
      lineHeightPt(p, { ...lines[0]!, font: markerPt }, ctx),
    );
  }
  heights = [...applySuppressTopAutoLeadingToHeights(p, heights, ctx)];
  if (floats.heightPt > 0) {
    const totalTextH = heights.reduce((a, b) => a + b, 0);
    if (totalTextH < floats.heightPt) {
      heights[heights.length - 1]! += floats.heightPt - totalTextH;
    }
  }
  return heights;
}

function equalColumns(count: number, availableWidthPt: number): number[] {
  const n = Math.max(1, count);
  return Array.from({ length: n }, () => availableWidthPt / n);
}

/** Resolves effective column widths for a table, falling back to `widthPt`/`widthPct`/equal split. */
export function resolveTableColumnWidths(table: TableBlock, availableWidthPt: number): number[] {
  const maxCols = Math.max(
    1,
    ...table.rows.map((r) => r.cells.reduce((sum, c) => sum + Math.max(1, c.colSpan), 0)),
  );
  if (table.columnWidthsPt.length > 0) {
    if (table.columnWidthsPt.length >= maxCols) return [...table.columnWidthsPt];
    const sum = table.columnWidthsPt.reduce((a, b) => a + b, 0);
    const missing = maxCols - table.columnWidthsPt.length;
    const fill =
      availableWidthPt > sum
        ? (availableWidthPt - sum) / missing
        : sum / table.columnWidthsPt.length;
    return [...table.columnWidthsPt, ...Array.from({ length: missing }, () => Math.max(1, fill))];
  }
  const targetWidthPt =
    table.widthPt !== undefined && table.widthPt > 0
      ? Math.min(availableWidthPt, table.widthPt)
      : table.widthPct !== undefined && table.widthPct > 0
        ? availableWidthPt * (table.widthPct / 100)
        : availableWidthPt;
  const fullRow = table.rows.find(
    (r) => r.cells.length === maxCols && r.cells.every((c) => c.widthPt !== undefined && c.widthPt > 0),
  );
  if (fullRow !== undefined) {
    const raw = fullRow.cells.map((c) => c.widthPt!);
    const rawSum = raw.reduce((a, b) => a + b, 0);
    if (rawSum > 0) {
      const scale = rawSum > availableWidthPt ? availableWidthPt / rawSum : 1;
      return raw.map((w) => w * scale);
    }
  }
  return equalColumns(maxCols, Math.max(1, targetWidthPt));
}

function isHideMarkEmptyCell(cell: TableRow['cells'][number]): boolean {
  if (cell.hideMark !== true) return false;
  if (cell.blocks.length === 0) return true;
  if (cell.blocks.length !== 1) return false;
  const b = cell.blocks[0];
  if (b === undefined || b.kind !== 'paragraph') return false;
  if (b.children.length === 0) return true;
  return b.children.every((c) => c.kind === 'text' && c.text.length === 0);
}

function rowHeight(row: TableRow, columnWidthsPt: readonly number[], ctx?: LineHeightContext): number {
  if (row.heightRule === 'exact' && row.heightPt !== undefined && row.heightPt > 0) {
    return row.heightPt;
  }
  let height = row.heightRule === 'auto' ? 0 : (row.heightPt ?? 0);
  let col = 0;
  for (const cell of row.cells) {
    const span = Math.max(1, cell.colSpan);
    let width = 0;
    for (let c = col; c < col + span; c++) {
      width += columnWidthsPt[c] ?? cell.widthPt ?? DEFAULT_COLUMN_PT;
    }
    col += span;
    const padL = cell.paddingPt?.left ?? CELL_PAD_X_PT;
    const padR = cell.paddingPt?.right ?? CELL_PAD_X_PT;
    const padT = cell.paddingPt?.top ?? CELL_PAD_Y_PT;
    const padB = cell.paddingPt?.bottom ?? CELL_PAD_Y_PT;
    const inner = Math.max(MIN_LINE_WIDTH_PT, width - padL - padR);
    let content = 0;
    if (!isHideMarkEmptyCell(cell)) {
      let prevPara: ParagraphBlock | null = null;
      for (const b of cell.blocks) {
        let bh =
          b.kind === 'paragraph' && cell.noWrap === true
            ? (b.style.spaceBeforePt ?? 0) +
              layoutParagraph(b, inner, true, ctx).reduce((a, x) => a + x, 0) +
              (b.style.spaceAfterPt ?? 0)
            : blockHeight(b, inner, ctx);
        if (b.kind === 'paragraph') {
          bh -= adjacentParagraphSpacingReductionPt(prevPara, b);
          prevPara = b;
        } else {
          prevPara = null;
        }
        content += Math.max(0, bh);
      }
      if (cell.blocks.length === 0) content = defaultNaturalLineHeightPt(resolveBaseFontSizePt(ctx), undefined, ctx);
    }
    height = Math.max(height, content + padT + padB);
  }
  return row.cells.length === 0
    ? Math.max(height, defaultNaturalLineHeightPt(resolveBaseFontSizePt(ctx), undefined, ctx))
    : height;
}

function tableHeight(table: TableBlock, availableWidthPt: number, ctx?: LineHeightContext): number {
  const widths = resolveTableColumnWidths(table, availableWidthPt);
  let h = 0;
  for (const r of table.rows) h += rowHeight(r, widths, ctx);
  return h;
}

/**
 * How much to subtract from the *next* paragraph's measured height so adjacent
 * `spaceAfter` / `spaceBefore` match ECMA-376 §17.3.1.33 / ODF `fo:margin-*`
 * collapsing (`max`, not sum). Same-style `contextualSpacing` suppresses both.
 */
export function adjacentParagraphSpacingReductionPt(
  prev: ParagraphBlock | null,
  next: ParagraphBlock,
): number {
  const before = next.style.spaceBeforePt ?? 0;
  if (prev === null) return 0;
  const after = prev.style.spaceAfterPt ?? 0;
  const sameStyle = next.styleId !== undefined && next.styleId === prev.styleId;
  const contextual =
    sameStyle &&
    (next.style.contextualSpacing === true || prev.style.contextualSpacing === true);
  if (contextual) return after + before;
  return Math.min(after, before);
}

/**
 * `spaceBefore` is dropped only at the top of a *soft* wrap-continuation page
 * (ECMA-376 Part 1 §17.3.1.33). Section-start pages and `w:pageBreakBefore` keep it.
 */
export function topOfPageSpaceBeforeReductionPt(
  paragraph: ParagraphBlock,
  suppressTopSpaceBefore: boolean,
): number {
  if (!suppressTopSpaceBefore || paragraph.pagination.pageBreakBefore === true) return 0;
  return paragraph.style.spaceBeforePt ?? 0;
}

function measureEmptyParagraphHeightPt(p: ParagraphBlock, ctx?: LineHeightContext): number {
  const font = p.style.emptyLineFontSizePt ?? resolveParagraphDefaultFontPt(p, ctx);
  const line: Line = {
    font,
    image: 0,
    ...(p.style.emptyLineFontFamily !== undefined ? { fontFamily: p.style.emptyLineFontFamily } : {}),
  };
  return lineHeightPt(p, line, ctx);
}

function blockHeight(block: BlockNode, availableWidthPt: number, ctx?: LineHeightContext): number {
  switch (block.kind) {
    case 'pageBreak':
      return 0;
    case 'table':
      return tableHeight(block, availableWidthPt, ctx);
    case 'paragraph': {
      const lines =
        block.children.length === 0
          ? [measureEmptyParagraphHeightPt(block, ctx)]
          : layoutParagraph(block, availableWidthPt, false, ctx);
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
    measureBlockHeightPt: (block, availableWidthPt, ctx) => blockHeight(block, availableWidthPt, ctx),
    measureParagraphLineHeightsPt: (paragraph, availableWidthPt, ctx) =>
      layoutParagraph(paragraph, availableWidthPt, false, ctx),
    measureTableRowHeightPt: (row, columnWidthsPt, ctx) => rowHeight(row, columnWidthsPt, ctx),
  };
}
