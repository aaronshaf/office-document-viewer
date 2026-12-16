import type {
  BlockNode,
  FlowDocumentIR,
  FootnoteEntry,
  InlineNode,
  OfficeDocumentIR,
  ParagraphBlock,
  PdfAnnotation,
  PdfDocumentIR,
  PdfInferredFigure,
  PdfPage,
  PresentationIR,
  SlideElement,
  SlideNode,
  TableBlock,
  TableRow,
} from '@office-document-viewer/core';

export type StructureCategory =
  | 'all'
  | 'heading'
  | 'table'
  | 'figure'
  | 'footnote'
  | 'math'
  | 'link'
  | 'form'
  | 'artifact';

export type StructureIssue = {
  readonly kind: 'skipped-heading-level' | 'missing-alt' | 'empty-heading';
  readonly message: string;
  readonly nodeId: string;
};

/** What kind of rendered element a Structure node's anchor selectors point at. */
export type StructureAnchorKind =
  | 'heading'
  | 'table'
  | 'figure'
  | 'math'
  | 'footnote'
  | 'slide'
  | 'slide-element'
  | 'section'
  | 'pdf-page';

export type StructureNode = {
  readonly id: string;
  readonly role: string;
  readonly badge: string;
  readonly category: Exclude<StructureCategory, 'all'> | 'region' | 'paragraph' | 'list';
  readonly name: string;
  readonly preview?: string;
  readonly level?: number;
  readonly pageNumber?: number;
  readonly meta?: readonly string[];
  readonly issues?: readonly StructureIssue['kind'][];
  readonly children: readonly StructureNode[];
  /** Stable DOM / logical id of the rendered element (`id`, `data-odv-node-id`, `odv-slide-N`, `odv-fn-…`). */
  readonly targetId?: string;
  /** Kind of rendered element the anchor selectors resolve to (drives ordinal fallbacks in the viewer). */
  readonly anchorKind?: StructureAnchorKind;
  /** 1-based ordinal among rendered elements of `anchorKind` (matches `data-odv-*-idx`). */
  readonly anchorIndex?: number;
  /**
   * Ordered CSS selectors, most specific first, matching the renderer's deterministic attributes
   * (`[data-odv-node-id]`, `[data-odv-heading-idx]`, `colgroup[data-odv-table-idx]`, `[data-odv-figure-idx]`,
   * `[data-odv-math-idx]`, `[data-odv-slide-idx]`, `[id]`). Nodes without their own anchor inherit the
   * nearest anchored ancestor's selectors so every node can be jumped to.
   */
  readonly anchorSelectors?: readonly string[];
  /** 1-based slide number for presentation nodes (Slides stage jumps go through the slide first). */
  readonly slideNumber?: number;
  /** True when the anchor was inherited from an ancestor rather than the node itself. */
  readonly anchorInherited?: boolean;
};

export type StructureTreeSummary = {
  readonly source: 'native-office' | 'tagged-pdf' | 'inferred-pdf-a11y';
  readonly counts: Record<Exclude<StructureCategory, 'all'>, number>;
  readonly headingsWithSkips: number;
  readonly figuresWithAlt: number;
  readonly figuresMissingAlt: number;
  readonly puaClean: boolean;
  readonly issues: readonly StructureIssue[];
  readonly root: StructureNode;
};

const PUA_RE = /[\uE000-\uF8FF\uFFF0-\uFFFF]/u;

const emptyCounts = (): Record<Exclude<StructureCategory, 'all'>, number> => ({
  heading: 0,
  table: 0,
  figure: 0,
  footnote: 0,
  math: 0,
  link: 0,
  form: 0,
  artifact: 0,
});

let nextId = 0;
function allocId(prefix: string): string {
  nextId += 1;
  return `${prefix}-${nextId}`;
}

function resetIds(): void {
  nextId = 0;
}

function collapseWs(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------------------------------------
// Deterministic anchors (Wave 15A renderer attributes)
// ---------------------------------------------------------------------------------------------------------

/** Quotes a value for use inside a CSS attribute selector (no dependency on `CSS.escape`, safe in SSR/jsdom). */
export function attrSelector(attr: string, value: string): string {
  return `[${attr}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
}

type AnchorIndex = {
  readonly heading: WeakMap<object, number>;
  readonly table: WeakMap<object, number>;
  readonly figure: WeakMap<object, number>;
  readonly math: WeakMap<object, number>;
};

const emptyAnchorIndex = (): AnchorIndex => ({
  heading: new WeakMap(),
  table: new WeakMap(),
  figure: new WeakMap(),
  math: new WeakMap(),
});

let anchors: AnchorIndex = emptyAnchorIndex();

type AnchorCounters = { heading: number; table: number; figure: number; math: number };

/** Mirrors the renderer: only un-cropped, in-flow images with a known asset get `data-odv-figure-idx`. */
function isStampedImage(
  node: Extract<InlineNode, { kind: 'image' }>,
  assets: Readonly<Record<string, unknown>>,
): boolean {
  if (node.anchor !== undefined || assets[node.assetId] === undefined) return false;
  const crop = node.crop;
  const cropped =
    crop !== undefined &&
    node.widthPt !== undefined &&
    node.heightPt !== undefined &&
    crop.leftPct + crop.rightPct < 100 &&
    crop.topPct + crop.bottomPct < 100;
  return !cropped;
}

function indexInlines(
  nodes: readonly InlineNode[],
  counters: AnchorCounters,
  assets: Readonly<Record<string, unknown>>,
): void {
  for (const node of nodes) {
    switch (node.kind) {
      case 'math':
        counters.math += 1;
        anchors.math.set(node, counters.math);
        break;
      case 'image':
        if (isStampedImage(node, assets)) {
          counters.figure += 1;
          anchors.figure.set(node, counters.figure);
        }
        break;
      case 'hyperlink':
        indexInlines(node.children, counters, assets);
        break;
      case 'ruby':
        indexInlines(node.base, counters, assets);
        break;
      default:
        break;
    }
  }
}

function indexTable(
  table: TableBlock,
  counters: AnchorCounters,
  assets: Readonly<Record<string, unknown>>,
): void {
  counters.table += 1;
  anchors.table.set(table, counters.table);
  for (const row of table.rows) {
    for (const cell of row.cells) indexBlocks(cell.blocks, counters, assets);
  }
}

function indexBlocks(
  blocks: readonly BlockNode[],
  counters: AnchorCounters,
  assets: Readonly<Record<string, unknown>>,
): void {
  for (const block of blocks) {
    if (block.kind === 'table') {
      indexTable(block, counters, assets);
    } else if (block.kind === 'paragraph') {
      // Same order as the renderer: inline figures/math are stamped before the heading index.
      indexInlines(block.children, counters, assets);
      if (block.headingLevel !== undefined) {
        counters.heading += 1;
        anchors.heading.set(block, counters.heading);
      }
    }
  }
}

/** Pre-pass assigning render-order ordinals so tree nodes line up with `data-odv-*-idx` in the DOM. */
function indexAnchors(doc: OfficeDocumentIR): void {
  anchors = emptyAnchorIndex();
  const counters: AnchorCounters = { heading: 0, table: 0, figure: 0, math: 0 };
  const assets = doc.assets as Readonly<Record<string, unknown>>;
  if (doc.kind === 'flow') {
    for (const section of doc.sections) indexBlocks(section.blocks, counters, assets);
  } else if (doc.kind === 'presentation') {
    for (const slide of doc.slides) {
      for (const el of slide.elements) {
        if (el.content.type === 'text') indexBlocks(el.content.blocks, counters, assets);
        else if (el.content.type === 'table') indexTable(el.content.table, counters, assets);
      }
    }
  } else {
    for (const page of doc.pages) indexBlocks(page.blocks, counters, assets);
  }
}

type AnchorFields = Pick<SnInput, 'targetId' | 'anchorKind' | 'anchorIndex' | 'anchorSelectors'>;

function headingAnchor(para: ParagraphBlock): AnchorFields {
  const idx = anchors.heading.get(para);
  const selectors: string[] = [];
  if (para.id !== undefined && para.id !== '') {
    selectors.push(attrSelector('data-odv-node-id', para.id), attrSelector('id', para.id));
  }
  if (idx !== undefined) selectors.push(attrSelector('data-odv-heading-idx', String(idx)));
  return {
    targetId: para.id ?? (idx !== undefined ? `heading-${idx}` : undefined),
    anchorKind: 'heading',
    anchorIndex: idx,
    anchorSelectors: selectors,
  };
}

function paragraphAnchor(para: ParagraphBlock): AnchorFields {
  if (para.id === undefined || para.id === '') return {};
  return {
    targetId: para.id,
    anchorSelectors: [attrSelector('id', para.id), attrSelector('data-odv-node-id', para.id)],
  };
}

function tableAnchor(table: TableBlock): AnchorFields {
  const idx = anchors.table.get(table);
  const nodeId = table.id !== undefined && table.id !== '' ? table.id : idx !== undefined ? `table-${idx}` : undefined;
  const selectors: string[] = [];
  if (nodeId !== undefined) selectors.push(attrSelector('data-odv-node-id', nodeId));
  if (idx !== undefined) selectors.push(`colgroup${attrSelector('data-odv-table-idx', String(idx))}`);
  if (table.id !== undefined && table.id !== '') selectors.push(attrSelector('id', table.id));
  return { targetId: nodeId, anchorKind: 'table', anchorIndex: idx, anchorSelectors: selectors };
}

function figureAnchor(node: Extract<InlineNode, { kind: 'image' }>): AnchorFields {
  const idx = anchors.figure.get(node);
  const selectors: string[] = [];
  if (idx !== undefined) {
    selectors.push(
      attrSelector('data-odv-node-id', `figure-${idx}`),
      attrSelector('data-odv-figure-idx', String(idx)),
    );
  }
  if (isMeaningfulAlt(node.alt)) selectors.push(`img${attrSelector('alt', node.alt.trim())}`);
  return {
    targetId: idx !== undefined ? `figure-${idx}` : undefined,
    anchorKind: 'figure',
    anchorIndex: idx,
    anchorSelectors: selectors,
  };
}

function mathAnchor(node: Extract<InlineNode, { kind: 'math' }>): AnchorFields {
  const idx = anchors.math.get(node);
  if (idx === undefined) return { anchorKind: 'math' };
  return {
    targetId: `math-${idx}`,
    anchorKind: 'math',
    anchorIndex: idx,
    anchorSelectors: [
      attrSelector('data-odv-node-id', `math-${idx}`),
      attrSelector('data-odv-math-idx', String(idx)),
    ],
  };
}

function slideSelectors(slideNum: number): string[] {
  return [
    attrSelector('data-odv-slide-idx', String(slideNum)),
    attrSelector('data-odv-node-id', `slide-${slideNum}`),
    attrSelector('id', `odv-slide-${slideNum}`),
  ];
}

/** Adds the slide number and the slide itself as a fallback anchor for an element node inside a slide. */
function withSlideAnchor(node: StructureNode, elementId: string, slideNum: number): StructureNode {
  const own = node.anchorSelectors ?? [];
  const elementSelector = attrSelector('data-element-id', elementId);
  const merged = [...own, ...(own.includes(elementSelector) ? [] : [elementSelector]), ...slideSelectors(slideNum)];
  return {
    ...node,
    slideNumber: slideNum,
    anchorKind: node.anchorKind ?? 'slide-element',
    anchorSelectors: merged,
  };
}

function pdfPageSelectors(pageNumber: number): string[] {
  return [
    attrSelector('id', `odv-pdf-page-${pageNumber}`),
    attrSelector('data-page-number', String(pageNumber)),
  ];
}

/** Every node without its own anchor inherits the nearest anchored ancestor so any row can be jumped to. */
function inheritAnchors(node: StructureNode, inherited: StructureNode | null): StructureNode {
  const hasOwn = node.anchorSelectors !== undefined && node.anchorSelectors.length > 0;
  let base = node;
  let carry = inherited;
  if (!hasOwn && inherited !== null) {
    base = {
      ...node,
      anchorSelectors: inherited.anchorSelectors as readonly string[],
      anchorInherited: true,
      ...(inherited.anchorKind !== undefined ? { anchorKind: inherited.anchorKind } : {}),
      ...(inherited.anchorIndex !== undefined ? { anchorIndex: inherited.anchorIndex } : {}),
      ...(node.slideNumber === undefined && inherited.slideNumber !== undefined
        ? { slideNumber: inherited.slideNumber }
        : {}),
    };
  } else if (hasOwn) {
    carry = node;
  }
  const children = node.children.map((c) => inheritAnchors(c, carry));
  return { ...base, children };
}

/** True when activating the node can scroll the document somewhere. */
export function isJumpable(node: StructureNode): boolean {
  return (
    (node.anchorSelectors !== undefined && node.anchorSelectors.length > 0) ||
    node.targetId !== undefined ||
    node.pageNumber !== undefined ||
    node.slideNumber !== undefined
  );
}

const NON_BODY_CONTAINERS = '.odv-header,.odv-footer,.odv-page-footnotes,.odv-footnotes';
const IDX_SELECTOR_RE = /^(?:colgroup)?\[data-odv-(heading|table|figure|math|slide)-idx="(\d+)"\]$/;

/** Resolves the rendered element for a Structure node inside `root` (a stage / pane element). SSR-safe: no globals. */
export function resolveStructureTarget(root: ParentNode, node: StructureNode): HTMLElement | null {
  const selectors = [...(node.anchorSelectors ?? [])];
  if (node.targetId !== undefined && node.targetId !== '') {
    const idSel = attrSelector('id', node.targetId);
    if (!selectors.includes(idSel)) selectors.push(idSel);
  }
  const isFootnote = node.anchorKind === 'footnote';
  const inBody = (el: HTMLElement): boolean => isFootnote || el.closest(NON_BODY_CONTAINERS) === null;
  const tryQuery = (selector: string): HTMLElement | null => {
    try {
      for (const el of root.querySelectorAll<HTMLElement>(selector)) {
        if (inBody(el)) return el;
      }
    } catch {
      // Malformed selector: skip.
    }
    return null;
  };
  for (const selector of selectors) {
    const idxMatch = IDX_SELECTOR_RE.exec(selector);
    if (idxMatch !== null) {
      // Header/footer/footnote renders consume the same counters, so prefer the ordinal among body elements.
      const kind = idxMatch[1]!;
      const ordinal = Number(idxMatch[2]);
      try {
        const all = [...root.querySelectorAll<HTMLElement>(`[data-odv-${kind}-idx]`)].filter(inBody);
        const byOrdinal = all[ordinal - 1];
        if (byOrdinal !== undefined) return byOrdinal;
      } catch {
        // fall through to the plain selector
      }
    }
    const found = tryQuery(selector);
    if (found !== null) return found;
  }
  if (node.pageNumber !== undefined) {
    for (const sel of pdfPageSelectors(node.pageNumber)) {
      const found = tryQuery(sel);
      if (found !== null) return found;
    }
    const pages = root.querySelectorAll<HTMLElement>('.odv-pdf-page, .odv-page');
    return pages[node.pageNumber - 1] ?? null;
  }
  return null;
}

function normalizeText(text: string): string {
  return text.replace(/[\uE000-\uF8FF\u200B-\u200F\u00AD]/g, '').replace(/\s+/g, ' ').trim();
}

const TEXT_CANDIDATES = 'p,li,blockquote,h1,h2,h3,h4,h5,h6';

/**
 * Paragraphs carry no renderer attributes of their own, so match them by their text. `after` (the previously
 * located element) keeps repeated identical paragraphs in document order, which is what Read Aloud needs.
 */
export function resolveStructureTextTarget(
  root: ParentNode,
  node: StructureNode,
  after?: Element | null,
): HTMLElement | null {
  const wanted = normalizeText(node.name);
  if (wanted === '') return null;
  const candidates = [...root.querySelectorAll<HTMLElement>(TEXT_CANDIDATES)].filter(
    (el) => el.closest(NON_BODY_CONTAINERS) === null && normalizeText(el.textContent ?? '') === wanted,
  );
  if (after !== undefined && after !== null) {
    const following = candidates.find(
      (el) => (after.compareDocumentPosition(el) & 4) !== 0, // DOCUMENT_POSITION_FOLLOWING
    );
    if (following !== undefined) return following;
  }
  return candidates[0] ?? null;
}

/**
 * Best element for a Structure node: its own anchor when it has one, otherwise (plain paragraphs / list items,
 * whose anchor is only inherited from a section) the element with the same text, then the inherited anchor.
 */
export function locateStructureNode(
  root: ParentNode,
  node: StructureNode,
  after?: Element | null,
): HTMLElement | null {
  const textual = node.category === 'paragraph' || node.category === 'list';
  const own = resolveStructureTarget(root, node);
  if (own !== null && !(textual && node.anchorInherited === true)) return own;
  if (textual) {
    const byText = resolveStructureTextTarget(root, node, after);
    if (byText !== null) return byText;
  }
  return own;
}

/** Large containers (a whole section / the footnote area) are scrolled to but never outlined. */
export function isContainerTarget(el: HTMLElement): boolean {
  return el.matches('[data-section-id],.odv-footnotes,.odv-page-footnotes,.odv-section-body');
}

/** Colgroups are `display: none`; scroll and focus the owning table instead. */
export function structureScrollTarget(el: HTMLElement): HTMLElement {
  if (el.tagName === 'COLGROUP' || el.tagName === 'COL') {
    return el.closest<HTMLElement>('table') ?? el;
  }
  return el;
}

type SnInput = Pick<StructureNode, 'id' | 'role' | 'badge' | 'category' | 'name'> & {
  readonly preview?: string | undefined;
  readonly level?: number | undefined;
  readonly pageNumber?: number | undefined;
  readonly meta?: readonly string[] | undefined;
  readonly issues?: readonly StructureIssue['kind'][] | undefined;
  readonly targetId?: string | undefined;
  readonly anchorKind?: StructureAnchorKind | undefined;
  readonly anchorIndex?: number | undefined;
  readonly anchorSelectors?: readonly string[] | undefined;
  readonly slideNumber?: number | undefined;
  readonly children?: readonly StructureNode[] | undefined;
};

function sn(base: SnInput): StructureNode {
  const {
    preview,
    level,
    pageNumber,
    meta,
    issues,
    targetId,
    anchorKind,
    anchorIndex,
    anchorSelectors,
    slideNumber,
    children = [],
    ...core
  } = base;
  return {
    ...core,
    children,
    ...(preview !== undefined ? { preview } : {}),
    ...(level !== undefined ? { level } : {}),
    ...(pageNumber !== undefined ? { pageNumber } : {}),
    ...(meta !== undefined && meta.length > 0 ? { meta } : {}),
    ...(issues !== undefined && issues.length > 0 ? { issues } : {}),
    ...(targetId !== undefined ? { targetId } : {}),
    ...(anchorKind !== undefined ? { anchorKind } : {}),
    ...(anchorIndex !== undefined ? { anchorIndex } : {}),
    ...(anchorSelectors !== undefined && anchorSelectors.length > 0 ? { anchorSelectors } : {}),
    ...(slideNumber !== undefined ? { slideNumber } : {}),
  };
}

function inlineText(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
        out += node.text;
        break;
      case 'hyperlink':
        out += inlineText(node.children);
        break;
      case 'ruby':
        out += inlineText(node.base);
        break;
      case 'field':
        out += node.fallbackText;
        break;
      case 'footnoteRef':
        out += node.marker;
        break;
      case 'math':
        out += node.fallbackText;
        break;
      case 'image':
        out += node.alt || node.title || '';
        break;
      case 'chart':
        out += node.title ?? node.alt;
        break;
      default:
        break;
    }
  }
  return collapseWs(out);
}

function isMeaningfulAlt(alt: string | undefined): boolean {
  const t = (alt ?? '').trim();
  return t.length > 0;
}

function nodeTextBlob(node: StructureNode): string {
  return [node.name, node.preview, ...(node.meta ?? [])].join(' ');
}

function scanPuaClean(nodes: readonly StructureNode[]): boolean {
  const walk = (list: readonly StructureNode[]): boolean => {
    for (const n of list) {
      if (PUA_RE.test(nodeTextBlob(n))) return false;
      if (!walk(n.children)) return false;
    }
    return true;
  };
  return walk(nodes);
}

function countCategories(root: StructureNode): Record<Exclude<StructureCategory, 'all'>, number> {
  const counts = emptyCounts();
  const walk = (n: StructureNode): void => {
    if (n.category !== 'region' && n.category !== 'paragraph' && n.category !== 'list') {
      counts[n.category] += 1;
    }
    for (const c of n.children) walk(c);
  };
  walk(root);
  return counts;
}

function countFiguresAlt(root: StructureNode): { withAlt: number; missingAlt: number } {
  let withAlt = 0;
  let missingAlt = 0;
  const walk = (n: StructureNode): void => {
    if (n.category === 'figure') {
      if (n.issues?.includes('missing-alt')) missingAlt += 1;
      else withAlt += 1;
    }
    for (const c of n.children) walk(c);
  };
  walk(root);
  return { withAlt, missingAlt };
}

function tableDims(table: TableBlock): { rows: number; cols: number; headerRows: number } {
  const rows = table.rows.length;
  let cols = table.columnWidthsPt.length;
  for (const row of table.rows) {
    let span = 0;
    for (const cell of row.cells) span += cell.colSpan;
    cols = Math.max(cols, span);
  }
  const headerRows = table.rows.filter((r) => r.isHeader).length;
  return { rows, cols, headerRows };
}

function tableMeta(table: TableBlock): string[] {
  const { rows, cols, headerRows } = tableDims(table);
  const meta = [`${rows} × ${cols}`];
  if (headerRows > 0) meta.push(`${headerRows} header row${headerRows === 1 ? '' : 's'} (th scope)`);
  if (table.bidiVisual === true) meta.push('dir="rtl"');
  if (table.caption) meta.push(`caption: ${collapseWs(table.caption)}`);
  return meta;
}

function isBlockquoteParagraph(block: ParagraphBlock): boolean {
  const sid = block.styleId?.toLowerCase() ?? '';
  if (sid.includes('quote')) return true;
  if (block.textboxFrame !== undefined) return false;
  const left = block.style.borders?.left;
  return left !== undefined && left.style !== 'none' && block.style.indentLeftPt !== undefined;
}

function isCalloutParagraph(block: ParagraphBlock): boolean {
  return block.textboxFrame !== undefined;
}

function walkInlines(
  nodes: readonly InlineNode[],
  issues: StructureIssue[],
  out: StructureNode[],
): void {
  for (const node of nodes) {
    switch (node.kind) {
      case 'hyperlink': {
        const label = inlineText(node.children) || node.href;
        out.push(
          sn({
            id: allocId('link'),
            role: 'link',
            badge: 'Link',
            category: 'link',
            name: label,
            preview: node.href,
            meta: node.external ? ['external'] : undefined,
          }),
        );
        break;
      }
      case 'image': {
        const missing = !isMeaningfulAlt(node.alt);
        const id = allocId('fig');
        if (missing) {
          issues.push({
            kind: 'missing-alt',
            message: 'Image is missing meaningful alternative text',
            nodeId: id,
          });
        }
        out.push(
          sn({
            id,
            role: 'figure',
            badge: 'Figure',
            category: 'figure',
            name: isMeaningfulAlt(node.alt) ? node.alt.trim() : '(no alt text)',
            preview: node.title,
            issues: missing ? ['missing-alt'] : undefined,
            ...figureAnchor(node),
          }),
        );
        break;
      }
      case 'chart': {
        const missing = !isMeaningfulAlt(node.alt);
        const id = allocId('chart');
        if (missing) {
          issues.push({
            kind: 'missing-alt',
            message: 'Chart is missing meaningful alternative text',
            nodeId: id,
          });
        }
        out.push(
          sn({
            id,
            role: 'figure',
            badge: 'Chart',
            category: 'figure',
            name: node.title?.trim() || (isMeaningfulAlt(node.alt) ? node.alt.trim() : '(chart)'),
            preview: node.alt,
            issues: missing ? ['missing-alt'] : undefined,
            meta: [node.chartKind],
          }),
        );
        break;
      }
      case 'math':
        out.push(
          sn({
            id: allocId('math'),
            role: 'math',
            badge: 'Math',
            category: 'math',
            name: node.fallbackText || 'Equation',
            preview: node.mathml.replace(/<[^>]+>/g, ' ').slice(0, 80),
            meta: [node.display === 'block' ? 'display' : 'inline'],
            ...mathAnchor(node),
          }),
        );
        break;
      case 'field':
        if (node.formControl !== undefined) {
          out.push(
            sn({
              id: allocId('form'),
              role: 'form',
              badge: 'Form',
              category: 'form',
              name: node.fallbackText || node.formControl.kind,
              meta: [
                node.formControl.kind,
                ...(node.formControl.canEdit === false ? ['read-only'] : []),
              ],
            }),
          );
        }
        break;
      case 'footnoteRef':
        out.push(
          sn({
            id: allocId('fnref'),
            role: 'note',
            badge: 'Note ref',
            category: 'footnote',
            name: `${node.noteKind === 'endnote' ? 'Endnote' : 'Footnote'} ${node.marker}`,
            preview: `note id ${node.noteId}`,
            targetId: `odv-fnref-${node.noteId}`,
            anchorKind: 'footnote',
            anchorSelectors: [
              attrSelector('id', `odv-fnref-${node.noteId}`),
              attrSelector('data-note-id', node.noteId),
            ],
          }),
        );
        break;
      default:
        break;
    }
  }
}

function flowBlockNode(
  block: BlockNode,
  issues: StructureIssue[],
  headingState: { last: number },
): StructureNode[] {
  if (block.kind === 'pageBreak') {
    return [sn({ id: allocId('break'), role: 'separator', badge: 'Break', category: 'artifact', name: 'Page break' })];
  }
  if (block.kind === 'table') {
    return [flowTableNode(block)];
  }
  const para = block;
  const text = inlineText(para.children);
  if (para.headingLevel !== undefined) {
    const level = para.headingLevel;
    const id = para.id ?? allocId('h');
    const nodeIssues: StructureIssue['kind'][] = [];
    if (text === '') {
      issues.push({ kind: 'empty-heading', message: 'Heading has no visible text', nodeId: id });
      nodeIssues.push('empty-heading');
    }
    if (headingState.last > 0 && level > headingState.last + 1) {
      issues.push({
        kind: 'skipped-heading-level',
        message: `Skipped from H${headingState.last} to H${level}`,
        nodeId: id,
      });
      nodeIssues.push('skipped-heading-level');
    }
    headingState.last = level;
    const meta: string[] = [];
    if (para.style.direction === 'rtl') meta.push('dir="rtl"');
    return [
      sn({
        id,
        role: 'heading',
        badge: `H${level}`,
        category: 'heading',
        name: text || '(empty heading)',
        level,
        meta: meta.length > 0 ? meta : undefined,
        issues: nodeIssues.length > 0 ? nodeIssues : undefined,
        ...headingAnchor(para),
        children: walkInlines_collect(para.children, issues),
      }),
    ];
  }
  if (para.list !== undefined) {
    const meta = [`level ${para.list.level}`, para.list.ordered ? 'ordered' : 'unordered'];
    return [
      sn({
        id: para.id ?? allocId('li'),
        role: 'listitem',
        badge: 'List',
        category: 'list',
        name: text || '(empty item)',
        preview: para.list.markerText,
        meta,
        ...paragraphAnchor(para),
        children: walkInlines_collect(para.children, issues),
      }),
    ];
  }
  if (isCalloutParagraph(para)) {
    return [
      sn({
        id: para.id ?? allocId('callout'),
        role: 'note',
        badge: 'Callout',
        category: 'paragraph',
        name: text || 'Callout',
        meta: para.textboxFrame?.id ? [`frame ${para.textboxFrame.id}`] : undefined,
        ...paragraphAnchor(para),
        children: walkInlines_collect(para.children, issues),
      }),
    ];
  }
  if (isBlockquoteParagraph(para)) {
    return [
      sn({
        id: para.id ?? allocId('quote'),
        role: 'blockquote',
        badge: 'Quote',
        category: 'paragraph',
        name: text || 'Block quote',
        ...paragraphAnchor(para),
        children: walkInlines_collect(para.children, issues),
      }),
    ];
  }
  const onlyHr =
    text === '' &&
    para.style.borders?.bottom !== undefined &&
    para.style.borders.bottom.style !== 'none';
  if (onlyHr) {
    return [sn({ id: allocId('hr'), role: 'separator', badge: 'Rule', category: 'artifact', name: 'Horizontal rule' })];
  }
  const blockMath = para.children.filter((c): c is Extract<InlineNode, { kind: 'math' }> => c.kind === 'math');
  if (blockMath.length === 1 && para.children.length === 1) {
    const m = blockMath[0]!;
    return [
      sn({
        id: allocId('math'),
        role: 'math',
        badge: 'Math',
        category: 'math',
        name: m.fallbackText || 'Equation',
        preview: m.mathml.slice(0, 120),
        meta: [m.display === 'block' ? 'display' : 'inline'],
        ...mathAnchor(m),
      }),
    ];
  }
  const meta: string[] = [];
  if (para.style.direction === 'rtl') meta.push('dir="rtl"');
  if (para.styleId?.toLowerCase().includes('footnote')) meta.push('footnote text');
  const footCat =
    para.styleId?.toLowerCase().includes('footnote') || para.styleId?.toLowerCase().includes('endnote')
      ? 'footnote'
      : 'paragraph';
  return [
    sn({
      id: para.id ?? allocId('p'),
      role: footCat === 'footnote' ? 'note' : 'paragraph',
      badge: footCat === 'footnote' ? 'Footnote' : 'P',
      category: footCat,
      name: text || '(empty paragraph)',
      meta: meta.length > 0 ? meta : undefined,
      ...paragraphAnchor(para),
      children: walkInlines_collect(para.children, issues),
    }),
  ];
}

function walkInlines_collect(nodes: readonly InlineNode[], issues: StructureIssue[]): StructureNode[] {
  const out: StructureNode[] = [];
  walkInlines(nodes, issues, out);
  return out;
}

function flowTableNode(table: TableBlock): StructureNode {
  const { rows, cols } = tableDims(table);
  return sn({
    id: table.id ?? allocId('table'),
    role: 'table',
    badge: 'Table',
    category: 'table',
    name: table.caption ? collapseWs(table.caption) : `Table (${rows}×${cols})`,
    preview: table.description,
    meta: tableMeta(table),
    ...tableAnchor(table),
    children: table.rows.map((row, ri) => flowTableRowNode(row, ri)),
  });
}

function flowTableRowNode(row: TableRow, index: number): StructureNode {
  return sn({
    id: allocId('row'),
    role: 'row',
    badge: row.isHeader ? 'Header row' : 'Row',
    category: 'region',
    name: `Row ${index + 1}`,
    meta: row.isHeader ? ['th scope'] : undefined,
    children: row.cells.map((cell, ci) =>
      sn({
        id: allocId('cell'),
        role: row.isHeader ? 'columnheader' : 'cell',
        badge: 'Cell',
        category: 'region',
        name:
          collapseWs(cell.blocks.map((b) => (b.kind === 'paragraph' ? inlineText(b.children) : '')).join(' ')) ||
          `Cell ${ci + 1}`,
        meta:
          cell.colSpan > 1 || cell.rowSpan > 1
            ? [`colSpan ${cell.colSpan}`, `rowSpan ${cell.rowSpan}`]
            : undefined,
      }),
    ),
  });
}

function footnoteEntryNode(entry: FootnoteEntry): StructureNode {
  const text = entry.blocks
    .map((b) => (b.kind === 'paragraph' ? inlineText(b.children) : b.kind === 'table' ? 'table' : ''))
    .filter(Boolean)
    .join(' ');
  return sn({
    id: allocId('fn'),
    role: 'note',
    badge: entry.kind === 'endnote' ? 'Endnote' : 'Footnote',
    category: 'footnote',
    name: collapseWs(text) || entry.id,
    targetId: `odv-fn-${entry.id}`,
    anchorKind: 'footnote',
    anchorSelectors: [
      attrSelector('id', `odv-fn-${entry.id}`),
      `[id^="odv-fn-${entry.id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}-cont-"]`,
    ],
  });
}

function buildFlowTree(doc: FlowDocumentIR, title: string): { root: StructureNode; issues: StructureIssue[] } {
  const issues: StructureIssue[] = [];
  const headingState = { last: 0 };
  const sectionChildren: StructureNode[] = [];
  for (const section of doc.sections) {
    const blocks: StructureNode[] = [];
    for (const block of section.blocks) {
      blocks.push(...flowBlockNode(block, issues, headingState));
    }
    sectionChildren.push(
      sn({
        id: section.id || allocId('section'),
        role: 'region',
        badge: 'Section',
        category: 'region',
        name: section.id,
        ...(section.id
          ? { anchorKind: 'section' as const, anchorSelectors: [attrSelector('data-section-id', section.id)] }
          : {}),
        children: blocks,
      }),
    );
  }
  const footnoteChildren = Object.values(doc.footnotes).map(footnoteEntryNode);
  if (footnoteChildren.length > 0) {
    sectionChildren.push(
      sn({
        id: allocId('footnotes'),
        role: 'region',
        badge: 'Notes',
        category: 'region',
        name: 'Footnotes and endnotes',
        anchorKind: 'footnote',
        anchorSelectors: ['.odv-footnotes', '.odv-page-footnotes'],
        children: footnoteChildren,
      }),
    );
  }
  const root = sn({
    id: allocId('doc'),
    role: 'document',
    badge: 'Document',
    category: 'region',
    name: title,
    children: sectionChildren,
  });
  return { root, issues };
}

function slideElementNodesRaw(el: SlideElement, issues: StructureIssue[]): StructureNode[] {
  switch (el.content.type) {
    case 'text': {
      const headingState = { last: 1 };
      const nodes: StructureNode[] = [];
      for (const block of el.content.blocks) {
        nodes.push(...flowBlockNode(block, issues, headingState));
      }
      if (nodes.length === 0) {
        return [
          sn({
            id: el.id,
            targetId: el.id,
            role: 'textbox',
            badge: 'Text',
            category: 'paragraph',
            name: '(empty text)',
          }),
        ];
      }
      if (nodes.length === 1) {
        const only = nodes[0]!;
        return [sn({ ...only, id: el.id, targetId: el.id, children: only.children })];
      }
      return [
        sn({
          id: el.id,
          targetId: el.id,
          role: 'group',
          badge: 'Text',
          category: 'paragraph',
          name: 'Text box',
          children: nodes,
        }),
      ];
    }
    case 'image': {
      const img = el.content.image;
      const missing = !isMeaningfulAlt(img.alt);
      const id = el.id;
      if (missing) {
        issues.push({
          kind: 'missing-alt',
          message: 'Slide image is missing meaningful alternative text',
          nodeId: id,
        });
      }
      return [
        sn({
          id,
          role: 'figure',
          badge: 'Figure',
          category: 'figure',
          name: isMeaningfulAlt(img.alt) ? img.alt.trim() : '(no alt text)',
          issues: missing ? ['missing-alt'] : undefined,
          targetId: el.id,
        }),
      ];
    }
    case 'table':
      {
        const tableNode = flowTableNode(el.content.table);
        return [sn({ ...tableNode, id: el.id, targetId: el.id, children: tableNode.children })];
      }
    case 'chart': {
      const chart = el.content.chart;
      const missing = !isMeaningfulAlt(chart.alt);
      if (missing) {
        issues.push({
          kind: 'missing-alt',
          message: 'Slide chart is missing meaningful alternative text',
          nodeId: el.id,
        });
      }
      return [
        sn({
          id: el.id,
          role: 'figure',
          badge: 'Chart',
          category: 'figure',
          name: chart.title?.trim() || chart.alt.trim() || 'Chart',
          issues: missing ? ['missing-alt'] : undefined,
          meta: [chart.chartKind],
          targetId: el.id,
        }),
      ];
    }
    default:
      return [
        sn({
          id: el.id,
          targetId: el.id,
          role: 'img',
          badge: 'Shape',
          category: 'artifact',
          name: 'Shape',
        }),
      ];
  }
}

function slideElementNodes(
  el: SlideElement,
  issues: StructureIssue[],
  slideNum: number,
): StructureNode[] {
  return slideElementNodesRaw(el, issues).map((node) => withSlideAnchor(node, el.id, slideNum));
}

function buildPresentationTree(
  doc: PresentationIR,
  title: string,
): { root: StructureNode; issues: StructureIssue[] } {
  const issues: StructureIssue[] = [];
  const slideNodes = doc.slides.map((slide: SlideNode) => {
    const slideNum = slide.index + 1;
    const children: StructureNode[] = [];
    const slideTitle = slide.title?.trim() || `Slide ${slideNum}`;
    children.push(
      sn({
        id: allocId('slide-title'),
        role: 'heading',
        badge: 'H2',
        category: 'heading',
        name: slideTitle,
        level: 2,
        preview: slide.name,
        pageNumber: slideNum,
        slideNumber: slideNum,
        targetId: `slide-${slideNum}`,
        anchorKind: 'slide',
        anchorIndex: slideNum,
        anchorSelectors: slideSelectors(slideNum),
      }),
    );
    for (const el of slide.elements) {
      children.push(...slideElementNodes(el, issues, slideNum));
    }
    if (slide.speakerNotes && slide.speakerNotes.length > 0) {
      const noteText = slide.speakerNotes
        .map((b) => (b.kind === 'paragraph' ? inlineText(b.children) : ''))
        .filter(Boolean)
        .join(' ');
      children.push(
        sn({
          id: allocId('notes'),
          role: 'note',
          badge: 'Notes',
          category: 'footnote',
          name: 'Speaker notes',
          preview: noteText.slice(0, 160),
          pageNumber: slideNum,
          slideNumber: slideNum,
          anchorKind: 'slide',
          anchorIndex: slideNum,
          anchorSelectors: slideSelectors(slideNum),
        }),
      );
    }
    for (const comment of slide.comments ?? []) {
      children.push(
        sn({
          id: comment.id,
          role: 'comment',
          badge: 'Comment',
          category: 'paragraph',
          name: collapseWs(comment.text) || 'Comment',
          preview: comment.author,
          slideNumber: slideNum,
          anchorKind: 'slide',
          anchorIndex: slideNum,
          anchorSelectors: slideSelectors(slideNum),
        }),
      );
    }
    return sn({
      id: `slide-${slideNum}`,
      role: 'region',
      badge: 'Slide',
      category: 'region',
      name: `Slide ${slideNum}${slide.title ? `: ${slide.title.trim()}` : ''}`,
      pageNumber: slideNum,
      meta: slide.hidden ? ['hidden'] : undefined,
      targetId: `slide-${slideNum}`,
      slideNumber: slideNum,
      anchorKind: 'slide',
      anchorIndex: slideNum,
      anchorSelectors: slideSelectors(slideNum),
      children,
    });
  });
  const root = sn({
    id: allocId('deck'),
    role: 'document',
    badge: 'Deck',
    category: 'region',
    name: title,
    children: slideNodes,
  });
  return { root, issues };
}

function pdfWidgetNode(ann: PdfAnnotation, pageNumber: number, index: number): StructureNode {
  const label =
    ann.tuLabel?.trim() ||
    ann.inferredLabel?.trim() ||
    ann.fieldName?.trim() ||
    ann.contents?.trim() ||
    `Field ${index + 1}`;
  const meta: string[] = [];
  if (ann.fieldType) meta.push(ann.fieldType);
  if (ann.fieldName) meta.push(ann.fieldName);
  if (ann.readOnly === true) meta.push('readOnly');
  return sn({
    id: allocId('widget'),
    role: 'form',
    badge: 'Form',
    category: 'form',
    name: label,
    preview: ann.fieldValue,
    pageNumber,
    meta,
  });
}

function pdfLinkNode(ann: PdfAnnotation, pageNumber: number): StructureNode {
  const dest =
    ann.href?.trim() ||
    (ann.targetPage !== undefined ? `page ${ann.targetPage}` : ann.contents?.trim() || 'Link');
  return sn({
    id: allocId('plink'),
    role: 'link',
    badge: 'Link',
    category: 'link',
    name: dest,
    preview: ann.contents,
    pageNumber,
  });
}

function pdfFigureNode(fig: PdfInferredFigure, pageNumber: number): StructureNode {
  return sn({
    id: fig.id,
    role: 'figure',
    badge: fig.kind === 'chart' ? 'Chart' : 'Figure',
    category: 'figure',
    name: fig.caption?.trim() || fig.summary,
    preview: fig.summary,
    pageNumber,
    meta: ['inferred'],
  });
}

function pdfPageTree(page: PdfPage, issues: StructureIssue[]): StructureNode {
  const headingState = { last: 0 };
  const children: StructureNode[] = [];
  for (const block of page.blocks) {
    children.push(...flowBlockNode(block, issues, headingState));
  }
  for (const fig of page.inferredFigures ?? []) {
    if (fig.blockIndex !== undefined) continue;
    children.push(pdfFigureNode(fig, page.pageNumber));
  }
  for (const ann of page.annotations) {
    if (ann.kind === 'link') children.push(pdfLinkNode(ann, page.pageNumber));
    if (ann.kind === 'widget') children.push(pdfWidgetNode(ann, page.pageNumber, children.length));
  }
  const meta: string[] = [];
  if (page.inferredArtifactCount !== undefined && page.inferredArtifactCount > 0) {
    meta.push(`${page.inferredArtifactCount} artifacts filtered`);
  }
  return sn({
    id: `odv-pdf-page-${page.pageNumber}`,
    role: 'region',
    badge: 'Page',
    category: 'region',
    name: page.label?.trim() || `Page ${page.pageNumber}`,
    pageNumber: page.pageNumber,
    meta: meta.length > 0 ? meta : undefined,
    targetId: `odv-pdf-page-${page.pageNumber}`,
    anchorKind: 'pdf-page',
    anchorIndex: page.pageNumber,
    anchorSelectors: pdfPageSelectors(page.pageNumber),
    children,
  });
}

function buildPdfTree(doc: PdfDocumentIR, title: string): { root: StructureNode; issues: StructureIssue[] } {
  const issues: StructureIssue[] = [];
  const children = doc.pages.map((p) => pdfPageTree(p, issues));
  if (doc.a11yInference?.artifactsFiltered !== undefined && doc.a11yInference.artifactsFiltered > 0) {
    children.push(
      sn({
        id: allocId('artifacts'),
        role: 'region',
        badge: 'Meta',
        category: 'artifact',
        name: 'Filtered artifacts',
        preview: `${doc.a11yInference.artifactsFiltered} decorative runs removed`,
      }),
    );
  }
  const root = sn({
    id: allocId('pdf'),
    role: 'document',
    badge: 'PDF',
    category: 'region',
    name: title,
    children,
  });
  return { root, issues };
}

export function buildStructureTree(doc: OfficeDocumentIR, title?: string): StructureTreeSummary {
  resetIds();
  indexAnchors(doc);
  const docTitle =
    title?.trim() ||
    doc.metadata.title?.trim() ||
    (doc.format === 'pdf'
      ? 'PDF document'
      : doc.format === 'oxps'
        ? 'OpenXPS document'
        : doc.format === 'pages'
          ? 'Pages'
          : doc.format === 'key'
            ? 'Keynote'
            : 'Document');

  let source: StructureTreeSummary['source'];
  let built: { root: StructureNode; issues: StructureIssue[] };
  if (doc.kind === 'flow') {
    source = 'native-office';
    built = buildFlowTree(doc, docTitle);
  } else if (doc.kind === 'presentation') {
    source = 'native-office';
    built = buildPresentationTree(doc, docTitle);
  } else {
    source = doc.tagged === true ? 'tagged-pdf' : 'inferred-pdf-a11y';
    built = buildPdfTree(doc, docTitle);
  }

  built = { ...built, root: inheritAnchors(built.root, null) };
  const counts = countCategories(built.root);
  const { withAlt, missingAlt } = countFiguresAlt(built.root);
  const headingsWithSkips = built.issues.filter((i) => i.kind === 'skipped-heading-level').length;
  const puaClean = scanPuaClean([built.root]);

  return {
    source,
    counts,
    headingsWithSkips,
    figuresWithAlt: withAlt,
    figuresMissingAlt: missingAlt,
    puaClean,
    issues: built.issues,
    root: built.root,
  };
}

export function filterStructureTree(
  root: StructureNode,
  category: StructureCategory,
  query?: string,
): StructureNode {
  const q = query?.trim().toLowerCase();
  const matchesQuery = (n: StructureNode): boolean => {
    if (!q) return true;
    return nodeTextBlob(n).toLowerCase().includes(q);
  };
  const matchesCategory = (n: StructureNode): boolean => {
    if (category === 'all') return true;
    return n.category === category;
  };
  const nodeMatches = (n: StructureNode): boolean => matchesCategory(n) && matchesQuery(n);

  const filterNode = (n: StructureNode): StructureNode | null => {
    const filteredChildren = n.children
      .map((c) => filterNode(c))
      .filter((c): c is StructureNode => c !== null);
    if (nodeMatches(n) || filteredChildren.length > 0) {
      return { ...n, children: filteredChildren };
    }
    return null;
  };

  return filterNode(root) ?? { ...root, children: [] };
}