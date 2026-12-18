/**
 * Public API for `@office-document-viewer/pdf-a11y`: document-wide inference and HTML rendering.
 */
export type * from './types.js';
export { renderAccessibleHtml } from './renderHtml.js';
export { inferMathExpression } from './math.js';
export { fromPdfJsPage } from './adapters/pdfjs.js';
export type { PdfJsTextContentLike, PdfJsTextItemLike, PdfJsAnnotationLike } from './adapters/pdfjs.js';
export { svgPathToPrimitives } from './adapters/svgPaths.js';
export {
  GBDT_FORMAT,
  loadGbdtModel,
  featuresToVector,
  scoreRaw,
  predictProba,
  predict,
} from './model/gbdt.js';
export { LINE_ROLE_LABELS, headingLevelToLineRole, isLineRoleLabel } from './model/lineRoleLabels.js';
export type { LineRoleLabel } from './model/lineRoleLabels.js';
export {
  analyzeDocumentLineRoles,
  type DocumentLineRoleAnalysis,
  type LineRoleAssignment,
} from './model/lineRoleInference.js';
export {
  combineRoles,
  harmonizeHeadingRoles,
  hybridThresholdsFromMeta,
  isHeadingRole,
  type HeadingConsistencyLine,
  type HeadingConsistencyOptions,
  type HybridThresholds,
} from './model/hybrid.js';
export {
  buildTextKeyPageCounts,
  computeDocLineStats,
  computeLineFeatures,
  CTX_FEATURE_NAMES,
  LEX_FEATURE_NAMES,
  computeLexicalFeatures,
  DOCHIST_FEATURE_NAMES,
  headingClusterKey,
  LINE_FEATURE_SCHEMA_VERSION,
  staticLineFeatureNames,
  type LineFeatureVector,
} from './model/lineFeatures.js';
export {
  applyLineRoleModel,
  assertUsableLineRoleModel,
  hybridLineRoles,
  type ApplyLineRoleModelOptions,
  type ApplyLineRoleModelResult,
  type LineRoleModelStats,
  type UsableLineRoleModel,
} from './model/applyLineRoleModel.js';
export {
  REMOTE_MODEL_MAX_BYTES,
  loadGbdtModelFromManifest,
  loadGbdtModelFromUrl,
  parseLineRoleModelManifest,
  type LineRoleModelManifest,
  type LoadRemoteModelOptions,
} from './model/remoteModel.js';
export {
  applyLineRolesToStructure,
} from './model/applyLineRoleModel.js';
export {
  applySequenceLineRoleModel,
  assertUsableSeqModel,
  pageBoundaryFlags,
  sequenceLineRoles,
  SEQ_DEFAULT_BUDGET_MS,
  type ApplySequenceLineRoleModelResult,
  type SequenceLineRolesResult,
  type UsableSeqModel,
} from './model/sequenceLineRoles.js';
export {
  argmaxRoles,
  forwardPlain,
  loadSeqModel,
  parseSeqContainer,
  runSequenceModel,
  SeqBudgetError,
  SEQ_MAGIC,
  SEQ_MODEL_FORMAT,
  validateSeqManifest,
  type SeqManifest,
  type SeqModel,
  type SeqRunOptions,
  type SeqRunStats,
} from './model/seqNet.js';
export {
  loadSeqModelFromManifest,
  loadSeqModelFromUrl,
  parseSeqModelManifest,
  type SeqModelManifest,
} from './model/remoteSeqModel.js';
export type {
  GbdtModel,
  GbdtModelSpec,
  GbdtTreeSpec,
  GbdtCompiledTree,
  GbdtMeta,
  GbdtPrediction,
} from './model/gbdt.js';

import { buildDocumentSemanticBlocks } from './headingsAndLists.js';
import { inferPageFigures, inferStandaloneImageFigures, type FigureCaptionInput } from './figures.js';
import { partitionArtifactsAndFootnotes, type PagePartition } from './footnotesAndArtifacts.js';
import { inferMathExpression } from './math.js';
import {
  computeDocumentBodySize,
  extractOrderedLines,
  lineBBox,
  type VisualLine,
} from './layout.js';
import { detectTablesOnPage, stitchCrossPageTables } from './tables.js';
import { labelPageWidgets } from './widgets.js';
import type {
  PdfA11yBBox,
  PdfA11yBlockNode,
  PdfA11yDocument,
  PdfA11yDocumentInput,
  PdfA11yOptions,
  PdfA11yPageInput,
  PdfA11yPageResult,
  PdfA11ySummary,
} from './types.js';

const FIGURE_CAPTION_LINE_RE =
  /^(?:Figure|Fig\.?|Chart|Diagram|図|圖)\s*\d+[.:]?\s*.*/i;

function rowMajorTableSpanIds(
  table: Extract<PdfA11yBlockNode, { readonly kind: 'table' }>,
  page: PdfA11yPageInput,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const spanInCell = (cell: { readonly bbox: { readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number } }): void => {
    for (const s of page.spans) {
      if (s.hidden === true || s.isArtifact === true) continue;
      const cx = s.xPt + (s.widthPt ?? s.fontSizePt * 0.5) * 0.5;
      const cy = s.yPt;
      if (
        cx >= cell.bbox.x0 - 1 &&
        cx <= cell.bbox.x1 + 1 &&
        cy >= cell.bbox.y0 - 2 &&
        cy <= cell.bbox.y1 + 2 &&
        !seen.has(s.id)
      ) {
        seen.add(s.id);
        ids.push(s.id);
      }
    }
  };
  for (const row of table.rows) {
    for (const cell of row.cells) spanInCell(cell);
  }
  if (ids.length === 0) {
    for (const id of table.provenance.spanIds) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

function mergeSpanOrderWithTables(
  baseOrder: readonly string[],
  tables: readonly Extract<PdfA11yBlockNode, { readonly kind: 'table' }>[],
  page: PdfA11yPageInput,
): string[] {
  const tableIdSet = new Set<string>();
  const insertions: Array<{ readonly y: number; readonly ids: readonly string[] }> = [];
  for (const table of tables) {
    const ids = rowMajorTableSpanIds(table, page);
    for (const id of ids) tableIdSet.add(id);
    insertions.push({ y: table.provenance.bbox.y0, ids });
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const id of baseOrder) {
    if (!tableIdSet.has(id)) push(id);
  }
  for (const ins of [...insertions].sort((a, b) => a.y - b.y)) {
    let pos = out.findIndex((id) => {
      const sp = page.spans.find((s) => s.id === id);
      return sp !== undefined && sp.yPt >= ins.y - 1;
    });
    if (pos < 0) pos = out.length;
    const before = out.slice(0, pos);
    const after = out.slice(pos);
    out.length = 0;
    for (const id of before) push(id);
    for (const id of ins.ids) push(id);
    for (const id of after) push(id);
  }
  for (const s of page.spans) {
    if (s.hidden === true || s.isArtifact === true) continue;
    push(s.id);
  }
  return out;
}

function spanIdSet(block: PdfA11yBlockNode): ReadonlySet<string> {
  const ids = block.provenance.spanIds;
  return ids.length > 0 ? new Set(ids) : new Set<string>();
}

function isSubsetOf(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function interleavePageBlocks(
  semantic: readonly PdfA11yBlockNode[],
  tables: readonly Extract<PdfA11yBlockNode, { readonly kind: 'table' }>[],
  figures: readonly Extract<PdfA11yBlockNode, { readonly kind: 'figure' }>[],
  formulas: readonly Extract<PdfA11yBlockNode, { readonly kind: 'formula' }>[],
  footnotes: readonly Extract<PdfA11yBlockNode, { readonly kind: 'footnote' }>[],
): readonly PdfA11yBlockNode[] {
  const figureSpanSets = figures.map((f) => spanIdSet(f));
  const filtered = semantic.filter((b) => {
    if (b.kind !== 'paragraph' && b.kind !== 'code-block') return true;
    const ids = spanIdSet(b);
    return !figureSpanSets.some((fig) => isSubsetOf(ids, fig));
  });

  // `filtered` is already in column-aware reading order (XY-cut: left column, then right column).
  // A global y-sort would interleave the columns paragraph-by-paragraph on every multi-column page,
  // so tables / figures / formulas are *inserted* into that sequence instead of re-sorting it.
  const inserted: PdfA11yBlockNode[] = [...tables, ...figures, ...formulas].sort(
    (a, b) => a.provenance.bbox.y0 - b.provenance.bbox.y0 || a.provenance.bbox.x0 - b.provenance.bbox.x0,
  );
  const out: PdfA11yBlockNode[] = [...filtered];
  for (const x of inserted) out.splice(insertionIndex(out, x), 0, x);
  return [...out, ...footnotes];
}

function horizontalOverlapFraction(a: PdfA11yBBox, b: PdfA11yBBox): number {
  const overlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const narrower = Math.min(a.x1 - a.x0, b.x1 - b.x0);
  return narrower > 0 ? Math.max(0, overlap) / narrower : 0;
}

/**
 * Where a non-text block (table / figure / formula) belongs in an already column-ordered sequence:
 * right after the last block above it that shares its horizontal extent (same column or a full-width
 * band), else just before the first block below it that does, else by plain y-order.
 */
function insertionIndex(sequence: readonly PdfA11yBlockNode[], x: PdfA11yBlockNode): number {
  const xb = x.provenance.bbox;
  let lastAbove = -1;
  let firstBelow = -1;
  for (let i = 0; i < sequence.length; i++) {
    const b = (sequence[i] as PdfA11yBlockNode).provenance.bbox;
    if (horizontalOverlapFraction(xb, b) < 0.3) continue;
    if (b.y0 <= xb.y0) lastAbove = i;
    else if (firstBelow < 0) firstBelow = i;
  }
  if (lastAbove >= 0) {
    return lastAbove + 1;
  }
  if (firstBelow >= 0) return firstBelow;
  const next = sequence.findIndex((b) => b.provenance.bbox.y0 > xb.y0);
  return next < 0 ? sequence.length : next;
}

function countInferredArtifacts(partitions: readonly PagePartition[]): number {
  let n = 0;
  for (const p of partitions) {
    for (const a of p.artifacts) {
      if (a.provenance.source === 'inferred') n += 1;
    }
  }
  return n;
}

function countInferredFootnotes(partitions: readonly PagePartition[]): number {
  let n = 0;
  for (const p of partitions) {
    for (const f of p.footnotes) {
      if (f.provenance.source === 'inferred') n += 1;
    }
  }
  return n;
}

/** Runs layout, semantic, table, figure, widget and artifact inference across a document. */
export function inferPdfAccessibility(
  doc: PdfA11yDocumentInput,
  options: PdfA11yOptions = {},
): PdfA11yDocument {
  const filterRunningArtifacts = options.filterRunningArtifacts ?? true;
  const detectTables = options.inferTables ?? true;
  const inferFigures = options.inferFigures ?? true;
  const inferWidgetLabels = options.inferWidgetLabels ?? true;

  let bodySizePt = computeDocumentBodySize(doc.pages);
  if (!(bodySizePt > 0)) bodySizePt = 11;

  const pageLines: VisualLine[][] = [];
  const pageSpanOrders: string[][] = [];
  const pageTables: Array<Extract<PdfA11yBlockNode, { readonly kind: 'table' }>[]> = [];
  const pageMultiColumn: boolean[] = [];
  let tablesInferred = 0;
  let multiColumnPages = 0;

  for (const page of doc.pages) {
    let consumed: ReadonlySet<string> = new Set<string>();
    let tables: readonly Extract<PdfA11yBlockNode, { readonly kind: 'table' }>[] = [];
    if (detectTables) {
      const detected = detectTablesOnPage(page, bodySizePt);
      tables = detected.tables;
      consumed = detected.consumedSpanIds;
      tablesInferred += tables.length;
    }
    const { lines, multiColumn, spanOrder } = extractOrderedLines(page, consumed);
    if (multiColumn) multiColumnPages += 1;
    pageMultiColumn.push(multiColumn);
    pageLines.push([...lines]);
    pageSpanOrders.push(mergeSpanOrderWithTables(spanOrder, tables, page));
    pageTables.push([...tables]);
  }

  stitchCrossPageTables(doc.pages, pageTables);

  const partitions = partitionArtifactsAndFootnotes(doc.pages, pageLines, bodySizePt, {
    filterRunningArtifacts,
  });
  const artifactsFiltered = countInferredArtifacts(partitions);
  const footnotesInferred = countInferredFootnotes(partitions);

  const sem = buildDocumentSemanticBlocks(
    doc.pages,
    partitions.map((p) => p.contentLines),
    bodySizePt,
    {
      noteRefs: partitions.map((p) => p.noteRefs),
      ...(doc.outline !== undefined && doc.outline.length > 0 ? { outline: doc.outline } : {}),
    },
  );

  const pages: PdfA11yPageResult[] = [];
  let formLabelsInferred = 0;
  let figuresInferred = 0;

  for (let i = 0; i < doc.pages.length; i++) {
    const page = doc.pages[i] as PdfA11yPageInput;
    const partition = partitions[i];
    const tables = pageTables[i] ?? [];

    let figures: Extract<PdfA11yBlockNode, { readonly kind: 'figure' }>[] = [];
    let formulaBlocks: Extract<PdfA11yBlockNode, { readonly kind: 'formula' }>[] = [];
    if (inferFigures && partition !== undefined) {
      const captionInputs: FigureCaptionInput[] = [];
      for (const line of partition.contentLines) {
        const text = line.text.trim();
        if (!FIGURE_CAPTION_LINE_RE.test(text)) continue;
        captionInputs.push({
          text: line.text,
          bbox: lineBBox(line),
          spanIds: line.spans.map((s) => s.id),
        });
      }
      figures = [...inferPageFigures(page, captionInputs)];
      const consumedImages = new Set<string>();
      for (const fig of figures) {
        const b = fig.provenance.bbox;
        for (const img of page.images ?? []) {
          const cx = (img.bbox.x0 + img.bbox.x1) * 0.5;
          const cy = (img.bbox.y0 + img.bbox.y1) * 0.5;
          if (cx >= b.x0 - 2 && cx <= b.x1 + 2 && cy >= b.y0 - 2 && cy <= b.y1 + 2) {
            consumedImages.add(img.id);
          }
        }
      }
      figures = [...figures, ...inferStandaloneImageFigures(page, consumedImages)];
      figuresInferred += figures.length;
    }

    const math = inferMathExpression(page.spans, page.graphics ?? []);
    formulaBlocks = math
      .filter((expr) => expr.display === 'block')
      .map((expr) => ({
        kind: 'formula' as const,
        mathml: expr.mathml,
        ariaLabel: expr.ariaLabel,
        display: expr.display,
        provenance: {
          source: 'inferred' as const,
          confidence: expr.confidence,
          rule: 'display-math-cluster',
          pageNumber: page.pageNumber,
          bbox: expr.bbox,
          spanIds: [...expr.spanIds],
        },
      }));

    const widgets = inferWidgetLabels ? labelPageWidgets(page) : [];
    if (inferWidgetLabels) {
      formLabelsInferred += widgets.filter((w) => w.source === 'inferred' && w.confidence >= 0.5).length;
    }

    const blocks = interleavePageBlocks(
      sem.blocksByPage[i] ?? [],
      tables,
      figures,
      formulaBlocks,
      partition?.footnotes ?? [],
    );

    pages.push({
      pageNumber: page.pageNumber,
      widthPt: page.widthPt,
      heightPt: page.heightPt,
      multiColumn: pageMultiColumn[i] ?? false,
      blocks,
      artifacts: partition?.artifacts ?? [],
      widgets,
      figures,
      footnotes: partition?.footnotes ?? [],
      spanOrder: pageSpanOrders[i] ?? [],
      ...(math.length > 0 ? { math } : {}),
    });
  }

  const totalInferred =
    multiColumnPages
    + artifactsFiltered
    + sem.headingsInferred
    + sem.listsInferred
    + tablesInferred
    + footnotesInferred
    + sem.codeBlocksInferred
    + formLabelsInferred
    + figuresInferred;

  let source: PdfA11ySummary['source'];
  if (doc.tagged === true && totalInferred === 0) source = 'struct-tree';
  else if (doc.tagged === true && totalInferred > 0) source = 'hybrid';
  else source = 'inferred';

  const summary: PdfA11ySummary = {
    source,
    multiColumnPages,
    artifactsFiltered,
    headingsInferred: sem.headingsInferred,
    listsInferred: sem.listsInferred,
    tablesInferred,
    codeBlocksInferred: sem.codeBlocksInferred,
    footnotesInferred,
    formLabelsInferred,
    figuresInferred,
  };

  return {
    ...(doc.title !== undefined ? { title: doc.title } : {}),
    ...(doc.lang !== undefined ? { lang: doc.lang } : {}),
    pages,
    summary,
  };
}export {
  normalizeForTextModel,
  parseTextModel,
  scoreTextModel,
  textModelBuckets,
  textModelFeatures,
  type TextModel,
  type TextModelJson,
} from './model/textModel.js';
