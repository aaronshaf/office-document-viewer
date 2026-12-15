import type {
  BlockNode,
  InlineNode,
  OfficeDocumentIR,
  PdfDocumentIR,
} from '@office-document-viewer/core';
import {
  exportDocumentToMarkdown as exportCoreDocumentToMarkdown,
  exportGridToMarkdownTable,
  type MarkdownExportOptions,
} from '@office-document-viewer/core';

export type { MarkdownExportOptions };

function inlineToMarkdown(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
        out += formatRun(node.text, node.style.bold === true, node.style.italic === true);
        break;
      case 'hyperlink':
        out += `[${inlineToMarkdown(node.children)}](${node.href})`;
        break;
      case 'image':
        out += `![${node.alt}](${node.assetId})`;
        break;
      case 'break':
        out += node.breakType === 'line' ? '\n' : '\n\n';
        break;
      case 'tab':
        out += ' ';
        break;
      case 'field':
        out += node.fallbackText;
        break;
      case 'math':
        out += node.fallbackText;
        break;
      case 'ruby':
        out += `${inlineToMarkdown(node.base)}(${node.annotation})`;
        break;
      default:
        break;
    }
  }
  return out;
}

function formatRun(text: string, bold: boolean, italic: boolean): string {
  if (text === '') {
    return '';
  }
  let t = text;
  if (bold) {
    t = `**${t}**`;
  }
  if (italic) {
    t = `*${t}*`;
  }
  return t;
}

function blocksToMarkdown(blocks: readonly BlockNode[]): string {
  const lines: string[] = [];
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      const body = inlineToMarkdown(block.children);
      if (block.headingLevel !== undefined) {
        lines.push(`${'#'.repeat(block.headingLevel)} ${body}`.trimEnd());
      } else if (block.list !== undefined) {
        const indent = '  '.repeat(Math.max(0, block.list.level));
        const marker = block.list.ordered ? '1. ' : '- ';
        lines.push(`${indent}${marker}${body}`);
      } else if (body !== '') {
        lines.push(body);
      }
    } else if (block.kind === 'table') {
      const grid = block.rows.map((row) =>
        row.cells.map((cell) =>
          cell.blocks
            .map((b) => (b.kind === 'paragraph' ? inlineToMarkdown(b.children) : ''))
            .join(' ')
            .trim(),
        ),
      );
      const table = exportGridToMarkdownTable(grid);
      if (table !== '') {
        lines.push('', table, '');
      }
    } else if (block.kind === 'pageBreak') {
      lines.push('');
    }
  }
  return lines.join('\n').trim();
}

function exportPdfToMarkdown(doc: PdfDocumentIR): string {
  const parts: string[] = [];
  if (doc.metadata.title !== undefined && doc.metadata.title.trim() !== '') {
    parts.push(`# ${doc.metadata.title}`, '');
  }
  for (const page of doc.pages) {
    const heading = page.label !== undefined && page.label !== '' ? page.label : `Page ${page.pageNumber}`;
    parts.push(`## ${heading}`, '');
    if (page.blocks.length > 0) {
      const md = blocksToMarkdown(page.blocks);
      if (md !== '') {
        parts.push(md, '');
      }
    } else {
      const text = page.textSpans
        .map((span) => span.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text !== '') {
        parts.push(text, '');
      }
      for (const img of page.images) {
        parts.push(`![${img.alt ?? ''}](${img.assetId})`);
      }
    }
  }
  return parts.join('\n').trimEnd();
}

/**
 * Exports an office document to Markdown. PDF pages use reconstructed blocks when present,
 * otherwise positioned text spans.
 */
export function exportDocumentToMarkdown(
  doc: OfficeDocumentIR,
  options: MarkdownExportOptions = {},
): string {
  if (doc.kind === 'pdf') {
    return exportPdfToMarkdown(doc);
  }
  return exportCoreDocumentToMarkdown(doc, options);
}
