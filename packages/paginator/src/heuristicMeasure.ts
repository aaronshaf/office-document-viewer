import {
  type BlockNode,
  type BorderEdge,
  type InlineNode,
  type ParagraphBlock,
  type ParagraphStyle,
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

/**
 * Minimal loaded-shaper surface. Matches `@office-document-viewer/wasm-shaper`'s
 * `WasmShaperModule` methods used for advance measurement — kept structural so this
 * module does not import the WASM package (0 KB startup until a caller passes a module).
 */
export interface HeuristicShaper {
  registerFont(bytes: Uint8Array, faceIndex?: number): number;
  unregisterFont(fontId: number): void;
  measureTextPt(fontId: number, fontSizePt: number, text: string, direction?: 'ltr' | 'rtl'): number;
  shapeText?(
    fontId: number,
    fontSizePt: number,
    text: string,
    direction?: 'ltr' | 'rtl' | 'auto',
  ): { readonly totalAdvancePt: number };
}

/** Optional advance-width override. Return `undefined` to use the heuristic table. */
export type ShaperAdvanceHook = (
  text: string,
  fontSizePt: number,
  style: RunStyle,
) => number | undefined;

export interface HeuristicMeasureOptions {
  readonly shaper?: HeuristicShaper;
  readonly fonts?: ReadonlyMap<string, Uint8Array> | Readonly<Record<string, Uint8Array>>;
  readonly measureAdvancePt?: ShaperAdvanceHook;
}

export interface HeuristicMeasureAdapter extends MeasureAdapter {
  dispose(): void;
}

let globalShaperHook: ShaperAdvanceHook | undefined;

/** Registers (or clears) a process-wide shaper hook used when no per-adapter hook is set. */
export function setShaperMeasureHook(hook: ShaperAdvanceHook | null | undefined): void {
  globalShaperHook = hook ?? undefined;
}

function normalizeFamilyName(family: string): string {
  return family.trim().replace(/^['"]+|['"]+$/g, '').toLowerCase();
}

function isComplexScriptText(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x0590 && cp <= 0x08ff) return true;
    if (cp >= 0x0900 && cp <= 0x0d7f) return true;
    if (cp >= 0x0e00 && cp <= 0x0e7f) return true;
    if (cp >= 0xfb1d && cp <= 0xfdff) return true;
    if (cp >= 0xfe70 && cp <= 0xfefc) return true;
    if (cp >= 0x2e80) return true;
  }
  return false;
}

function isRtlText(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x0590 && cp <= 0x08ff) return true;
    if (cp >= 0xfb1d && cp <= 0xfdff) return true;
    if (cp >= 0xfe70 && cp <= 0xfefc) return true;
  }
  return false;
}

function collectOptionFonts(
  fonts: HeuristicMeasureOptions['fonts'],
): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  if (fonts === undefined) return out;
  const add = (family: string, bytes: Uint8Array): void => {
    const key = family.trim();
    if (key.length === 0 || bytes.byteLength === 0 || out.has(key)) return;
    out.set(key, bytes);
  };
  if (fonts instanceof Map) {
    for (const [family, bytes] of fonts) add(family, bytes);
  } else {
    for (const [family, bytes] of Object.entries(fonts)) add(family, bytes);
  }
  return out;
}

function buildShaperAdvanceHook(
  shaper: HeuristicShaper,
  fonts: Map<string, Uint8Array>,
  fontIds: number[],
): ShaperAdvanceHook {
  const familyToId = new Map<string, number>();
  const register = (family: string, bytes: Uint8Array): number | undefined => {
    const norm = normalizeFamilyName(family);
    const hit = familyToId.get(norm);
    if (hit !== undefined) return hit;
    try {
      const id = shaper.registerFont(bytes);
      fontIds.push(id);
      familyToId.set(norm, id);
      familyToId.set(family.trim().toLowerCase(), id);
      return id;
    } catch {
      return undefined;
    }
  };
  for (const [family, bytes] of fonts) register(family, bytes);

  return (text, fontSizePt, style) => {
    if (text.length === 0 || !(fontSizePt > 0)) return 0;
    const family = style.fontFamily;
    let fontId: number | undefined;
    if (family !== undefined) fontId = familyToId.get(normalizeFamilyName(family));
    if (fontId === undefined) {
      if (!isComplexScriptText(text) || familyToId.size === 0) return undefined;
      fontId = familyToId.values().next().value;
    }
    if (fontId === undefined) return undefined;
    const direction = style.direction ?? (isRtlText(text) ? 'rtl' : 'ltr');
    try {
      if (shaper.shapeText !== undefined) {
        return shaper.shapeText(fontId, fontSizePt, text, direction).totalAdvancePt;
      }
      return shaper.measureTextPt(fontId, fontSizePt, text, direction);
    } catch {
      return undefined;
    }
  };
}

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

function heuristicEmWidth(text: string, fontPt: number, style: RunStyle): number {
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
  return em * fontPt;
}

function textWidthPt(
  text: string,
  fontPt: number,
  style: RunStyle,
  advance?: ShaperAdvanceHook,
): number {
  const hook = advance ?? globalShaperHook;
  let raw: number | undefined;
  if (hook !== undefined) {
    try {
      raw = hook(text, fontPt, style);
    } catch {
      raw = undefined;
    }
  }
  const base =
    raw !== undefined && Number.isFinite(raw) && raw >= 0 ? raw : heuristicEmWidth(text, fontPt, style);
  const spacing = style.letterSpacingPt ?? 0;
  const scale = style.textScalePct !== undefined && style.textScalePct > 0 ? style.textScalePct / 100 : 1;
  // §17.3.2.35 `w:spacing`: n characters contribute n * spacing to the run advance.
  return (base + spacing * text.length) * scale;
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

interface ParagraphLayout {
  readonly heights: number[];
  /** Plain-text start offset of each wrapped line, plus total length as the last entry. */
  readonly wrapOffsets: number[];
}

function layoutParagraphLayout(
  p: ParagraphBlock,
  availableWidthPt: number,
  noWrap = false,
  ctx?: LineHeightContext,
  advance?: ShaperAdvanceHook,
): ParagraphLayout {
  const style = p.style;
  const indentLeft = style.indentLeftPt ?? 0;
  const indentRight = style.indentRightPt ?? 0;
  // ECMA-376 Part 1 §17.3.1.38: a right-aligned tab (TOC / table-of-figures page column)
  // reserves the remainder of the line, so title text wraps before that stop — not at the
  // content-box edge.
  const rightTabPt = style.tabStops
    ?.filter((t) => t.alignment === 'right')
    .reduce((max, t) => Math.max(max, t.positionPt), 0);
  // Only inset the wrap edge when the right tab sits in the right half of the content box
  // (e.g. a TOC/table-of-figures page-number column) and clearly inside the right margin.
  // Left-margin right-aligned stops (such as list-bullet stops at 5–36pt) are marker slots,
  // not right wrap limits.
  const contentRight = availableWidthPt - indentRight;
  const contentMid = indentLeft + Math.max(0, contentRight - indentLeft) * 0.5;
  const wrapRight =
    rightTabPt !== undefined && rightTabPt > contentMid && contentRight - rightTabPt > 12
      ? rightTabPt
      : contentRight;
  const base = Math.max(MIN_LINE_WIDTH_PT, wrapRight - indentLeft);
  const firstIndent = style.firstLineIndentPt ?? 0;
  const floats = noWrap
    ? { nodes: new Set<InlineNode>(), widthPt: 0, heightPt: 0 }
    : collectFloatingWraps(p.children, base);

  const lines: Line[] = [];
  let accHeight = 0;
  let cur: Line = { font: 0, image: 0 };
  let used = 0;
  let plainPos = 0;
  const wrapOffsets: number[] = [0];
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
    wrapOffsets.push(plainPos);
    cur = { font: 0, image: 0 };
    used = 0;
  };
  const defaultFont = resolveParagraphDefaultFontPt(p, ctx);
  const widthOf = (text: string, font: number, runStyle: RunStyle): number =>
    textWidthPt(text, font, runStyle, advance);

  const addText = (text: string, runStyle: RunStyle): void => {
    const font = runStyle.fontSizePt ?? defaultFont;
    if (noWrap) {
      bumpFont(font, runStyle);
      used += widthOf(text, font, runStyle);
      plainPos += text.length;
      return;
    }
    for (const token of text.split(/(\s+)/)) {
      if (token === '') continue;
      const isSpace = /^\s+$/.test(token);
      if (isSpace && used === 0) {
        plainPos += token.length;
        continue;
      }
      const fullW = widthOf(token, font, runStyle);
      let w = fullW;
      bumpFont(font, runStyle);
      if (!isSpace && used > 0 && used + w > capacity()) newline();
      bumpFont(font, runStyle);
      // Overlong word: spill over as many full lines as needed.
      let tokenOff = 0;
      while (!isSpace && w > capacity()) {
        const cap = capacity();
        const take =
          fullW > 0
            ? Math.max(1, Math.min(token.length - tokenOff - 1, Math.round((cap / fullW) * token.length)))
            : 1;
        tokenOff += take;
        plainPos += take;
        w -= cap;
        newline();
        bumpFont(font, runStyle);
      }
      used += w;
      plainPos += token.length - tokenOff;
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
          const estW = fallback.length > 0 ? widthOf(fallback, font, {}) : 0;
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
  return { heights, wrapOffsets: [...wrapOffsets, plainPos] };
}

function layoutParagraph(
  p: ParagraphBlock,
  availableWidthPt: number,
  noWrap = false,
  ctx?: LineHeightContext,
  advance?: ShaperAdvanceHook,
): number[] {
  return layoutParagraphLayout(p, availableWidthPt, noWrap, ctx, advance).heights;
}

function plainTextOf(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const n of nodes) {
    switch (n.kind) {
      case 'text':
        out += n.text;
        break;
      case 'field':
        out += n.fallbackText;
        break;
      case 'footnoteRef':
        out += n.marker;
        break;
      case 'hyperlink':
        out += plainTextOf(n.children);
        break;
      default:
        break;
    }
  }
  return out;
}

function walkPlainLen(node: InlineNode): number {
  switch (node.kind) {
    case 'text':
      return node.text.length;
    case 'field':
      return node.fallbackText.length;
    case 'footnoteRef':
      return node.marker.length;
    case 'hyperlink':
      return plainTextOf(node.children).length;
    default:
      return 0;
  }
}

function splitInlinesAtOffset(
  nodes: readonly InlineNode[],
  offset: number,
): [readonly InlineNode[], readonly InlineNode[]] | null {
  if (offset <= 0) return null;
  const left: InlineNode[] = [];
  const right: InlineNode[] = [];
  let pos = 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (pos >= offset) {
      right.push(node);
      continue;
    }
    const len = walkPlainLen(node);
    if (len === 0) {
      left.push(node);
      continue;
    }
    const end = pos + len;
    if (offset >= end) {
      left.push(node);
      pos = end;
      continue;
    }
    const rel = offset - pos;
    if (node.kind === 'text') {
      if (rel <= 0 || rel >= node.text.length) return null;
      left.push({ ...node, text: node.text.slice(0, rel) });
      right.push({ ...node, text: node.text.slice(rel) });
    } else if (node.kind === 'field') {
      if (rel <= 0 || rel >= node.fallbackText.length) return null;
      left.push({ ...node, fallbackText: node.fallbackText.slice(0, rel) });
      right.push({ ...node, fallbackText: node.fallbackText.slice(rel) });
    } else if (node.kind === 'hyperlink') {
      const parts = splitInlinesAtOffset(node.children, rel);
      if (parts === null) return null;
      left.push({ ...node, children: parts[0] });
      right.push({ ...node, children: parts[1] });
    } else {
      return null;
    }
    for (let j = i + 1; j < nodes.length; j++) right.push(nodes[j]!);
    break;
  }
  if (plainTextOf(left).length === 0 || plainTextOf(right).length === 0) return null;
  if (plainTextOf(left) + plainTextOf(right) !== plainTextOf(nodes)) return null;
  return [left, right];
}

function firstFragmentStyle(style: ParagraphStyle): ParagraphStyle {
  const { spaceAfterPt: _a, ...rest } = style;
  return rest;
}

function continuationStyle(style: ParagraphStyle): ParagraphStyle {
  const { spaceBeforePt: _b, firstLineIndentPt: _f, ...rest } = style;
  return rest;
}

/**
 * Splits a paragraph at a measured wrap offset (plain-text index) instead of a
 * proportional character guess. Returns `null` when the cut is not a safe inline boundary.
 */
export function splitParagraphAtPlainOffset(
  paragraph: ParagraphBlock,
  offset: number,
): [ParagraphBlock, ParagraphBlock] | null {
  const parts = splitInlinesAtOffset(paragraph.children, offset);
  if (parts === null) return null;
  const [leftChildren, rightChildren] = parts;
  const { id, headingLevel, list, style, pagination, styleId, kind } = paragraph;
  const first: ParagraphBlock = {
    kind,
    style: firstFragmentStyle(style),
    pagination,
    children: [...leftChildren],
    ...(styleId !== undefined ? { styleId } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(headingLevel !== undefined ? { headingLevel } : {}),
    ...(list !== undefined ? { list } : {}),
  };
  const cont: ParagraphBlock = {
    kind,
    style: continuationStyle(style),
    pagination,
    children: [...rightChildren],
    ...(styleId !== undefined ? { styleId } : {}),
  };
  return [first, cont];
}

function paragraphBorderExtraPt(p: ParagraphBlock): number {
  const edge = (e: BorderEdge | undefined): number => {
    if (e === undefined || e.style === 'none') return 0;
    return Math.max(0, e.widthPt) + Math.max(0, e.spacePt ?? 0);
  };
  return edge(p.style.borders?.top) + edge(p.style.borders?.bottom) + edge(p.style.borderBetween);
}

function formatOf(ctx?: LineHeightContext): string | undefined {
  return ctx?.documentFormat;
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

function rowHeight(
  row: TableRow,
  columnWidthsPt: readonly number[],
  ctx?: LineHeightContext,
  advance?: ShaperAdvanceHook,
): number {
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
        // ECMA-376 §17.4.29: w:noWrap only hints autofit column sizing and is ignored in fixed
        // tables; once column widths are resolved (`inner`), overflowing cell text still wraps.
        let bh = blockHeight(b, inner, ctx, advance);
        if (b.kind === 'paragraph') {
          bh -= adjacentParagraphSpacingReductionPt(prevPara, b, formatOf(ctx));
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

function tableHeight(
  table: TableBlock,
  availableWidthPt: number,
  ctx?: LineHeightContext,
  advance?: ShaperAdvanceHook,
): number {
  const widths = resolveTableColumnWidths(table, availableWidthPt);
  let h = 0;
  for (const r of table.rows) h += rowHeight(r, widths, ctx, advance);
  return h;
}

/**
 * How much to subtract from the *next* paragraph's measured height so adjacent
 * `spaceAfter` / `spaceBefore` match ECMA-376 §17.3.1.33 / ODF `fo:margin-*` / CSS
 * margin collapsing (`max`, not sum). Same-style `contextualSpacing` suppresses both.
 */
export function adjacentParagraphSpacingReductionPt(
  prev: ParagraphBlock | null,
  next: ParagraphBlock,
  _format?: string,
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

function blockHeight(
  block: BlockNode,
  availableWidthPt: number,
  ctx?: LineHeightContext,
  advance?: ShaperAdvanceHook,
): number {
  switch (block.kind) {
    case 'pageBreak':
      return 0;
    case 'table':
      return tableHeight(block, availableWidthPt, ctx, advance);
    case 'paragraph': {
      const lines =
        block.children.length === 0
          ? [measureEmptyParagraphHeightPt(block, ctx)]
          : layoutParagraph(block, availableWidthPt, false, ctx, advance);
      let h = (block.style.spaceBeforePt ?? 0) + paragraphBorderExtraPt(block);
      for (const l of lines) h += l;
      return h + (block.style.spaceAfterPt ?? 0);
    }
  }
}

/**
 * Deterministic, DOM-free typographic estimator. Identical output in Node, Workers and the
 * browser, with zero layout reads. Accuracy is "good enough for page breaks", not pixel exact.
 *
 * Passing a loaded `shaper` + font bytes enables HarfBuzz/RustyBuzz advances for complex
 * scripts and embedded faces. With no options this stays synchronous and does not load WASM.
 */
export function createHeuristicMeasureAdapter(
  options?: HeuristicMeasureOptions,
): HeuristicMeasureAdapter {
  const fontIds: number[] = [];
  const shaper = options?.shaper;
  const localHook =
    options?.measureAdvancePt ??
    (shaper !== undefined
      ? buildShaperAdvanceHook(shaper, collectOptionFonts(options?.fonts), fontIds)
      : undefined);

  return {
    measureBlockHeightPt: (block, availableWidthPt, ctx) =>
      blockHeight(block, availableWidthPt, ctx, localHook),
    measureParagraphLineHeightsPt: (paragraph, availableWidthPt, ctx) =>
      layoutParagraph(paragraph, availableWidthPt, false, ctx, localHook),
    measureTableRowHeightPt: (row, columnWidthsPt, ctx) =>
      rowHeight(row, columnWidthsPt, ctx, localHook),
    measureParagraphWrapOffsets: (paragraph, availableWidthPt, ctx) =>
      layoutParagraphLayout(paragraph, availableWidthPt, false, ctx, localHook).wrapOffsets,
    dispose: () => {
      if (shaper === undefined) return;
      for (const id of fontIds) {
        try {
          shaper.unregisterFont(id);
        } catch {
          /* already freed */
        }
      }
      fontIds.length = 0;
    },
  };
}
