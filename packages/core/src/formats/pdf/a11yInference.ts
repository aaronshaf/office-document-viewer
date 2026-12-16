/**
 * Thin adapter: ODV `PdfPage` geometry → `@office-document-viewer/pdf-a11y` → ODV IR blocks & summaries.
 */
import {
  inferPdfAccessibility,
  svgPathToPrimitives,
  type PdfA11yBlockNode,
  type PdfA11yDocument,
  type PdfA11yInlineNode,
  type PdfA11yPageInput,
} from '@office-document-viewer/pdf-a11y';
import type {
  BlockNode,
  InlineNode,
  ListItemMeta,
  ParagraphBlock,
  PdfAnnotation,
  PdfA11yInferenceSummary,
  PdfInferredFigure,
  PdfPage,
  PdfPageSemanticBlock,
  PdfPageSemanticListItem,
  PdfRect,
  TableBlock,
  TableCell,
  TableRow,
} from '../../ir/types.js';
import type { InternalSpan } from './contentStream.js';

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

function buildA11yInput(
  tagged: boolean | undefined,
  built: ReadonlyArray<{
    readonly spans: readonly InternalSpan[];
    readonly partial: Omit<PdfPage, 'blocks'>;
    readonly roles: ReadonlyMap<number, string> | undefined;
  }>,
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

  return { ...(tagged === true ? { tagged: true } : {}), pages };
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
      out.push({
        kind: 'text',
        text: node.text,
        style: {
          ...(fallbackFontSizePt !== undefined ? { fontSizePt: fallbackFontSizePt } : {}),
        },
      });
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
  };
}

function mapSummary(summary: PdfA11yDocument['summary']): PdfA11yInferenceSummary {
  return {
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

/**
 * Maps inferred headings / paragraphs / lists / footnotes to `PdfPageSemanticBlock`s over `PdfPage.textSpans`.
 * Tables, code blocks and figures are intentionally not wrapped (their spans keep rendering unwrapped).
 */
function buildPageSemantics(
  blocks: readonly PdfA11yBlockNode[],
  spanCount: number,
): PdfPageSemanticBlock[] {
  const out: PdfPageSemanticBlock[] = [];
  for (const block of blocks) {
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
): { readonly pages: PdfPage[]; readonly a11yInference: PdfA11yInferenceSummary } {
  const input = buildA11yInput(tagged, built);
  const result = inferPdfAccessibility(input);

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
        if (block.kind === 'figure') {
          figureBlockIndex.set(figureOrd, blocks.length);
          figureOrd += 1;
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
    const pageSemantics = pr !== undefined ? buildPageSemantics(pr.blocks, spanCount) : [];

    return {
      ...b.partial,
      blocks,
      annotations,
      ...(inferredFigures.length > 0 ? { inferredFigures } : {}),
      ...(spanOrder !== undefined ? { spanOrder } : {}),
      ...(artifactCount > 0 ? { inferredArtifactCount: artifactCount } : {}),
      ...(artifactSpanIndices.length > 0 ? { artifactSpanIndices } : {}),
      ...(pageSemantics.length > 0 ? { pageSemantics } : {}),
    };
  });

  return { pages, a11yInference: mapSummary(result.summary) };
}