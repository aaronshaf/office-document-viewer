/**
 * Ground-truth accessibility structures extracted from a flow document IR
 * (`docx` / `odt`). Headers, footers, and footnotes are kept out of body order
 * so a PDF that relocates notes to the page bottom cannot distort `R_body`.
 */
import type {
  BlockNode,
  FieldNode,
  FlowDocumentIR,
  HeaderFooterSet,
  InlineNode,
  ParagraphBlock,
  TableBlock,
} from '@office-document-viewer/core';

const LIGATURES: Readonly<Record<string, string>> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
};

/** CJK letters are 1-char tokens so 4-grams are 4-character phrases, not whole sentences. */
const WORD_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[^\s\p{P}\p{S}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
const TOC_DOT_LEADERS = /(?:\.\s*){4,}\d*$/;
const PAGE_SENTINEL = '<<<PAGE>>>';
const NUMBER_PATTERN = '(?:\\d+|[ivxlcdm]+)';
const LIST_MARKER_RE =
  /^\s*(?:[\u2022\u00B7\u25E6\u25AA\u2043*+\-–—]|\d+[.)]|[a-zA-Z][.)]|[ivxlcdmIVXLCDM]+[.)])\s+/;
const MONO_FONT =
  /courier|consolas|mono|typewriter|cmtt|cmsltt|sftt|liberation mono|nimbusmon|menlo|lucida console/i;

export type A11yBodyBlockKind = 'paragraph' | 'heading' | 'list' | 'table' | 'code';

export interface A11yBodyBlock {
  readonly kind: A11yBodyBlockKind;
  readonly text: string;
  /** Paragraph carries the word-processor `Title` style (not a heading in the benchmark's ground truth). */
  readonly isTitle?: boolean;
}

export interface A11yHeading {
  readonly text: string;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
}

export interface A11yListItem {
  readonly text: string;
  readonly ordered: boolean;
  readonly level: number;
  readonly listId: string;
}

export interface A11yTableCell {
  readonly row: number;
  readonly col: number;
  readonly text: string;
  readonly isHeader: boolean;
}

export interface A11yTableAdjacency {
  readonly a: string;
  readonly b: string;
  readonly dir: 'east' | 'south';
  readonly isHeaderA: boolean;
}

export interface A11yTable {
  readonly cells: readonly A11yTableCell[];
  readonly adjacencies: readonly A11yTableAdjacency[];
}

export interface A11yGroundTruth {
  readonly bodyBlocks: readonly A11yBodyBlock[];
  readonly body4Grams: ReadonlySet<string>;
  readonly headings: readonly A11yHeading[];
  readonly listItems: readonly A11yListItem[];
  readonly tables: readonly A11yTable[];
  readonly footnotes: readonly string[];
  readonly codeBlocks: readonly string[];
  readonly headerFooterTemplates: readonly RegExp[];
}

/** NFKC, ligature expansion, soft-hyphen / TOC-leader stripping, lowercase, whitespace collapse. */
export function normalizeA11yText(text: string): string {
  let s = text.normalize('NFKC');
  s = s.replace(/[\uFB00-\uFB04]/g, (ch) => LIGATURES[ch] ?? ch);
  s = s.replace(/\u00AD/g, '');
  s = s.replace(TOC_DOT_LEADERS, '');
  s = s.toLowerCase();
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

export function tokenizeA11yText(text: string): readonly string[] {
  return normalizeA11yText(text).match(WORD_RE) ?? [];
}

export function fourGramsFromText(text: string): Set<string> {
  const words = tokenizeA11yText(text);
  const grams = new Set<string>();
  for (let i = 0; i + 3 < words.length; i++) {
    grams.add(`${words[i]} ${words[i + 1]} ${words[i + 2]} ${words[i + 3]}`);
  }
  return grams;
}

/**
 * Body-preservation grams from one block: sliding 4-grams when the block has
 * ≥4 tokens; the exact token tuple when it has 2–3 tokens so short headings
 * and captions still participate.
 */
export function bodyGramsFromText(text: string): Set<string> {
  const words = tokenizeA11yText(text);
  if (words.length >= 4) return fourGramsFromText(text);
  if (words.length >= 2) return new Set([words.join(' ')]);
  return new Set();
}

export function unionBodyGrams(texts: readonly string[]): Set<string> {
  const grams = new Set<string>();
  for (const text of texts) {
    for (const gram of bodyGramsFromText(text)) grams.add(gram);
  }
  return grams;
}

export function stripListMarker(text: string, markerText?: string): string {
  let s = text;
  if (markerText !== undefined && markerText.trim() !== '') {
    const marker = markerText.trim();
    if (s.length >= marker.length && s.slice(0, marker.length).toLowerCase() === marker.toLowerCase()) {
      s = s.slice(marker.length);
    }
  }
  s = s.replace(LIST_MARKER_RE, '');
  return s.trim();
}

export function isMonoFontFamily(fontFamily: string | undefined): boolean {
  if (fontFamily === undefined || fontFamily === '') return false;
  return MONO_FONT.test(fontFamily);
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when every text-bearing run is a known monospace family. */
export function paragraphIsMonospace(block: ParagraphBlock): boolean {
  const families: string[] = [];
  const walk = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'text' && n.revision?.kind !== 'del') {
        if (n.style.fontFamily !== undefined) families.push(n.style.fontFamily);
      } else if (n.kind === 'hyperlink') walk(n.children);
      else if (n.kind === 'ruby') walk(n.base);
    }
  };
  walk(block.children);
  return families.length > 0 && families.every((f) => isMonoFontFamily(f));
}

function inlineText(nodes: readonly InlineNode[], opts: { readonly template: boolean }): string {
  let out = '';
  for (const n of nodes) {
    switch (n.kind) {
      case 'text':
        if (n.revision?.kind === 'del') break;
        out += n.text;
        break;
      case 'tab':
        out += ' ';
        break;
      case 'break':
        out += ' ';
        break;
      case 'hyperlink':
        out += inlineText(n.children, opts);
        break;
      case 'ruby':
        out += inlineText(n.base, opts);
        break;
      case 'field':
        out += fieldText(n, opts.template);
        break;
      case 'math':
        out += ` ${n.fallbackText} `;
        break;
      case 'chart':
        out += ` ${[n.title ?? '', ...n.categories, ...n.series.map((s) => s.name)].join(' ')} `;
        break;
      default:
        break;
    }
  }
  return out;
}

function fieldText(field: FieldNode, template: boolean): string {
  if (template && (field.fieldType === 'page' || field.fieldType === 'numpages')) {
    return ` ${PAGE_SENTINEL} `;
  }
  return field.fallbackText;
}

function blocksText(blocks: readonly BlockNode[], opts: { readonly template: boolean }): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'paragraph') parts.push(inlineText(block.children, opts));
    else if (block.kind === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) parts.push(blocksText(cell.blocks, opts));
      }
    }
  }
  return parts.join(' ');
}

function tableCells(table: TableBlock): A11yTableCell[] {
  const occupancy: boolean[][] = [];
  const cells: A11yTableCell[] = [];
  table.rows.forEach((row, r) => {
    occupancy[r] ??= [];
    let c = 0;
    for (const cell of row.cells) {
      const occRow = occupancy[r]!;
      while (occRow[c] === true) c += 1;
      const colSpan = Math.max(1, cell.colSpan);
      const rowSpan = Math.max(1, cell.rowSpan);
      const text = normalizeA11yText(blocksText(cell.blocks, { template: false }));
      cells.push({ row: r, col: c, text, isHeader: row.isHeader });
      for (let dr = 0; dr < rowSpan; dr++) {
        occupancy[r + dr] ??= [];
        const spanRow = occupancy[r + dr]!;
        for (let dc = 0; dc < colSpan; dc++) spanRow[c + dc] = true;
      }
      c += colSpan;
    }
  });
  return cells;
}

function nestedTables(table: TableBlock, out: TableBlock[]): void {
  for (const row of table.rows) {
    for (const cell of row.cells) {
      for (const block of cell.blocks) {
        if (block.kind === 'table') {
          out.push(block);
          nestedTables(block, out);
        }
      }
    }
  }
}

function tableAdjacencies(cells: readonly A11yTableCell[]): A11yTableAdjacency[] {
  const pairs: A11yTableAdjacency[] = [];
  const byRow = new Map<number, A11yTableCell[]>();
  const byCol = new Map<number, A11yTableCell[]>();
  for (const cell of cells) {
    const row = byRow.get(cell.row) ?? [];
    row.push(cell);
    byRow.set(cell.row, row);
    const col = byCol.get(cell.col) ?? [];
    col.push(cell);
    byCol.set(cell.col, col);
  }
  for (const row of byRow.values()) {
    row.sort((a, b) => a.col - b.col);
    for (let i = 0; i + 1 < row.length; i++) {
      const a = row[i]!;
      const b = row[i + 1]!;
      pairs.push({ a: a.text, b: b.text, dir: 'east', isHeaderA: a.isHeader });
    }
  }
  for (const col of byCol.values()) {
    col.sort((a, b) => a.row - b.row);
    for (let i = 0; i + 1 < col.length; i++) {
      const a = col[i]!;
      const b = col[i + 1]!;
      pairs.push({ a: a.text, b: b.text, dir: 'south', isHeaderA: a.isHeader });
    }
  }
  return pairs;
}

function compileTemplateSource(source: string): RegExp | undefined {
  const normalized = normalizeA11yText(source.replaceAll(PAGE_SENTINEL, ` ${PAGE_SENTINEL} `));
  if (normalized === '') return undefined;
  const parts = normalized.split(PAGE_SENTINEL.toLowerCase());
  const body = parts
    .map((part) => {
      const withNums = part.replace(/\d+/g, '\0NUM\0');
      return withNums
        .split('\0NUM\0')
        .map((chunk) => escapeRegExp(chunk).replace(/\\ /g, '\\s+'))
        .join(NUMBER_PATTERN);
    })
    .join(NUMBER_PATTERN);
  if (body === '') return undefined;
  return new RegExp(body);
}

function templatesFromSet(set: HeaderFooterSet | undefined, out: RegExp[]): void {
  if (set === undefined) return;
  for (const blocks of [set.defaultBlocks, set.firstBlocks, set.evenBlocks]) {
    if (blocks === undefined || blocks.length === 0) continue;
    const source = blocksText(blocks, { template: true });
    const re = compileTemplateSource(source);
    if (re !== undefined) out.push(re);
    // Multi-paragraph headers/footers render on separate PDF lines; emit per-block templates too.
    if (blocks.length > 1) {
      for (const block of blocks) {
        const lineSource = blocksText([block], { template: true });
        if (normalizeA11yText(lineSource).length < 4) continue;
        const lineRe = compileTemplateSource(lineSource);
        if (lineRe !== undefined) out.push(lineRe);
      }
    }
  }
}

function flushCode(buffer: string[], codeBlocks: string[], bodyBlocks: A11yBodyBlock[]): void {
  if (buffer.length === 0) return;
  const text = normalizeA11yText(buffer.join(' '));
  buffer.length = 0;
  if (text === '') return;
  codeBlocks.push(text);
  bodyBlocks.push({ kind: 'code', text });
}

function walkTopLevel(
  blocks: readonly BlockNode[],
  bodyBlocks: A11yBodyBlock[],
  headings: A11yHeading[],
  listItems: A11yListItem[],
  tables: A11yTable[],
  codeBlocks: string[],
): void {
  const codeBuffer: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'pageBreak') {
      flushCode(codeBuffer, codeBlocks, bodyBlocks);
      continue;
    }
    if (block.kind === 'table') {
      flushCode(codeBuffer, codeBlocks, bodyBlocks);
      const stack: TableBlock[] = [block];
      nestedTables(block, stack);
      for (const table of stack) {
        const cells = tableCells(table);
        const adjacencies = tableAdjacencies(cells);
        tables.push({ cells, adjacencies });
      }
      const text = normalizeA11yText(blocksText([block], { template: false }));
      if (text !== '') bodyBlocks.push({ kind: 'table', text });
      continue;
    }

    const para = block;
    if (para.headingLevel !== undefined) {
      flushCode(codeBuffer, codeBlocks, bodyBlocks);
      const text = normalizeA11yText(inlineText(para.children, { template: false }));
      if (text !== '') {
        headings.push({ text, level: para.headingLevel });
        bodyBlocks.push({ kind: 'heading', text });
      }
      continue;
    }
    if (para.list !== undefined) {
      flushCode(codeBuffer, codeBlocks, bodyBlocks);
      const raw = stripListMarker(inlineText(para.children, { template: false }), para.list.markerText);
      const text = normalizeA11yText(raw);
      if (text !== '') {
        listItems.push({
          text,
          ordered: para.list.ordered,
          level: para.list.level,
          listId: para.list.listId,
        });
        bodyBlocks.push({ kind: 'list', text });
      }
      continue;
    }
    if (paragraphIsMonospace(para)) {
      const text = inlineText(para.children, { template: false });
      if (normalizeA11yText(text) !== '') codeBuffer.push(text);
      continue;
    }
    flushCode(codeBuffer, codeBlocks, bodyBlocks);
    const text = normalizeA11yText(inlineText(para.children, { template: false }));
    if (text !== '') {
      bodyBlocks.push({
        kind: 'paragraph',
        text,
        ...(para.styleId !== undefined && /^title$/i.test(para.styleId) ? { isTitle: true } : {}),
      });
    }
  }
  flushCode(codeBuffer, codeBlocks, bodyBlocks);
}

/** Extracts the closed-loop accessibility ground truth from a parsed flow document. */
export function extractGroundTruth(ir: FlowDocumentIR): A11yGroundTruth {
  const bodyBlocks: A11yBodyBlock[] = [];
  const headings: A11yHeading[] = [];
  const listItems: A11yListItem[] = [];
  const tables: A11yTable[] = [];
  const codeBlocks: string[] = [];
  const headerFooterTemplates: RegExp[] = [];

  for (const section of ir.sections) {
    walkTopLevel(section.blocks, bodyBlocks, headings, listItems, tables, codeBlocks);
    templatesFromSet(section.header, headerFooterTemplates);
    templatesFromSet(section.footer, headerFooterTemplates);
  }

  const footnotes = Object.values(ir.footnotes)
    .map((note) => normalizeA11yText(blocksText(note.blocks, { template: false })))
    .filter((text) => text !== '');

  const body4Grams = unionBodyGrams(bodyBlocks.map((b) => b.text));

  return {
    bodyBlocks,
    body4Grams,
    headings,
    listItems,
    tables,
    footnotes,
    codeBlocks,
    headerFooterTemplates,
  };
}
