/**
 * Per-line heuristic role labels (pre-GBDT), aligned with `inferPdfAccessibility` blocks.
 */
import { buildDocumentSemanticBlocks } from '../headingsAndLists.js';
import { inferPageFigures, inferStandaloneImageFigures, type FigureCaptionInput } from '../figures.js';
import { partitionArtifactsAndFootnotes } from '../footnotesAndArtifacts.js';
import { computeDocumentBodySize, extractOrderedLines, lineBBox, type VisualLine } from '../layout.js';
import { detectTablesOnPage, stitchCrossPageTables } from '../tables.js';
import type {
  PdfA11yBlockNode,
  PdfA11yDocumentInput,
  PdfA11yOptions,
  PdfA11yOutlineEntry,
  PdfA11yPageInput,
} from '../types.js';
import { headingLevelToLineRole, type LineRoleLabel } from './lineRoleLabels.js';

const FIGURE_CAPTION_LINE_RE =
  /^(?:Figure|Fig\.?|Chart|Diagram|図|圖)\s*\d+[.:]?\s*.*/i;

export interface LineRoleAssignment {
  readonly label: LineRoleLabel;
  /** Heuristic confidence in [0, 1] for {@link computeLineFeatures}. */
  readonly confidence: number;
}

export interface DocumentLineRoleAnalysis {
  readonly bodySizePt: number;
  readonly pageLines: readonly (readonly VisualLine[])[];
  readonly rolesByPage: readonly (readonly LineRoleAssignment[])[];
  readonly headingTiers: readonly { readonly size: number; readonly bold: boolean; readonly level: number }[];
  readonly tableSpanIds: ReadonlySet<string>;
  readonly pages: readonly PdfA11yPageInput[];
  /** Author bookmarks (`/Outlines`) when the input carries them (absent for stripped round-trip PDFs). */
  readonly outline?: readonly PdfA11yOutlineEntry[];
}

function spanIdsOfLine(line: VisualLine): string[] {
  return line.spans.map((s) => s.id);
}

function lineSharesSpan(a: VisualLine, spanId: string): boolean {
  return a.spans.some((s) => s.id === spanId);
}

function blockKindToRole(block: PdfA11yBlockNode): { label: LineRoleLabel; confidence: number } {
  const conf = block.provenance.confidence ?? 0.75;
  switch (block.kind) {
    case 'heading':
      return { label: headingLevelToLineRole(block.level), confidence: conf };
    case 'list':
      return { label: 'list_item', confidence: conf };
    case 'code-block':
      return { label: 'code', confidence: conf };
    case 'paragraph':
      return { label: 'body', confidence: conf };
    case 'footnote':
      return { label: 'footnote', confidence: conf };
    case 'figure':
      return { label: 'caption', confidence: conf };
    case 'formula':
      return { label: 'formula', confidence: conf };
    case 'table':
      return { label: 'table_cell', confidence: conf };
    default:
      return { label: 'other', confidence: 0.5 };
  }
}

function roleForLineInBlocks(
  line: VisualLine,
  blocks: readonly PdfA11yBlockNode[],
): LineRoleAssignment | undefined {
  const ids = new Set(spanIdsOfLine(line));
  if (ids.size === 0) return undefined;
  let best: LineRoleAssignment | undefined;
  let bestOverlap = 0;
  for (const block of blocks) {
    let overlap = 0;
    for (const sid of block.provenance.spanIds) {
      if (ids.has(sid)) overlap += 1;
    }
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = blockKindToRole(block);
    }
  }
  return bestOverlap > 0 ? best : undefined;
}

function captionRole(line: VisualLine): LineRoleAssignment | undefined {
  const text = line.text.trim();
  if (!FIGURE_CAPTION_LINE_RE.test(text)) return undefined;
  return { label: 'caption', confidence: 0.85 };
}

/** Runs the same layout/semantic pipeline as inference and assigns a heuristic label to every visual line. */
export function analyzeDocumentLineRoles(
  doc: PdfA11yDocumentInput,
  options: PdfA11yOptions = {},
): DocumentLineRoleAnalysis {
  const filterRunningArtifacts = options.filterRunningArtifacts ?? true;
  const detectTables = options.inferTables ?? true;
  const inferFigures = options.inferFigures ?? true;

  let bodySizePt = computeDocumentBodySize(doc.pages);
  if (!(bodySizePt > 0)) bodySizePt = 11;

  const pageLines: VisualLine[][] = [];
  const pageTables: Array<Extract<PdfA11yBlockNode, { readonly kind: 'table' }>[]> = [];
  const tableSpanIds = new Set<string>();

  for (const page of doc.pages) {
    let consumed: ReadonlySet<string> = new Set<string>();
    let tables: readonly Extract<PdfA11yBlockNode, { readonly kind: 'table' }>[] = [];
    if (detectTables) {
      const detected = detectTablesOnPage(page, bodySizePt);
      tables = detected.tables;
      consumed = detected.consumedSpanIds;
      for (const t of tables) {
        for (const sid of t.provenance.spanIds) tableSpanIds.add(sid);
      }
    }
    const { lines } = extractOrderedLines(page, consumed);
    pageLines.push([...lines]);
    pageTables.push([...tables]);
  }

  stitchCrossPageTables(doc.pages, pageTables);

  const partitions = partitionArtifactsAndFootnotes(doc.pages, pageLines, bodySizePt, {
    filterRunningArtifacts,
  });

  const sem = buildDocumentSemanticBlocks(
    doc.pages,
    partitions.map((p) => p.contentLines),
    bodySizePt,
    {
      noteRefs: partitions.map((p) => p.noteRefs),
      ...(doc.outline !== undefined && doc.outline.length > 0 ? { outline: doc.outline } : {}),
    },
  );

  const rolesByPage: LineRoleAssignment[][] = [];

  for (let p = 0; p < doc.pages.length; p++) {
    const lines = pageLines[p] ?? [];
    const partition = partitions[p];
    const page = doc.pages[p] as PdfA11yPageInput;
    const tables = pageTables[p] ?? [];

    const blocks: PdfA11yBlockNode[] = [...(sem.blocksByPage[p] ?? []), ...tables];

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
      const figures = [...inferPageFigures(page, captionInputs), ...inferStandaloneImageFigures(page, new Set())];
      blocks.push(...figures);
    }

    if (partition !== undefined) {
      blocks.push(...partition.footnotes);
    }

    const artifactLines = new Set<VisualLine>();
    for (const art of partition?.artifacts ?? []) {
      for (const sid of art.provenance.spanIds) {
        for (const line of lines) {
          if (lineSharesSpan(line, sid)) artifactLines.add(line);
        }
      }
    }

    const pageRoles: LineRoleAssignment[] = [];
    for (const line of lines) {
      if (artifactLines.has(line)) {
        pageRoles.push({ label: 'artifact', confidence: 0.9 });
        continue;
      }
      const tableHit = line.spans.some((s) => tableSpanIds.has(s.id));
      if (tableHit) {
        pageRoles.push({ label: 'table_cell', confidence: 0.8 });
        continue;
      }
      const cap = captionRole(line);
      if (cap !== undefined) {
        pageRoles.push(cap);
        continue;
      }
      const fromBlock = roleForLineInBlocks(line, blocks);
      pageRoles.push(fromBlock ?? { label: 'body', confidence: 0.55 });
    }
    rolesByPage.push(pageRoles);
  }

  return {
    bodySizePt,
    pageLines,
    rolesByPage,
    headingTiers: sem.headingTiers,
    tableSpanIds,
    pages: doc.pages,
    ...(doc.outline !== undefined && doc.outline.length > 0 ? { outline: doc.outline } : {}),
  };
}