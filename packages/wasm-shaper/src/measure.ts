/**
 * Paginator-compatible measurement that wraps on rustybuzz word advances.
 * Structurally matches `MeasureAdapter` in `packages/paginator/src/types.ts`.
 */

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

export type TextDirection = 'ltr' | 'rtl';

export interface RunStyle {
  readonly fontFamily?: string;
  readonly fontSizePt?: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly direction?: TextDirection;
  readonly textScalePct?: number;
  readonly letterSpacingPt?: number;
}

export interface ParagraphStyle {
  readonly spaceBeforePt?: number;
  readonly spaceAfterPt?: number;
  readonly lineHeight?: number;
  readonly lineHeightRule?: 'auto' | 'exact' | 'atLeast';
  readonly lineHeightPt?: number;
  readonly indentLeftPt?: number;
  readonly indentRightPt?: number;
  readonly firstLineIndentPt?: number;
  readonly direction?: TextDirection;
  readonly contextualSpacing?: boolean;
  readonly wordWrap?: boolean;
}

export interface LooseInline {
  readonly kind: string;
  readonly text?: string;
  readonly style?: RunStyle;
  readonly revision?: { readonly kind?: string };
  readonly children?: readonly LooseInline[];
  readonly fallbackText?: string;
  readonly marker?: string;
  readonly breakType?: string;
  readonly widthPt?: number;
  readonly heightPt?: number;
  readonly display?: string;
  readonly base?: readonly LooseInline[];
  readonly layout?: { readonly wrap?: string };
}

export interface LooseParagraph {
  readonly kind: 'paragraph';
  readonly style: ParagraphStyle;
  readonly styleId?: string;
  readonly headingLevel?: number;
  readonly children: readonly LooseInline[];
}

export interface LooseCell {
  readonly colSpan: number;
  readonly rowSpan?: number;
  readonly widthPt?: number;
  readonly paddingPt?: { readonly left?: number; readonly right?: number; readonly top?: number; readonly bottom?: number };
  readonly noWrap?: boolean;
  readonly hideMark?: boolean;
  readonly blocks: readonly LooseBlock[];
}

export interface LooseRow {
  readonly isHeader?: boolean;
  readonly cantSplit?: boolean;
  readonly heightPt?: number;
  readonly heightRule?: 'auto' | 'atLeast' | 'exact';
  readonly cells: readonly LooseCell[];
}

export interface LooseTable {
  readonly kind: 'table';
  readonly widthPt?: number;
  readonly widthPct?: number;
  readonly columnWidthsPt: readonly number[];
  readonly rows: readonly LooseRow[];
}

export type LooseBlock =
  | LooseParagraph
  | LooseTable
  | { readonly kind: 'pageBreak' }
  | { readonly kind: string };

export interface MeasureAdapter {
  measureBlockHeightPt(block: LooseBlock, availableWidthPt: number): number;
  measureParagraphLineHeightsPt(paragraph: LooseParagraph, availableWidthPt: number): readonly number[];
  measureTableRowHeightPt(row: LooseRow, columnWidthsPt: readonly number[]): number;
}

export interface FontMetricsPt {
  readonly ascenderPt: number;
  readonly descenderPt: number;
  readonly lineGapPt: number;
  readonly lineHeightPt: number;
}

export interface ShaperMeasure {
  fontMetricsPt(fontId: number, fontSizePt: number): FontMetricsPt;
  measureTextPt(fontId: number, fontSizePt: number, text: string, direction?: TextDirection): number;
}

export interface WasmShaperMeasureOptions {
  readonly defaultFontId: number;
  readonly fontMap?: Readonly<Record<string, number>>;
  readonly fallback?: (text: string, fontSizePt: number) => number;
}

interface Line {
  font: number;
  fontId: number;
  image: number;
}

function paragraphDefaultFont(paragraph: LooseParagraph): number {
  const level = paragraph.headingLevel;
  const scale = level !== undefined ? (HEADING_SCALE[level - 1] ?? 1) : 1;
  return DEFAULT_FONT_PT * scale;
}

function normalizeFontFamily(family: string): string {
  const trimmed = family.trim();
  if (trimmed === '') return '';
  const primary = trimmed.split(',')[0]?.trim() ?? trimmed;
  return primary.replace(/^['"]+|['"]+$/g, '').trim().toLowerCase();
}

function resolveFontId(style: RunStyle | undefined, options: WasmShaperMeasureOptions): number {
  const family = style?.fontFamily;
  if (family !== undefined && options.fontMap !== undefined) {
    const fontMap = options.fontMap;
    const norm = normalizeFontFamily(family);
    if (norm !== '') {
      const weight = style?.bold === true ? 700 : 400;
      const fontStyle = style?.italic === true ? 'italic' : 'normal';
      const variantId = fontMap[`${norm}|${weight}|${fontStyle}`];
      if (variantId !== undefined) return variantId;
      if (weight !== 400 || fontStyle !== 'normal') {
        const regularId = fontMap[`${norm}|400|normal`];
        if (regularId !== undefined) return regularId;
      }
      const plainNormId = fontMap[norm];
      if (plainNormId !== undefined) return plainNormId;
    }
    const mapped = fontMap[family];
    if (mapped !== undefined) return mapped;
  }
  return options.defaultFontId;
}

function resolveDirection(paragraph: LooseParagraph, style: RunStyle | undefined): TextDirection {
  return style?.direction ?? paragraph.style.direction ?? 'ltr';
}

function charCount(text: string): number {
  let count = 0;
  for (const _ch of text) count += 1;
  return count;
}

export function createWasmShaperMeasureAdapter(
  shaper: ShaperMeasure,
  options: WasmShaperMeasureOptions,
): MeasureAdapter {
  const widthCache = new Map<string, number>();
  const metricCache = new Map<string, number>();

  const naturalLinePt = (fontId: number, fontPt: number): number => {
    const key = `${fontId}\0${fontPt}`;
    const hit = metricCache.get(key);
    if (hit !== undefined) return hit;
    let line = fontPt * LINE_FACTOR;
    try {
      const metrics = shaper.fontMetricsPt(fontId, fontPt);
      if (metrics.lineHeightPt > 0) line = metrics.lineHeightPt;
    } catch {
      line = fontPt * LINE_FACTOR;
    }
    metricCache.set(key, line);
    return line;
  };

  const textWidthPt = (
    fontId: number,
    fontPt: number,
    text: string,
    direction: TextDirection,
    style: RunStyle,
  ): number => {
    if (text.length === 0 || !(fontPt > 0)) return 0;
    const scale = style.textScalePct ?? 100;
    const spacing = style.letterSpacingPt ?? 0;
    const key = `${fontId}\0${fontPt}\0${direction}\0${scale}\0${spacing}\0${text}`;
    const hit = widthCache.get(key);
    if (hit !== undefined) return hit;
    let width: number;
    try {
      width = shaper.measureTextPt(fontId, fontPt, text, direction);
    } catch {
      width = options.fallback?.(text, fontPt) ?? text.length * fontPt * 0.5;
    }
    if (scale !== 100) width *= scale / 100;
    const chars = charCount(text);
    if (spacing !== 0 && chars > 1) width += spacing * (chars - 1);
    widthCache.set(key, width);
    return width;
  };

    const lineHeightPt = (paragraph: LooseParagraph, line: Line): number => {
    const font = line.font > 0 ? line.font : paragraphDefaultFont(paragraph);
    const fontId = line.font > 0 ? line.fontId : options.defaultFontId;
    const natural = naturalLinePt(fontId, font);
    const factor = natural > 0 && font > 0 ? natural / font : LINE_FACTOR;
    const rule = paragraph.style.lineHeightRule ?? 'auto';
    const lh =
      rule === 'exact' || rule === 'atLeast'
        ? (paragraph.style.lineHeightPt ?? paragraph.style.lineHeight)
        : paragraph.style.lineHeight;
    let text: number;
    if (lh === undefined || !(lh > 0)) text = font * factor;
    else if (rule === 'exact') text = lh;
    else if (rule === 'atLeast') text = Math.max(lh, font * factor);
    else text = font * factor * lh;
    return Math.max(text, line.image);
  };

  const collectFloatingWraps = (
    nodes: readonly LooseInline[],
    baseWidthPt: number,
  ): { nodes: Set<LooseInline>; widthPt: number; heightPt: number } => {
    const floatNodes = new Set<LooseInline>();
    let widthPt = 0;
    let heightPt = 0;
    const scan = (list: readonly LooseInline[]): void => {
      for (const node of list) {
        if (node.kind === 'image' && (node.layout?.wrap === 'square' || node.layout?.wrap === 'tight')) {
          const w = node.widthPt ?? DEFAULT_IMAGE_PT;
          const h = node.heightPt ?? DEFAULT_IMAGE_PT;
          if (w < 0.7 * baseWidthPt) {
            floatNodes.add(node);
            widthPt += w;
            heightPt = Math.max(heightPt, h);
          }
        } else if (node.kind === 'hyperlink' && node.children !== undefined) {
          scan(node.children);
        }
      }
    };
    scan(nodes);
    return {
      nodes: floatNodes,
      widthPt: Math.min(widthPt, Math.max(0, baseWidthPt - MIN_LINE_WIDTH_PT)),
      heightPt,
    };
  };

  const layoutParagraph = (paragraph: LooseParagraph, availableWidthPt: number, noWrap = false): number[] => {
    const style = paragraph.style;
    const base = Math.max(
      MIN_LINE_WIDTH_PT,
      availableWidthPt - (style.indentLeftPt ?? 0) - (style.indentRightPt ?? 0),
    );
    const firstIndent = style.firstLineIndentPt ?? 0;
    const floats = noWrap
      ? { nodes: new Set<LooseInline>(), widthPt: 0, heightPt: 0 }
      : collectFloatingWraps(paragraph.children, base);
    const lines: Line[] = [];
    let accHeight = 0;
    let cur: Line = { font: 0, fontId: options.defaultFontId, image: 0 };
    let used = 0;
    const capacity = (): number => {
      const floatDed = accHeight < floats.heightPt ? floats.widthPt : 0;
      return Math.max(MIN_LINE_WIDTH_PT, base - floatDed + (lines.length === 0 ? firstIndent : 0));
    };
    const newline = (): void => {
      accHeight += lineHeightPt(paragraph, cur);
      lines.push(cur);
      cur = { font: 0, fontId: options.defaultFontId, image: 0 };
      used = 0;
    };
    const defaultFont = paragraphDefaultFont(paragraph);

    const addText = (text: string, runStyle: RunStyle): void => {
      const font = runStyle.fontSizePt ?? defaultFont;
      const fontId = resolveFontId(runStyle, options);
      const direction = resolveDirection(paragraph, runStyle);
      const bump = (): void => {
        if (font >= cur.font) {
          cur.font = font;
          cur.fontId = fontId;
        }
      };
      if (noWrap) {
        bump();
        used += textWidthPt(fontId, font, text, direction, runStyle);
        return;
      }
      for (const token of text.split(/(\s+)/)) {
        if (token === '') continue;
        const isSpace = /^\s+$/.test(token);
        if (isSpace && used === 0) continue;
        let w = textWidthPt(fontId, font, token, direction, runStyle);
        bump();
        if (!isSpace && used > 0 && used + w > capacity()) newline();
        bump();
        while (!isSpace && w > capacity()) {
          w -= capacity();
          newline();
          bump();
        }
        used += w;
      }
    };

    const walk = (nodes: readonly LooseInline[]): void => {
      for (const node of nodes) {
        switch (node.kind) {
          case 'text':
            if (node.revision?.kind === 'del') break;
            addText(node.text ?? '', node.style ?? {});
            break;
          case 'field':
            addText(node.fallbackText ?? '', node.style ?? {});
            break;
          case 'footnoteRef':
            addText(node.marker ?? '', { fontSizePt: defaultFont * 0.7 });
            break;
          case 'hyperlink':
            if (node.children !== undefined) walk(node.children);
            break;
          case 'tab':
            used += TAB_PT;
            break;
          case 'break':
            if (node.breakType === 'line') newline();
            break;
          case 'image': {
            if (floats.nodes.has(node)) break;
            const w = node.widthPt ?? DEFAULT_IMAGE_PT;
            const h = node.heightPt ?? DEFAULT_IMAGE_PT;
            if (!noWrap && used > 0 && used + w > capacity()) newline();
            used += w;
            cur.image = Math.max(cur.image, h);
            break;
          }
          case 'math': {
            const isDisplay = node.display === 'block';
            if (isDisplay && (used > 0 || cur.image > 0)) newline();
            const font = cur.font > 0 ? cur.font : defaultFont;
            const fallback = (node.fallbackText ?? '').trim();
            const fontId = resolveFontId(node.style, options);
            const estW = fallback.length > 0 ? textWidthPt(fontId, font, fallback, resolveDirection(paragraph, node.style), node.style ?? {}) : 0;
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
            if (node.base !== undefined) walk(node.base);
            break;
          case 'chart': {
            const w = node.widthPt ?? DEFAULT_CHART_WIDTH_PT;
            const h = node.heightPt ?? DEFAULT_CHART_HEIGHT_PT;
            if (!noWrap && used > 0 && used + w > capacity()) newline();
            used += w;
            cur.image = Math.max(cur.image, h);
            break;
          }
          default:
            break;
        }
      }
    };

    walk(paragraph.children);
    lines.push(cur);
    const heights = lines.map((line) => lineHeightPt(paragraph, line));
    if (floats.heightPt > 0) {
      const totalTextH = heights.reduce((sum, height) => sum + height, 0);
      const last = heights[heights.length - 1];
      if (totalTextH < floats.heightPt && last !== undefined) {
        heights[heights.length - 1] = last + (floats.heightPt - totalTextH);
      }
    }
    return heights;
  };

  const equalColumns = (count: number, availableWidthPt: number): number[] => {
    const n = Math.max(1, count);
    return Array.from({ length: n }, () => availableWidthPt / n);
  };

  const resolveTableColumnWidths = (table: LooseTable, availableWidthPt: number): number[] => {
    const maxCols = Math.max(
      1,
      ...table.rows.map((row) => row.cells.reduce((sum, cell) => sum + Math.max(1, cell.colSpan), 0)),
    );
    if (table.columnWidthsPt.length > 0) {
      if (table.columnWidthsPt.length >= maxCols) return [...table.columnWidthsPt];
      const sum = table.columnWidthsPt.reduce((a, b) => a + b, 0);
      const missing = maxCols - table.columnWidthsPt.length;
      const fill =
        availableWidthPt > sum ? (availableWidthPt - sum) / missing : sum / table.columnWidthsPt.length;
      return [...table.columnWidthsPt, ...Array.from({ length: missing }, () => Math.max(1, fill))];
    }
    const targetWidthPt =
      table.widthPt !== undefined && table.widthPt > 0
        ? Math.min(availableWidthPt, table.widthPt)
        : table.widthPct !== undefined && table.widthPct > 0
          ? availableWidthPt * (table.widthPct / 100)
          : availableWidthPt;
    const fullRow = table.rows.find(
      (row) =>
        row.cells.length === maxCols && row.cells.every((cell) => cell.widthPt !== undefined && cell.widthPt > 0),
    );
    if (fullRow !== undefined) {
      const raw = fullRow.cells.map((cell) => cell.widthPt ?? 0);
      const rawSum = raw.reduce((a, b) => a + b, 0);
      if (rawSum > 0) {
        const scale = rawSum > availableWidthPt ? availableWidthPt / rawSum : 1;
        return raw.map((w) => w * scale);
      }
    }
    return equalColumns(maxCols, Math.max(1, targetWidthPt));
  };

  const isParagraph = (block: LooseBlock): block is LooseParagraph => block.kind === 'paragraph';
  const isTable = (block: LooseBlock): block is LooseTable =>
    block.kind === 'table' && 'rows' in block && 'columnWidthsPt' in block;

  const isHideMarkEmptyCell = (cell: LooseCell): boolean => {
    if (cell.hideMark !== true) return false;
    if (cell.blocks.length === 0) return true;
    if (cell.blocks.length !== 1) return false;
    const block = cell.blocks[0];
    if (block === undefined || !isParagraph(block)) return false;
    if (block.children.length === 0) return true;
    return block.children.every((child) => child.kind === 'text' && (child.text ?? '').length === 0);
  };

  const blockHeight = (block: LooseBlock, availableWidthPt: number, noWrap = false): number => {
    if (block.kind === 'pageBreak') return 0;
    if (isTable(block)) {
      const widths = resolveTableColumnWidths(block, availableWidthPt);
      let height = 0;
      for (const row of block.rows) height += rowHeight(row, widths);
      return height;
    }
    if (!isParagraph(block)) return 0;
    const lines = layoutParagraph(block, availableWidthPt, noWrap || block.style.wordWrap === false);
    let height = block.style.spaceBeforePt ?? 0;
    for (const line of lines) height += line;
    return height + (block.style.spaceAfterPt ?? 0);
  };

  const rowHeight = (row: LooseRow, columnWidthsPt: readonly number[]): number => {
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
        let prevPara: LooseParagraph | null = null;
        for (const block of cell.blocks) {
          let bh = blockHeight(block, inner, cell.noWrap === true);
          if (isParagraph(block)) {
            if (prevPara !== null) {
              if (
                block.style.contextualSpacing === true &&
                block.styleId !== undefined &&
                block.styleId === prevPara.styleId
              ) {
                bh -= (prevPara.style.spaceAfterPt ?? 0) + (block.style.spaceBeforePt ?? 0);
              } else {
                bh -= Math.min(prevPara.style.spaceAfterPt ?? 0, block.style.spaceBeforePt ?? 0);
              }
            }
            prevPara = block;
          } else {
            prevPara = null;
          }
          content += Math.max(0, bh);
        }
        if (cell.blocks.length === 0) content = DEFAULT_FONT_PT * LINE_FACTOR;
      }
      height = Math.max(height, content + padT + padB);
    }
    return row.cells.length === 0 ? Math.max(height, DEFAULT_FONT_PT * LINE_FACTOR) : height;
  };

  return {
    measureBlockHeightPt: (block, availableWidthPt) => blockHeight(block, availableWidthPt),
    measureParagraphLineHeightsPt: (paragraph, availableWidthPt) =>
      layoutParagraph(paragraph, availableWidthPt, paragraph.style.wordWrap === false),
    measureTableRowHeightPt: (row, columnWidthsPt) => rowHeight(row, columnWidthsPt),
  };
}
