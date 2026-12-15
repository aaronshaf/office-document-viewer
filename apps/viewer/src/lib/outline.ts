import type { BlockNode, InlineNode, PdfDocumentIR } from '@office-document-viewer/core';
import type { OutlineItem } from '@office-document-viewer/renderer';

/** One entry of the Outline sidebar for a fixed-page PDF: a flat, depth-annotated bookmark list. */
export interface PdfOutlineEntry extends OutlineItem {
  /** 1-based page that the bookmark or heading jumps to. */
  readonly targetPage?: number;
  /** Sanitized external destination (`/URI` action) when the bookmark has no page target. */
  readonly href?: string;
}

/** DOM id of a rendered PDF page, used as the scroll target for bookmarks and the page picker. */
export function pdfPageDomId(pageNumber: number): string {
  return `odv-pdf-page-${pageNumber}`;
}

function clampLevel(depth: number): OutlineItem['level'] {
  return Math.max(1, Math.min(6, depth)) as OutlineItem['level'];
}

function inlineText(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text') {
      out += node.text;
    } else if ('children' in node && Array.isArray(node.children)) {
      out += inlineText(node.children as readonly InlineNode[]);
    }
  }
  return out;
}

function headingText(block: BlockNode): string {
  return block.kind === 'paragraph' ? inlineText(block.children).replace(/\s+/g, ' ').trim() : '';
}

/**
 * Builds the Outline entries for a PDF. Document `/Outlines` bookmarks win, flattened depth-first with their
 * nesting preserved as `level`. Without bookmarks, the reading-order heading paragraphs of each page are used.
 */
export function buildPdfOutline(doc: PdfDocumentIR): PdfOutlineEntry[] {
  const entries: PdfOutlineEntry[] = [];
  const visit = (items: NonNullable<PdfDocumentIR['outlines']>, depth: number): void => {
    for (const item of items) {
      const text = item.title.replace(/\s+/g, ' ').trim();
      if (text !== '') {
        entries.push({
          id: `odv-pdf-outline-${entries.length}`,
          level: clampLevel(depth),
          text,
          ...(item.targetPage !== undefined ? { targetPage: item.targetPage } : {}),
          ...(item.href !== undefined ? { href: item.href } : {}),
        });
      }
      visit(item.children, depth + 1);
    }
  };
  visit(doc.outlines ?? [], 1);
  if (entries.length > 0) {
    return entries;
  }

  for (const page of doc.pages) {
    for (const block of page.blocks) {
      if (block.kind !== 'paragraph' || block.headingLevel === undefined) {
        continue;
      }
      const text = headingText(block);
      if (text !== '') {
        entries.push({
          id: `odv-pdf-outline-${entries.length}`,
          level: clampLevel(block.headingLevel),
          text,
          targetPage: page.pageNumber,
        });
      }
    }
  }
  return entries;
}
