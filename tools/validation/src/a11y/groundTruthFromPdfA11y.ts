/**
 * Build closed-loop-style ground truth from an inferred PDF accessibility document,
 * optionally keeping only author-tagged structure (`struct-tree:*` / `source: author`).
 */
import type { PdfA11yBlockNode, PdfA11yDocument } from '../../../../packages/pdf-a11y/src/types.js';

import {
  normalizeA11yText,
  stripListMarker,
  unionBodyGrams,
  type A11yBodyBlock,
  type A11yGroundTruth,
  type A11yHeading,
  type A11yListItem as GtListItem,
  type A11yTable,
  type A11yTableAdjacency,
  type A11yTableCell,
} from './extractGroundTruth.js';
import { tableRowAdjacencies } from './metrics.js';
import type { PdfA11yTableRow } from '../../../../packages/pdf-a11y/src/types.js';

function authorStructuralBlock(block: PdfA11yBlockNode): boolean {
  const p = block.provenance;
  if (p.source === 'author') return true;
  return p.rule.startsWith('struct-tree:') || p.rule === 'pdf-outline';
}

function authorListItem(item: { readonly provenance: { readonly source: string; readonly rule: string } }): boolean {
  const p = item.provenance;
  if (p.source === 'author') return true;
  return p.rule.startsWith('struct-tree:');
}

function cellsFromRows(rows: readonly PdfA11yTableRow[]): A11yTableCell[] {
  const out: A11yTableCell[] = [];
  rows.forEach((row, r) => {
    let c = 0;
    for (const cell of row.cells) {
      const colSpan = Math.max(1, cell.colSpan ?? 1);
      out.push({
        row: r,
        col: c,
        text: normalizeA11yText(cell.text),
        isHeader: cell.isHeader || row.isHeaderRow,
      });
      c += colSpan;
    }
  });
  return out;
}

/** Maps an inferred document into benchmark ground truth (optionally author-only). */
export function groundTruthFromPdfA11yDocument(
  doc: PdfA11yDocument,
  options: { readonly authorOnly?: boolean } = {},
): A11yGroundTruth {
  const authorOnly = options.authorOnly === true;
  const bodyBlocks: A11yBodyBlock[] = [];
  const headings: A11yHeading[] = [];
  const listItems: GtListItem[] = [];
  const tables: A11yTable[] = [];
  const footnotes: string[] = [];
  const codeBlocks: string[] = [];

  let listContainer = 0;
  for (const page of doc.pages) {
    for (const block of page.blocks) {
      if (authorOnly && !authorStructuralBlock(block)) continue;
      if (block.kind === 'heading') {
        const text = normalizeA11yText(block.text);
        if (text !== '') {
          headings.push({ text, level: block.level });
          bodyBlocks.push({ kind: 'heading', text });
        }
        continue;
      }
      if (block.kind === 'paragraph') {
        const text = normalizeA11yText(block.text);
        if (text !== '') bodyBlocks.push({ kind: 'paragraph', text });
        continue;
      }
      if (block.kind === 'list') {
        const listId = `L${listContainer}`;
        for (const item of block.items) {
          if (authorOnly && !authorListItem(item)) continue;
          const text = normalizeA11yText(stripListMarker(item.text, item.markerText));
          if (text === '') continue;
          listItems.push({
            text,
            ordered: block.ordered,
            level: item.level,
            listId,
          });
          bodyBlocks.push({ kind: 'list', text });
        }
        listContainer += 1;
        continue;
      }
      if (block.kind === 'table') {
        const cells = cellsFromRows(block.rows);
        const adjacencies = tableRowAdjacencies(block.rows) as A11yTableAdjacency[];
        if (cells.length > 0) {
          tables.push({ cells, adjacencies });
          bodyBlocks.push({
            kind: 'table',
            text: cells.map((c) => c.text).join(' '),
          });
        }
        continue;
      }
      if (block.kind === 'code-block') {
        const text = normalizeA11yText(block.text);
        if (text !== '') {
          codeBlocks.push(text);
          bodyBlocks.push({ kind: 'code', text });
        }
        continue;
      }
      if (block.kind === 'footnote') {
        const text = normalizeA11yText(block.text);
        if (text !== '') footnotes.push(text);
      }
    }
    for (const note of page.footnotes) {
      if (authorOnly && !authorStructuralBlock(note)) continue;
      const text = normalizeA11yText(note.text);
      if (text !== '') footnotes.push(text);
    }
  }

  const bodyTexts = bodyBlocks.map((b) => b.text);
  return {
    bodyBlocks,
    body4Grams: unionBodyGrams(bodyTexts),
    headings,
    listItems,
    tables,
    footnotes,
    codeBlocks,
    headerFooterTemplates: [],
  };
}

/** Minimum author-tagged headings + list items + tables to treat tags as usable ground truth. */
export function taggedGroundTruthIsUsable(gt: A11yGroundTruth): boolean {
  return gt.headings.length + gt.listItems.length + gt.tables.length >= 3;
}