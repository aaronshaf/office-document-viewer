import type { Archive } from '../../archive/zip.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import type {
  BlockNode,
  InlineNode,
  ListItemMeta,
  ParagraphBlock,
  PdfImagePlacement,
  PdfOutlineItem,
  PdfTextSpan,
  TableBlock,
  TableCell,
  TableRow,
  TextRunNode,
} from '../../ir/types.js';
import { sanitizeHref } from '../../security/sanitize.js';
import { childElements, firstChild, getAttrLocal, type XmlElement } from '../../xml/parser.js';
import { buildBlocks } from '../pdf/textBlocks.js';
import { parseOxpsXmlPart, resolveOxpsUri } from './parts.js';

export interface OxpsNamedVisual {
  readonly spans: PdfTextSpan[];
  readonly images: PdfImagePlacement[];
  readonly altText?: string;
}

export interface OxpsTargetResolver {
  readonly pagePathToNumber: ReadonlyMap<string, number>;
  readonly linkTargets: ReadonlyMap<string, number>;
  readonly totalPages: number;
}

export interface ResolvedOxpsTarget {
  readonly targetPage?: number;
  readonly href?: string;
}

/**
 * Resolves an OXPS internal or external target URI (`OutlineTarget` or `FixedPage.NavigateUri`)
 * into a validated `targetPage` (1-based) and/or sanitized `href`.
 */
export function resolveOxpsTarget(
  rawTarget: string | undefined,
  basePartPath: string,
  archive: Archive,
  resolver: OxpsTargetResolver,
): ResolvedOxpsTarget | undefined {
  if (rawTarget === undefined) return undefined;
  const trimmed = rawTarget.trim();
  if (trimmed === '') return undefined;

  // External URI check first if it has an explicit scheme (e.g. https:, http:, mailto:, tel:, javascript:)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || /^[^#]*[\u0000-\u0020]/.test(trimmed) && trimmed.includes(':')) {
    const safe = sanitizeHref(trimmed);
    return safe === null ? undefined : { href: safe };
  }

  const hashIdx = trimmed.indexOf('#');
  const pathPart = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const frag = hashIdx === -1 ? '' : trimmed.slice(hashIdx + 1).trim();

  let targetPage: number | undefined;

  if (pathPart === '' && frag !== '') {
    // Pure `#N` (1-based sequence page) or `#Anchor`
    if (/^[1-9]\d*$/.test(frag)) {
      const pageNum = Number.parseInt(frag, 10);
      if (pageNum >= 1 && pageNum <= resolver.totalPages) {
        targetPage = pageNum;
      }
    }
    if (targetPage === undefined) {
      targetPage = resolver.linkTargets.get(`#${frag.toLowerCase()}`);
    }
    if (targetPage !== undefined) {
      return {
        targetPage,
        ...(!/^[1-9]\d*$/.test(frag) ? { href: `#${frag}` } : {}),
      };
    }
    return { href: `#${frag}` };
  }

  // Relative or package-rooted internal URI
  const resolvedPart = resolveOxpsUri(archive, basePartPath, trimmed);
  if (resolvedPart !== undefined) {
    const lowerPart = resolvedPart.toLowerCase();
    if (frag !== '') {
      targetPage =
        resolver.linkTargets.get(`${lowerPart}#${frag.toLowerCase()}`) ??
        resolver.linkTargets.get(`#${frag.toLowerCase()}`);
    }
    if (targetPage === undefined) {
      targetPage = resolver.pagePathToNumber.get(lowerPart);
    }
    if (targetPage === undefined && frag !== '' && /^[1-9]\d*$/.test(frag)) {
      const n = Number.parseInt(frag, 10);
      if (n >= 1 && n <= resolver.totalPages) targetPage = n;
    }
    if (targetPage !== undefined) {
      return {
        targetPage,
        ...(frag !== '' && !/^[1-9]\d*$/.test(frag) ? { href: `#${frag}` } : {}),
      };
    }
  }

  if (frag !== '') {
    const byFrag = resolver.linkTargets.get(`#${frag.toLowerCase()}`);
    if (byFrag !== undefined) return { targetPage: byFrag, href: `#${frag}` };
    return { href: `#${frag}` };
  }

  return undefined;
}

interface MutableOutline {
  title: string;
  targetPage?: number;
  href?: string;
  children: MutableOutline[];
}

function freezeOutline(item: MutableOutline): PdfOutlineItem {
  return {
    title: item.title,
    ...(item.targetPage !== undefined ? { targetPage: item.targetPage } : {}),
    ...(item.href !== undefined ? { href: item.href } : {}),
    children: item.children.map(freezeOutline),
  };
}

export interface ParsedDocumentStructure {
  readonly outlines: PdfOutlineItem[];
}

/**
 * Parses a `DocumentStructure` part (`<DocumentStructure.Outline><DocumentOutline>...`) into nested `PdfOutlineItem[]`.
 */
export function parseOxpsDocumentStructure(
  archive: Archive,
  docStructPath: string,
  resolver: OxpsTargetResolver,
  diagnostics: DiagnosticCollector,
): ParsedDocumentStructure {
  let root: XmlElement;
  try {
    root = parseOxpsXmlPart(archive, docStructPath);
  } catch (error) {
    diagnostics.warn(
      'INVALID_DOC_STRUCTURE',
      docStructPath,
      `DocumentStructure could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { outlines: [] };
  }

  const outlineContainer = firstChild(root, undefined, 'DocumentStructure.Outline');
  const docOutline =
    outlineContainer !== undefined
      ? firstChild(outlineContainer, undefined, 'DocumentOutline')
      : firstChild(root, undefined, 'DocumentOutline');

  if (docOutline === undefined) return { outlines: [] };

  const roots: MutableOutline[] = [];
  const stack: Array<{ level: number; item: MutableOutline }> = [];

  for (const entry of childElements(docOutline, undefined, 'OutlineEntry')) {
    const title = (getAttrLocal(entry, 'Description') ?? '').trim();
    if (title === '') continue;
    const rawLevel = Number.parseInt(getAttrLocal(entry, 'OutlineLevel') ?? '1', 10);
    const level = Number.isInteger(rawLevel) && rawLevel >= 1 ? rawLevel : 1;
    const target = resolveOxpsTarget(getAttrLocal(entry, 'OutlineTarget'), docStructPath, archive, resolver);

    const item: MutableOutline = {
      title,
      ...(target?.targetPage !== undefined ? { targetPage: target.targetPage } : {}),
      ...(target?.href !== undefined ? { href: target.href } : {}),
      children: [],
    };

    while (stack.length > 0 && (stack[stack.length - 1] as { level: number }).level >= level) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      roots.push(item);
    } else {
      parent.item.children.push(item);
    }
    stack.push({ level, item });
  }

  return { outlines: roots.map(freezeOutline) };
}

function spanToRun(span: PdfTextSpan, textOverride?: string): TextRunNode {
  return {
    kind: 'text',
    text: textOverride ?? span.text,
    style: {
      ...(span.fontFamily !== undefined ? { fontFamily: span.fontFamily } : {}),
      fontSizePt: span.fontSizePt,
      ...(span.bold === true ? { bold: true } : {}),
      ...(span.italic === true ? { italic: true } : {}),
      ...(span.color !== undefined && span.color !== '#000000' ? { color: span.color } : {}),
    },
  };
}

function collectNamedRefs(el: XmlElement, out: string[]): void {
  if (el.localName === 'NamedElement') {
    const ref = getAttrLocal(el, 'NameReference');
    if (ref !== undefined && ref !== '') out.push(ref);
    return;
  }
  for (const child of childElements(el)) {
    collectNamedRefs(child, out);
  }
}

function buildParagraphFromRefs(
  refs: readonly string[],
  namedVisuals: ReadonlyMap<string, OxpsNamedVisual>,
  options?: { readonly styleId?: string; readonly list?: ListItemMeta },
): ParagraphBlock | undefined {
  const children: InlineNode[] = [];
  for (const ref of refs) {
    const vis = namedVisuals.get(ref);
    if (vis === undefined) continue;
    for (let i = 0; i < vis.spans.length; i += 1) {
      const span = vis.spans[i] as PdfTextSpan;
      const last = children[children.length - 1];
      let prefix = '';
      if (last !== undefined && last.kind === 'text' && !last.text.endsWith(' ') && !span.text.startsWith(' ')) {
        prefix = ' ';
      }
      children.push(spanToRun(span, prefix + span.text));
    }
    if (vis.spans.length === 0 && vis.images.length > 0) {
      for (const img of vis.images) {
        children.push({
          kind: 'image',
          assetId: img.assetId,
          alt: img.alt ?? vis.altText ?? '',
          widthPt: img.widthPt,
          heightPt: img.heightPt,
        });
      }
    } else if (vis.spans.length === 0 && vis.altText !== undefined && vis.altText !== '') {
      children.push({ kind: 'text', text: vis.altText, style: {} });
    }
  }
  if (children.length === 0) return undefined;
  return {
    kind: 'paragraph',
    ...(options?.styleId !== undefined ? { styleId: options.styleId } : {}),
    ...(options?.list !== undefined ? { list: options.list } : {}),
    style: {},
    pagination: {},
    children,
  };
}

function parseStructureNode(
  node: XmlElement,
  namedVisuals: ReadonlyMap<string, OxpsNamedVisual>,
  fragmentStyleId: string | undefined,
  state: { listCounter: number },
  out: BlockNode[],
): void {
  const name = node.localName;

  if (name === 'SectionStructure') {
    for (const child of childElements(node)) {
      parseStructureNode(child, namedVisuals, fragmentStyleId, state, out);
    }
    return;
  }

  if (name === 'ParagraphStructure') {
    const refs: string[] = [];
    collectNamedRefs(node, refs);
    const para = buildParagraphFromRefs(refs, namedVisuals, {
      ...(fragmentStyleId !== undefined ? { styleId: fragmentStyleId } : {}),
    });
    if (para !== undefined) out.push(para);
    return;
  }

  if (name === 'FigureStructure') {
    const refs: string[] = [];
    collectNamedRefs(node, refs);
    const para = buildParagraphFromRefs(refs, namedVisuals, {
      ...(fragmentStyleId !== undefined ? { styleId: fragmentStyleId } : {}),
    });
    if (para !== undefined) out.push(para);
    return;
  }

  if (name === 'ListStructure') {
    state.listCounter += 1;
    const listId = `oxps-list-${state.listCounter}`;
    for (const itemEl of childElements(node, undefined, 'ListItemStructure')) {
      const marker = getAttrLocal(itemEl, 'Marker') ?? '•';
      const ordered = /^\d+[.)]?$/.test(marker.trim());
      const listMeta: ListItemMeta = {
        listId,
        level: 0,
        ordered,
        markerText: marker,
      };
      const itemChildren = childElements(itemEl);
      let emittedForItem = false;
      for (const ch of itemChildren) {
        if (ch.localName === 'ParagraphStructure') {
          const refs: string[] = [];
          collectNamedRefs(ch, refs);
          const para = buildParagraphFromRefs(refs, namedVisuals, {
            ...(!emittedForItem ? { list: listMeta } : {}),
            ...(fragmentStyleId !== undefined ? { styleId: fragmentStyleId } : {}),
          });
          if (para !== undefined) {
            out.push(para);
            emittedForItem = true;
          }
        }
      }
      if (!emittedForItem) {
        const refs: string[] = [];
        collectNamedRefs(itemEl, refs);
        const para = buildParagraphFromRefs(refs, namedVisuals, {
          list: listMeta,
          ...(fragmentStyleId !== undefined ? { styleId: fragmentStyleId } : {}),
        });
        if (para !== undefined) out.push(para);
      }
    }
    return;
  }

  if (name === 'TableStructure') {
    const rows: TableRow[] = [];
    const rowGroupContainers = childElements(node, undefined, 'TableRowGroupStructure');
    const rowContainers = rowGroupContainers.length > 0 ? rowGroupContainers : [node];
    let maxCols = 0;

    for (const group of rowContainers) {
      for (const rowEl of childElements(group, undefined, 'TableRowStructure')) {
        const cells: TableCell[] = [];
        let rowCols = 0;
        for (const cellEl of childElements(rowEl, undefined, 'TableCellStructure')) {
          const colSpanRaw = Number.parseInt(getAttrLocal(cellEl, 'ColumnSpan') ?? '1', 10);
          const rowSpanRaw = Number.parseInt(getAttrLocal(cellEl, 'RowSpan') ?? '1', 10);
          const colSpan = Number.isInteger(colSpanRaw) && colSpanRaw >= 1 ? colSpanRaw : 1;
          const rowSpan = Number.isInteger(rowSpanRaw) && rowSpanRaw >= 1 ? rowSpanRaw : 1;
          rowCols += colSpan;

          const cellBlocks: BlockNode[] = [];
          for (const child of childElements(cellEl)) {
            parseStructureNode(child, namedVisuals, undefined, state, cellBlocks);
          }
          if (cellBlocks.length === 0) {
            const refs: string[] = [];
            collectNamedRefs(cellEl, refs);
            const fallbackPara = buildParagraphFromRefs(refs, namedVisuals);
            if (fallbackPara !== undefined) cellBlocks.push(fallbackPara);
          }

          cells.push({
            colSpan,
            rowSpan,
            blocks: cellBlocks,
          });
        }
        if (cells.length > 0) {
          maxCols = Math.max(maxCols, rowCols);
          rows.push({
            isHeader: false,
            cantSplit: false,
            cells,
          });
        }
      }
    }

    if (rows.length > 0) {
      const table: TableBlock = {
        kind: 'table',
        columnWidthsPt: new Array<number>(maxCols).fill(0),
        rows,
      };
      out.push(table);
    }
    return;
  }

  // Fallback for any other structure element containing NamedElement references
  const refs: string[] = [];
  collectNamedRefs(node, refs);
  const para = buildParagraphFromRefs(refs, namedVisuals, {
    ...(fragmentStyleId !== undefined ? { styleId: fragmentStyleId } : {}),
  });
  if (para !== undefined) out.push(para);
}

/**
 * Parses a page's `StoryFragments` part into semantic `BlockNode[]` using the `FixedPage`'s
 * `Name` -> visual element map.
 */
export function parseOxpsStoryFragments(
  archive: Archive,
  fragPath: string,
  namedVisuals: ReadonlyMap<string, OxpsNamedVisual>,
  diagnostics: DiagnosticCollector,
): BlockNode[] {
  let root: XmlElement;
  try {
    root = parseOxpsXmlPart(archive, fragPath);
  } catch (error) {
    diagnostics.warn(
      'INVALID_STORY_FRAGMENTS',
      fragPath,
      `StoryFragments could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }

  const blocks: BlockNode[] = [];
  const state = { listCounter: 0 };

  for (const frag of childElements(root, undefined, 'StoryFragment')) {
    const fragType = getAttrLocal(frag, 'FragmentType');
    const styleId = fragType === 'Header' || fragType === 'Footer' ? fragType : undefined;
    for (const child of childElements(frag)) {
      if (child.localName === 'StoryBreak') continue;
      parseStructureNode(child, namedVisuals, styleId, state, blocks);
    }
  }

  return blocks;
}

/**
 * Synthesizes clean reading-order `ParagraphBlock`s from `textSpans` grouped by Y-baseline
 * when `DocumentStructure`/`StoryFragments` are absent or yield no blocks.
 */
export function synthesizeOxpsPageBlocks(
  textSpans: readonly PdfTextSpan[],
  pageWidthPt: number,
  pageHeightPt: number,
): BlockNode[] {
  if (textSpans.length === 0) return [];
  const internalSpans = textSpans.map((span) => ({ span, hidden: false }));
  return buildBlocks(internalSpans, undefined, { pageWidthPt, pageHeightPt }).blocks;
}
