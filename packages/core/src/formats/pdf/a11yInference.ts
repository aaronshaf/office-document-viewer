/**
 * Thin adapter: ODV `PdfPage` geometry → `@office-document-viewer/pdf-a11y` → ODV IR blocks & summaries.
 */
import {
  applyLineRoleModel,
  applySequenceLineRoleModel,
  inferPdfAccessibility,
  svgPathToPrimitives,
  type PdfA11yBlockNode,
  type PdfA11yDocument,
  type PdfA11yInlineNode,
  type PdfA11yOutlineEntry,
  type PdfA11yPageInput,
  type PdfA11yPageResult,
} from '@office-document-viewer/pdf-a11y';
import type {
  BlockNode,
  InlineNode,
  ListItemMeta,
  ParagraphBlock,
  PdfAnnotation,
  PdfA11yInferenceSummary,
  PdfInferredFigure,
  PdfInferredMath,
  PdfOutlineItem,
  PdfPage,
  PdfPageSemanticBlock,
  PdfPageSemanticListItem,
  PdfPageSemanticTableCell,
  PdfPageSemanticTableRow,
  PdfRect,
  TableBlock,
  TableCell,
  TableRow,
} from '../../ir/types.js';
import type { InternalSpan } from './contentStream.js';
import { getPdfLineRoleModel, getPdfSeqLineRoleModel } from './lineRoleModelRegistry.js';

const MONO_FONT =
  /courier|consolas|mono|typewriter|cmtt|cmsltt|sftt|liberation mono|nimbusmon|menlo|lucida console/i;

export function isMonoFontFamily(fontFamily: string | undefined): boolean {
  if (fontFamily === undefined || fontFamily === '') return false;
  return MONO_FONT.test(fontFamily);
}

function toBBox(rect: PdfRect): { x0: number; y0: number; x1: number; y1: number } {
  return { x0: rect.x0, y0: rect.y0, x1: rect.x1, y1: rect.y1 };
}

function widgetId(pageIndex: number, annIndex: number, ann: PdfAnnotation): string {
  if (ann.objectNumber !== undefined) return `p${pageIndex}-obj${ann.objectNumber}`;
  if (ann.fieldName !== undefined && ann.fieldName !== '') return `p${pageIndex}-${ann.fieldName}`;
  return `p${pageIndex}-w${annIndex}`;
}

/** Flattens the `/Outlines` bookmark tree into document-order entries with 1-based depth. */
export function flattenOutline(items: readonly PdfOutlineItem[] | undefined, level = 1): PdfA11yOutlineEntry[] {
  const out: PdfA11yOutlineEntry[] = [];
  for (const item of items ?? []) {
    const title = item.title.replace(/\s+/g, ' ').trim();
    if (title !== '') {
      out.push({ title, level, ...(item.targetPage !== undefined ? { pageNumber: item.targetPage } : {}) });
    }
    out.push(...flattenOutline(item.children, level + 1));
  }
  return out;
}

function buildA11yInput(
  tagged: boolean | undefined,
  built: ReadonlyArray<{
    readonly spans: readonly InternalSpan[];
    readonly partial: Omit<PdfPage, 'blocks'>;
    readonly roles: ReadonlyMap<number, string> | undefined;
  }>,
  outline?: readonly PdfOutlineItem[],
): Parameters<typeof inferPdfAccessibility>[0] {
  const pages: PdfA11yPageInput[] = built.map((b, pageIndex) => {
    const p = b.partial;
    const roles = b.roles;
    const spans = b.spans.map((internal, idx) => {
      const s = internal.span;
      const markedTag =
        (internal.mcid !== undefined ? roles?.get(internal.mcid) : undefined)
        ?? internal.tag
        ?? undefined;
      return {
        id: String(idx),
        text: s.text,
        xPt: s.xPt,
        yPt: s.yPt,
        ...(s.widthPt !== undefined ? { widthPt: s.widthPt } : {}),
        fontSizePt: s.fontSizePt,
        ...(s.fontFamily !== undefined ? { fontFamily: s.fontFamily } : {}),
        isMono: isMonoFontFamily(s.fontFamily),
        ...(s.bold === true ? { bold: true } : {}),
        ...(s.italic === true ? { italic: true } : {}),
        ...(s.color !== undefined ? { color: s.color } : {}),
        ...(s.rotationDeg !== undefined ? { rotationDeg: s.rotationDeg } : {}),
        ...(s.opacity !== undefined ? { opacity: s.opacity } : {}),
        ...(internal.mcid !== undefined ? { mcid: internal.mcid } : {}),
        ...(markedTag !== undefined ? { markedTag } : {}),
        ...(internal.isArtifact === true ? { isArtifact: true } : {}),
        ...(internal.actualText !== undefined ? { actualText: internal.actualText } : {}),
        ...(internal.altText !== undefined ? { altText: internal.altText } : {}),
        ...(internal.hidden ? { hidden: true } : {}),
      };
    });

    const widgets = p.annotations
      .map((ann, annIndex) => {
        if (ann.kind !== 'widget') return undefined;
        const ft = ann.fieldType;
        const fieldType =
          ft === 'text' || ft === 'checkbox' || ft === 'radio' || ft === 'choice' || ft === 'button' || ft === 'signature'
            ? ft
            : 'text';
        return {
          id: widgetId(pageIndex, annIndex, ann),
          rect: toBBox(ann.rect),
          fieldType,
          ...(ann.fieldName !== undefined ? { fieldName: ann.fieldName } : {}),
          ...(ann.tuLabel !== undefined ? { tuLabel: ann.tuLabel } : {}),
          ...(ann.contents !== undefined ? { contents: ann.contents } : {}),
          ...(ann.fieldValue !== undefined ? { value: ann.fieldValue } : {}),
          ...(ann.options !== undefined ? { options: ann.options } : {}),
          ...(ann.readOnly === true ? { readOnly: true } : {}),
        };
      })
      .filter((w): w is NonNullable<typeof w> => w !== undefined);

    return {
      pageNumber: p.pageNumber,
      widthPt: p.widthPt,
      heightPt: p.heightPt,
      spans,
      ...(roles !== undefined ? { structRoles: roles } : {}),
      graphics: p.paths.flatMap((path) =>
        svgPathToPrimitives(path.d, {
          filled: path.fill !== undefined && path.fill !== 'none',
          ...(path.strokeWidthPt !== undefined ? { strokeWidthPt: path.strokeWidthPt } : {}),
        }),
      ),
      images: p.images.map((img, imgIndex) => ({
        id: `img-${pageIndex}-${imgIndex}`,
        bbox: {
          x0: img.xPt,
          y0: img.yPt,
          x1: img.xPt + img.widthPt,
          y1: img.yPt + img.heightPt,
        },
        ...(img.alt !== undefined ? { alt: img.alt } : {}),
      })),
      ...(widgets.length > 0 ? { widgets } : {}),
      links: p.annotations
        .filter((a) => a.kind === 'link')
        .map((a) => ({
          rect: toBBox(a.rect),
          ...(a.href !== undefined ? { href: a.href } : {}),
          ...(a.targetPage !== undefined ? { targetPage: a.targetPage } : {}),
        })),
      ...(p.tabOrder === 'R' || p.tabOrder === 'C' || p.tabOrder === 'S' ? { tabOrder: p.tabOrder } : {}),
    };
  });

  const flatOutline = flattenOutline(outline);
  return {
    ...(tagged === true ? { tagged: true } : {}),
    pages,
    ...(flatOutline.length > 0 ? { outline: flatOutline } : {}),
  };
}

function dominantFontSizePt(
  spanIds: readonly string[],
  textSpans: readonly PdfPage['textSpans'][number][],
): number | undefined {
  const weights = new Map<number, number>();
  for (const id of spanIds) {
    const idx = Number(id);
    const span = Number.isInteger(idx) ? textSpans[idx] : undefined;
    if (span === undefined || !Number.isFinite(span.fontSizePt) || span.fontSizePt <= 0) continue;
    const rounded = Math.round(span.fontSizePt * 2) / 2;
    weights.set(rounded, (weights.get(rounded) ?? 0) + Math.max(1, span.text.trim().length));
  }
  let bestSize: number | undefined;
  let bestWeight = 0;
  for (const [size, w] of weights) {
    if (w > bestWeight) {
      bestWeight = w;
      bestSize = size;
    }
  }
  return bestSize;
}

function inlineRuns(
  inlines: readonly PdfA11yInlineNode[],
  fallbackFontSizePt?: number,
): InlineNode[] {
  const out: InlineNode[] = [];
  for (const node of inlines) {
    if (node.kind === 'text') {
      const fontSizePt = node.fontSizePt ?? fallbackFontSizePt;
      out.push({
        kind: 'text',
        text: node.text,
        style: {
          ...(node.bold === true ? { bold: true } : {}),
          ...(node.italic === true ? { italic: true } : {}),
          ...(node.mono === true ? { fontFamily: 'monospace' } : node.fontFamily !== undefined ? { fontFamily: node.fontFamily } : {}),
          ...(fontSizePt !== undefined ? { fontSizePt } : {}),
          ...(node.color !== undefined ? { color: node.color } : {}),
        },
      });
    } else if (node.kind === 'link') {
      const textNode: InlineNode = {
        kind: 'text',
        text: node.text,
        style: {
          ...(fallbackFontSizePt !== undefined ? { fontSizePt: fallbackFontSizePt } : {}),
        },
      };
      // External /URI -> absolute link; internal /Dest or GoTo -> in-document anchor of that page's reflow section.
      const safeHref =
        node.href !== undefined && /^(https?:|mailto:|tel:)/i.test(node.href.trim()) ? node.href.trim() : undefined;
      const href =
        safeHref !== undefined
          ? safeHref
          : node.targetPage !== undefined
            ? `#odv-pdf-page-${node.targetPage}`
            : undefined;
      if (href === undefined) out.push(textNode);
      else {
        out.push({
          kind: 'hyperlink',
          href,
          external: !href.startsWith('#'),
          children: [textNode],
        });
      }
    } else if (node.kind === 'note-ref') {
      out.push({
        kind: 'footnoteRef',
        noteId: node.targetFootnoteId ?? node.marker,
        noteKind: 'footnote',
        marker: node.marker,
      });
    }
  }
  return out;
}

function paragraphBlock(
  runs: InlineNode[],
  extra: Pick<ParagraphBlock, 'headingLevel' | 'styleId' | 'list'> = {},
): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    ...extra,
    children: runs,
  };
}

function mapBlock(
  block: PdfA11yBlockNode,
  listIdPrefix: string,
  listCounter: { n: number },
  textSpans: readonly PdfPage['textSpans'][number][],
): BlockNode[] {
  const blockFontSizePt = dominantFontSizePt(block.provenance.spanIds, textSpans);
  switch (block.kind) {
    case 'heading':
      return [
        paragraphBlock(inlineRuns(block.inlines, blockFontSizePt), { headingLevel: block.level }),
      ];
    case 'paragraph':
      return [paragraphBlock(inlineRuns(block.inlines, blockFontSizePt))];
    case 'list': {
      const listId = `${listIdPrefix}-${listCounter.n}`;
      listCounter.n += 1;
      return block.items.map((item) => {
        const list: ListItemMeta = {
          listId,
          level: item.level,
          ordered: block.ordered,
          markerText: item.markerText ?? (block.ordered ? '1. ' : '• '),
        };
        return paragraphBlock(inlineRuns(item.inlines, blockFontSizePt), { list });
      });
    }
    case 'code-block': {
      const text = block.lines.join('\n');
      return [
        paragraphBlock(
          [
            {
              kind: 'text',
              text,
              style: {
                fontFamily: 'monospace',
                ...(blockFontSizePt !== undefined ? { fontSizePt: blockFontSizePt } : {}),
              },
            },
          ],
          { styleId: 'Code' },
        ),
      ];
    }
    case 'table': {
      const colWidths: number[] = [];
      const firstRow = block.rows[0];
      if (firstRow !== undefined) {
        for (const cell of firstRow.cells) {
          colWidths.push(Math.max(1, cell.bbox.x1 - cell.bbox.x0));
        }
      }
      const rows: TableRow[] = block.rows.map((row) => ({
        isHeader: row.isHeaderRow,
        cantSplit: false,
        cells: row.cells.map(
          (cell): TableCell => ({
            colSpan: cell.colSpan ?? 1,
            rowSpan: cell.rowSpan ?? 1,
            blocks: [
              paragraphBlock(
                inlineRuns(
                  cell.inlines.length > 0 ? cell.inlines : [{ kind: 'text', text: cell.text }],
                  blockFontSizePt,
                ),
              ),
            ],
          }),
        ),
      }));
      const table: TableBlock = {
        kind: 'table',
        columnWidthsPt: colWidths.length > 0 ? colWidths : [1],
        ...(block.caption !== undefined ? { caption: block.caption } : {}),
        rows,
      };
      return [table];
    }
    case 'footnote': {
      const marker = block.marker.trim();
      const bodyRuns = inlineRuns(block.inlines, blockFontSizePt);
      const markerStyle = blockFontSizePt !== undefined ? { fontSizePt: blockFontSizePt } : {};
      const children: InlineNode[] =
        marker !== ''
          ? [{ kind: 'text', text: `${marker} `, style: markerStyle }, ...bodyRuns]
          : bodyRuns.length > 0
            ? bodyRuns
            : [{ kind: 'text', text: block.text, style: markerStyle }];
      return [paragraphBlock(children, { styleId: 'FootnoteText' })];
    }
    case 'figure':
    case 'formula':
      return [];
  }
}

function paragraphPlainText(block: ParagraphBlock): string {
  return block.children
    .filter((c) => c.kind === 'text')
    .map((c) => (c.kind === 'text' ? c.text : ''))
    .join('')
    .trim();
}

function normalizeArtifactLine(text: string): string {
  return text.trim().replace(/\d+/g, '#').replace(/\s+/g, ' ');
}

function stripArtifactParagraphs(
  blocks: readonly BlockNode[],
  artifacts: readonly { readonly text: string }[],
): BlockNode[] {
  if (artifacts.length === 0) return [...blocks];
  const exact = new Set(artifacts.map((a) => a.text.replace(/\s+/g, ' ').trim()));
  const norms = new Set(artifacts.map((a) => normalizeArtifactLine(a.text)));
  return blocks.filter((b) => {
    if (b.kind !== 'paragraph') return true;
    const t = paragraphPlainText(b);
    if (exact.has(t)) return false;
    return !norms.has(normalizeArtifactLine(t));
  });
}

function mapSpanOrder(spanOrder: readonly string[], spanCount: number): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of spanOrder) {
    const idx = Number(id);
    if (!Number.isInteger(idx) || idx < 0 || idx >= spanCount || seen.has(idx)) continue;
    seen.add(idx);
    out.push(idx);
  }
  for (let i = 0; i < spanCount; i++) {
    if (!seen.has(i)) out.push(i);
  }
  return out;
}

function mapWidgetsBack(
  annotations: readonly PdfAnnotation[],
  pageIndex: number,
  labeled: PdfA11yDocument['pages'][number]['widgets'],
): PdfAnnotation[] {
  const byId = new Map(labeled.map((w) => [w.id, w] as const));
  return annotations.map((ann, annIndex) => {
    if (ann.kind !== 'widget') return ann;
    const id = widgetId(pageIndex, annIndex, ann);
    const lw = byId.get(id);
    if (lw === undefined) return ann;
    if (lw.source === 'inferred' && lw.confidence >= 0.5) {
      return { ...ann, inferredLabel: lw.label };
    }
    return ann;
  });
}

function figureFromBlock(block: Extract<PdfA11yBlockNode, { readonly kind: 'figure' }>): PdfInferredFigure {
  return {
    id: block.id,
    kind: block.figureKind,
    rect: {
      x0: block.provenance.bbox.x0,
      y0: block.provenance.bbox.y0,
      x1: block.provenance.bbox.x1,
      y1: block.provenance.bbox.y1,
    },
    ...(block.caption !== undefined ? { caption: block.caption } : {}),
    summary: block.alt,
    ...(block.textLines !== undefined ? { textLines: block.textLines } : {}),
    ...(block.nodes !== undefined ? { nodes: block.nodes } : {}),
  };
}

function mapSummary(
  summary: PdfA11yDocument['summary'],
  lineRoleModel?: PdfA11yInferenceSummary['lineRoleModel'],
): PdfA11yInferenceSummary {
  return {
    ...(lineRoleModel !== undefined ? { lineRoleModel } : {}),
    source: summary.source === 'struct-tree' ? 'struct-tree' : summary.source,
    multiColumnPages: summary.multiColumnPages,
    artifactsFiltered: summary.artifactsFiltered,
    listsInferred: summary.listsInferred,
    codeBlocksInferred: summary.codeBlocksInferred,
    formLabelsInferred: summary.formLabelsInferred,
    figuresInferred: summary.figuresInferred,
    headingsInferred: summary.headingsInferred,
    tablesInferred: summary.tablesInferred,
    footnotesInferred: summary.footnotesInferred,
  };
}

function spanIdsToIndices(ids: readonly string[], spanCount: number): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of ids) {
    const idx = Number(id);
    if (!Number.isInteger(idx) || idx < 0 || idx >= spanCount || seen.has(idx)) continue;
    seen.add(idx);
    out.push(idx);
  }
  return out;
}

function validSemanticBBox(bbox: PdfA11yBBoxLike): boolean {
  return (
    Number.isFinite(bbox.x0)
    && Number.isFinite(bbox.y0)
    && Number.isFinite(bbox.x1)
    && Number.isFinite(bbox.y1)
    && bbox.x1 > bbox.x0
    && bbox.y1 > bbox.y0
  );
}

interface PdfA11yBBoxLike {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function semanticSource(source: 'author' | 'inferred' | 'hybrid'): 'struct-tree' | 'inferred' {
  return source === 'author' ? 'struct-tree' : 'inferred';
}

/** Inferred table rules that are anchored in explicit ruling lines / booktabs rules (not whitespace alone). */
const RULED_TABLE_RULES: ReadonlySet<string> = new Set(['vector-grid-table', 'booktabs-table']);
/** Minimum confidence for an inferred, un-ruled table to become a Pages-mode `<table>` grid. */
const TABLE_MIN_CONFIDENCE = 0.75;
/** Whitespace-only column alignment is the weakest signal (and what two-column prose looks like): hold it higher. */
const ALIGNED_TABLE_MIN_CONFIDENCE = 0.85;
const MAX_SEMANTIC_TABLE_CELLS = 600;
/** Cell boxes may touch / overlap by rounding noise, but never by real area. */
const CELL_OVERLAP_EPS_PT = 0.75;
const CELL_SPAN_TOLERANCE_PT = 1.5;
/** Fewer than this share of a table's spans landing in a cell means the grid does not describe the text. */
const MIN_TABLE_SPAN_COVERAGE = 0.7;
const MIN_MATH_CONFIDENCE = 0.6;

type PdfA11yTableBlock = Extract<PdfA11yBlockNode, { readonly kind: 'table' }>;

function passesTableGate(block: PdfA11yTableBlock): boolean {
  const rows = block.rows.length;
  const prov = block.provenance;
  if (prov.source === 'author') return rows >= 1 && block.rows.reduce((n, r) => n + r.cells.length, 0) >= 2;
  if (rows < 2) return false;
  if (RULED_TABLE_RULES.has(prov.rule)) return true;
  const min = prov.rule === 'aligned-columns-table' ? ALIGNED_TABLE_MIN_CONFIDENCE : TABLE_MIN_CONFIDENCE;
  return prov.confidence >= min;
}

function cellsOverlap(a: PdfA11yBBoxLike, b: PdfA11yBBoxLike): boolean {
  return (
    Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > CELL_OVERLAP_EPS_PT
    && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > CELL_OVERLAP_EPS_PT
  );
}

function spanCenter(span: PdfPage['textSpans'][number]): { readonly x: number; readonly y: number } | undefined {
  const w =
    span.widthPt !== undefined && Number.isFinite(span.widthPt) && span.widthPt > 0
      ? span.widthPt
      : span.text.length * span.fontSizePt * 0.5;
  const x = span.xPt + w / 2;
  const y = span.yPt - span.fontSizePt * 0.3;
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined;
}

/**
 * High-precision table gate + grid builder. Returns `undefined` (the table's spans then stay unwrapped) unless the
 * table is author-tagged, or an inferred ruled / high-confidence grid with at least 2 rows × 2 columns, valid
 * non-overlapping cell boxes and spans that actually map into those cells.
 */
function buildSemanticTable(
  block: PdfA11yTableBlock,
  textSpans: readonly PdfPage['textSpans'][number][],
): PdfPageSemanticBlock | undefined {
  if (!passesTableGate(block)) return undefined;
  const flat = block.rows.flatMap((row, rowOrdinal) => row.cells.map((cell) => ({ row, rowOrdinal, cell })));
  if (flat.length < 2 || flat.length > MAX_SEMANTIC_TABLE_CELLS) return undefined;
  for (const { cell } of flat) if (!validSemanticBBox(cell.bbox)) return undefined;
  for (let i = 0; i < flat.length; i++) {
    for (let j = i + 1; j < flat.length; j++) {
      if (cellsOverlap(flat[i]!.cell.bbox, flat[j]!.cell.bbox)) return undefined;
    }
  }

  // Grid placement: `rowSpan` cells occupy slots in the rows below them, so a row's n-th cell is not column n.
  const occupied = new Set<string>();
  const placed = new Map<PdfA11yTableBlock['rows'][number]['cells'][number], { rowIndex: number; colIndex: number }>();
  let colCount = 0;
  let rowCount = 0;
  block.rows.forEach((row, r) => {
    let col = 0;
    for (const cell of row.cells) {
      while (occupied.has(`${r}:${col}`)) col += 1;
      const colSpan = Math.max(1, cell.colSpan ?? 1);
      const rowSpan = Math.max(1, Math.min(cell.rowSpan ?? 1, block.rows.length - r));
      for (let dr = 0; dr < rowSpan; dr++) for (let dc = 0; dc < colSpan; dc++) occupied.add(`${r + dr}:${col + dc}`);
      placed.set(cell, { rowIndex: r, colIndex: col });
      col += colSpan;
      colCount = Math.max(colCount, col);
      rowCount = Math.max(rowCount, r + rowSpan);
    }
  });
  if (rowCount < 1 || colCount < 1) return undefined;
  if (block.provenance.source !== 'author' && (rowCount < 2 || colCount < 2)) return undefined;

  // Map each span to the single cell containing its centre; stragglers (captions, footers) stay unwrapped.
  const cellSpans = new Map<(typeof flat)[number], number[]>();
  const seen = new Set<number>();
  let candidates = 0;
  let mapped = 0;
  for (const id of block.provenance.spanIds) {
    const idx = Number(id);
    const span = Number.isInteger(idx) ? textSpans[idx] : undefined;
    if (span === undefined || seen.has(idx)) continue;
    seen.add(idx);
    candidates += 1;
    const c = spanCenter(span);
    if (c === undefined) continue;
    let best: (typeof flat)[number] | undefined;
    let bestDist = Infinity;
    for (const entry of flat) {
      const b = entry.cell.bbox;
      const dx = Math.max(b.x0 - c.x, 0, c.x - b.x1);
      const dy = Math.max(b.y0 - c.y, 0, c.y - b.y1);
      if (dx > CELL_SPAN_TOLERANCE_PT || dy > CELL_SPAN_TOLERANCE_PT) continue;
      const dist = dx + dy;
      if (dist < bestDist) {
        bestDist = dist;
        best = entry;
      }
    }
    if (best === undefined) continue;
    mapped += 1;
    const list = cellSpans.get(best);
    if (list === undefined) cellSpans.set(best, [idx]);
    else list.push(idx);
  }
  if (mapped < 2 || cellSpans.size < 2 || mapped / Math.max(1, candidates) < MIN_TABLE_SPAN_COVERAGE) return undefined;

  const rows: PdfPageSemanticTableRow[] = [];
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const allSpans: number[] = [];
  for (const row of block.rows) {
    if (row.cells.length === 0) continue;
    const cells: PdfPageSemanticTableCell[] = [];
    let rx0 = Infinity;
    let ry0 = Infinity;
    let rx1 = -Infinity;
    let ry1 = -Infinity;
    for (const cell of row.cells) {
      const entry = flat.find((f) => f.cell === cell)!;
      const pos = placed.get(cell)!;
      const spanIndices = [...(cellSpans.get(entry) ?? [])].sort((a, b) => a - b);
      allSpans.push(...spanIndices);
      const b = cell.bbox;
      rx0 = Math.min(rx0, b.x0);
      ry0 = Math.min(ry0, b.y0);
      rx1 = Math.max(rx1, b.x1);
      ry1 = Math.max(ry1, b.y1);
      const colSpan = Math.max(1, cell.colSpan ?? 1);
      const rowSpan = Math.max(1, Math.min(cell.rowSpan ?? 1, block.rows.length - pos.rowIndex));
      const header = cell.isHeader || row.isHeaderRow;
      cells.push({
        bbox: { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 },
        spanIndices,
        isHeader: header,
        ...(header ? { scope: cell.scope ?? (row.isHeaderRow ? ('col' as const) : ('row' as const)) } : {}),
        rowIndex: pos.rowIndex,
        colIndex: pos.colIndex,
        ...(colSpan > 1 ? { colSpan } : {}),
        ...(rowSpan > 1 ? { rowSpan } : {}),
      });
    }
    x0 = Math.min(x0, rx0);
    y0 = Math.min(y0, ry0);
    x1 = Math.max(x1, rx1);
    y1 = Math.max(y1, ry1);
    rows.push({ bbox: { x0: rx0, y0: ry0, x1: rx1, y1: ry1 }, isHeaderRow: row.isHeaderRow, cells });
  }
  if (rows.length === 0 || allSpans.length === 0) return undefined;
  const caption = block.caption?.trim();
  return {
    kind: 'table',
    bbox: { x0, y0, x1, y1 },
    spanIndices: [...new Set(allSpans)].sort((a, b) => a - b),
    rows,
    rowCount,
    colCount,
    ...(caption !== undefined && caption !== '' ? { caption } : {}),
    source: semanticSource(block.provenance.source),
  };
}

/**
 * Display-math clusters (never inline: those sit inside prose) with a spoken label and real span provenance.
 * Clusters that share a span with an earlier cluster, or sit in a semantic table, are dropped.
 */
function buildInferredMath(
  math: PdfA11yPageResult['math'],
  pageIndex: number,
  spanCount: number,
  tableSpans: ReadonlySet<number>,
): PdfInferredMath[] {
  const out: PdfInferredMath[] = [];
  const claimed = new Set<number>();
  for (const expr of math ?? []) {
    if (expr.display !== 'block' || expr.confidence < MIN_MATH_CONFIDENCE) continue;
    const label = expr.ariaLabel.trim();
    if (label === '' || !validSemanticBBox(expr.bbox)) continue;
    const spanIndices = spanIdsToIndices(expr.spanIds, spanCount);
    if (spanIndices.length === 0) continue;
    if (spanIndices.some((i) => claimed.has(i) || tableSpans.has(i))) continue;
    for (const i of spanIndices) claimed.add(i);
    out.push({
      id: `p${pageIndex}-math${out.length}`,
      bbox: { x0: expr.bbox.x0, y0: expr.bbox.y0, x1: expr.bbox.x1, y1: expr.bbox.y1 },
      spanIndices,
      ariaLabel: label,
      ...(expr.mathml !== '' ? { mathml: expr.mathml } : {}),
      confidence: expr.confidence,
    });
  }
  return out;
}

/**
 * Maps inferred headings / paragraphs / lists / footnotes / tables to `PdfPageSemanticBlock`s over
 * `PdfPage.textSpans`. Code blocks and figures are intentionally not wrapped (their spans keep rendering unwrapped),
 * and tables only appear when they clear {@link buildSemanticTable}'s high-precision gate.
 */
function buildPageSemantics(
  blocks: readonly PdfA11yBlockNode[],
  textSpans: readonly PdfPage['textSpans'][number][],
): PdfPageSemanticBlock[] {
  const spanCount = textSpans.length;
  const out: PdfPageSemanticBlock[] = [];
  for (const block of blocks) {
    if (block.kind === 'table') {
      const table = buildSemanticTable(block, textSpans);
      if (table !== undefined) out.push(table);
      continue;
    }
    if (
      block.kind !== 'heading'
      && block.kind !== 'paragraph'
      && block.kind !== 'list'
      && block.kind !== 'footnote'
    ) {
      continue;
    }
    const bbox = block.provenance.bbox;
    if (!validSemanticBBox(bbox)) continue;
    const spanIndices = spanIdsToIndices(block.provenance.spanIds, spanCount);
    const source = semanticSource(block.provenance.source);
    const rect: PdfRect = { x0: bbox.x0, y0: bbox.y0, x1: bbox.x1, y1: bbox.y1 };
    if (block.kind === 'heading') {
      if (spanIndices.length === 0) continue;
      out.push({ kind: 'heading', level: block.level, bbox: rect, spanIndices, source });
    } else if (block.kind === 'paragraph') {
      if (spanIndices.length === 0) continue;
      out.push({ kind: 'paragraph', bbox: rect, spanIndices, source });
    } else if (block.kind === 'footnote') {
      if (spanIndices.length === 0) continue;
      out.push({ kind: 'footnote', bbox: rect, spanIndices, source });
    } else {
      const items: PdfPageSemanticListItem[] = [];
      for (const item of block.items) {
        const ib = item.provenance.bbox;
        const itemSpans = spanIdsToIndices(item.provenance.spanIds, spanCount);
        if (itemSpans.length === 0 || !validSemanticBBox(ib)) continue;
        items.push({ bbox: { x0: ib.x0, y0: ib.y0, x1: ib.x1, y1: ib.y1 }, spanIndices: itemSpans });
      }
      if (items.length === 0) continue;
      out.push({
        kind: 'list',
        ordered: block.ordered,
        ...(block.start !== undefined ? { start: block.start } : {}),
        bbox: rect,
        spanIndices: [...new Set(items.flatMap((it) => it.spanIndices))],
        items,
        source,
      });
    }
  }
  return out;
}

export interface BuiltPageA11yInput {
  readonly spans: readonly InternalSpan[];
  readonly partial: Omit<PdfPage, 'blocks'>;
  readonly roles: ReadonlyMap<number, string> | undefined;
}

export function applyPdfA11yInference(
  tagged: boolean | undefined,
  built: readonly BuiltPageA11yInput[],
  options: { readonly outline?: readonly PdfOutlineItem[] } = {},
): { readonly pages: PdfPage[]; readonly a11yInference: PdfA11yInferenceSummary } {
  const input = buildA11yInput(tagged, built, options.outline);
  let result = inferPdfAccessibility(input);

  // Hybrid heading refinement by the released line-role model (heuristics stay the fallback on ANY failure).
  let lineRoleModel: PdfA11yInferenceSummary['lineRoleModel'];
  const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  let seqFailure: string | undefined;
  const seq = getPdfSeqLineRoleModel();
  if (seq !== null) {
    // Opt-in sequence model first. Any failure (budget, shape, throw) falls through to the GBDT / heuristics below.
    const t0 = nowMs();
    try {
      const applied = applySequenceLineRoleModel(input, result, seq.usable, { promote: seq.promote });
      const t1 = nowMs();
      result = applied.document;
      lineRoleModel = {
        kind: 'sequence',
        ...seq.info,
        linesChanged: applied.stats.linesChanged,
        headingsPromoted: applied.stats.headingsPromoted,
        headingsDemoted: applied.stats.headingsDemoted,
        headingsReleveled: applied.stats.headingsReleveled,
        scoringMs: Math.round(t1 - t0),
      };
    } catch (error) {
      seqFailure = error instanceof Error ? error.message : String(error);
    }
  }
  const active = lineRoleModel === undefined ? getPdfLineRoleModel() : null;
  if (active !== null) {
    const t0 = nowMs();
    try {
      const applied = applyLineRoleModel(input, result, active.usable);
      const t1 = nowMs();
      result = applied.document;
      lineRoleModel = {
        kind: 'gbdt',
        ...(seqFailure !== undefined ? { fellBackFromSequence: seqFailure } : {}),
        ...active.info,
        linesChanged: applied.stats.linesChanged,
        headingsPromoted: applied.stats.headingsPromoted,
        headingsDemoted: applied.stats.headingsDemoted,
        headingsReleveled: applied.stats.headingsReleveled,
        scoringMs: Math.round(t1 - t0),
      };
    } catch {
      lineRoleModel = undefined;
    }
  }

  const pages: PdfPage[] = built.map((b, pageIndex) => {
    const pr = result.pages[pageIndex];
    const listCounter = { n: 0 };
    let blocks: BlockNode[] = [];
    const figureBlockIndex = new Map<number, number>();
    if (pr !== undefined) {
      let blockIdx = 0;
      let figureOrd = 0;
      let lastParaY: number | undefined;
      for (const block of pr.blocks) {
        if (block.kind === 'figure' || block.kind === 'formula') {
          if (block.kind === 'figure') {
            figureBlockIndex.set(figureOrd, blocks.length);
            figureOrd += 1;
          }
          blockIdx += 1;
          continue;
        }
        const mapped = mapBlock(block, `p${pageIndex}-b${blockIdx}`, listCounter, b.partial.textSpans);
        if (
          block.kind === 'paragraph'
          && mapped.length === 1
          && mapped[0]?.kind === 'paragraph'
          && lastParaY !== undefined
          && Math.abs(block.provenance.bbox.y0 - lastParaY) <= 1.5
        ) {
          const prev = blocks[blocks.length - 1];
          const cur = mapped[0];
          if (
            prev?.kind === 'paragraph'
            && cur.kind === 'paragraph'
            && prev.headingLevel === undefined
            && cur.headingLevel === undefined
            && prev.list === undefined
            && cur.list === undefined
            && prev.styleId === undefined
            && cur.styleId === undefined
          ) {
            const last = prev.children[prev.children.length - 1];
            const first = cur.children[0];
            if (last?.kind === 'text' && first?.kind === 'text') {
              blocks[blocks.length - 1] = {
                ...prev,
                children: [
                  ...prev.children.slice(0, -1),
                  {
                    ...last,
                    text: last.text.endsWith(' ') ? `${last.text}${first.text}` : `${last.text} ${first.text}`,
                  },
                  ...cur.children.slice(1),
                ],
              };
              blockIdx += 1;
              continue;
            }
          }
        }
        if (block.kind === 'paragraph') lastParaY = block.provenance.bbox.y0;
        else lastParaY = undefined;
        blocks.push(...mapped);
        blockIdx += 1;
      }
    }
    blocks = stripArtifactParagraphs(blocks, pr?.artifacts ?? []);

    const inferredFigures = (pr?.figures ?? []).map((fb, figIndex) => {
      const base = figureFromBlock(fb);
      const slot = figureBlockIndex.get(figIndex);
      return slot !== undefined ? { ...base, blockIndex: slot } : base;
    });
    const annotations = mapWidgetsBack(b.partial.annotations, pageIndex, pr?.widgets ?? []);
    const spanOrder = pr !== undefined ? mapSpanOrder(pr.spanOrder, b.partial.textSpans.length) : undefined;
    const artifactCount = pr?.artifacts.length ?? 0;
    const spanCount = b.partial.textSpans.length;
    const artifactSpanIndices =
      pr !== undefined
        ? spanIdsToIndices(pr.artifacts.flatMap((a) => a.provenance.spanIds), spanCount)
        : [];
    const pageSemantics = pr !== undefined ? buildPageSemantics(pr.blocks, b.partial.textSpans) : [];
    const tableSpans = new Set(
      pageSemantics.filter((s) => s.kind === 'table').flatMap((s) => s.spanIndices),
    );
    const inferredMath = buildInferredMath(pr?.math, pageIndex, spanCount, tableSpans);

    return {
      ...b.partial,
      blocks,
      annotations,
      ...(inferredFigures.length > 0 ? { inferredFigures } : {}),
      ...(spanOrder !== undefined ? { spanOrder } : {}),
      ...(artifactCount > 0 ? { inferredArtifactCount: artifactCount } : {}),
      ...(artifactSpanIndices.length > 0 ? { artifactSpanIndices } : {}),
      ...(pageSemantics.length > 0 ? { pageSemantics } : {}),
      ...(inferredMath.length > 0 ? { inferredMath } : {}),
    };
  });

  return { pages: mergeListsAcrossPages(pages), a11yInference: mapSummary(result.summary, lineRoleModel) };
}

function listMarkerNumber(markerText: string): number | undefined {
  const m = /\d{1,4}|[A-Za-z]\b/.exec(markerText);
  if (m === null) return undefined;
  const n = Number(m[0]);
  if (Number.isFinite(n)) return n;
  return m[0].toLowerCase().charCodeAt(0) - 96;
}

/**
 * A list that runs over a page break is ONE list: the running header/footer between the two pages is
 * dropped as an artifact, so reader mode must not show the page boundary as a list boundary
 * (gap, restart, two `<ol>`s). When page N ends with a list item and page N+1 opens with list items that
 * continue it (ordered: first marker number = last number + 1; bullets: same marker and level), the
 * continuation items move to the end of page N and share its `listId`. Page N+1 keeps its anchor/section.
 */
export function mergeListsAcrossPages(pages: PdfPage[]): PdfPage[] {
  for (let i = 0; i + 1 < pages.length; i++) {
    const cur = pages[i]!;
    const next = pages[i + 1]!;
    const tail = cur.blocks[cur.blocks.length - 1];
    const head = next.blocks[0];
    if (tail?.kind !== 'paragraph' || head?.kind !== 'paragraph') continue;
    const a = tail.list;
    const b = head.list;
    if (a === undefined || b === undefined || a.ordered !== b.ordered || head.headingLevel !== undefined) continue;
    if (a.level !== b.level) continue;
    if (a.ordered) {
      const na = listMarkerNumber(a.markerText);
      const nb = listMarkerNumber(b.markerText);
      if (na === undefined || nb === undefined || nb !== na + 1) continue;
    } else if (a.markerText.trim() !== b.markerText.trim()) {
      continue;
    }
    let end = 0;
    while (end < next.blocks.length) {
      const blk = next.blocks[end]!;
      if (blk.kind !== 'paragraph' || blk.list === undefined || blk.headingLevel !== undefined) break;
      end += 1;
    }
    // Never empty the next page: an empty `blocks` makes reader mode fall back to raw spans.
    if (end === 0 || end >= next.blocks.length) continue;
    // Figures anchored at the head of the next page would lose their slot if the items moved.
    if ((next.inferredFigures ?? []).some((f) => f.blockIndex !== undefined && f.blockIndex < end)) continue;
    const moved = next.blocks.slice(0, end).map((blk) =>
      blk.kind === 'paragraph' && blk.list !== undefined ? { ...blk, list: { ...blk.list, listId: a.listId } } : blk,
    );
    pages[i] = { ...cur, blocks: [...cur.blocks, ...moved] };
    pages[i + 1] = {
      ...next,
      blocks: next.blocks.slice(end),
      ...(next.inferredFigures !== undefined
        ? {
            inferredFigures: next.inferredFigures.map((f) =>
              f.blockIndex !== undefined ? { ...f, blockIndex: f.blockIndex - end } : f,
            ),
          }
        : {}),
    };
  }
  return pages;
}