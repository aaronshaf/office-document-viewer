import {
  exportDocumentToMarkdown,
  type FlowDocumentIR,
  type PdfDocumentIR,
} from '@office-document-viewer/core';

/**
 * Markdown export for fixed-page PDFs. The reading-order paragraph blocks reconstructed for each page are
 * concatenated in page order and handed to the flow-document Markdown writer, which only reads `sections[].blocks`,
 * `fonts`, `metadata` and `footnotes`.
 */
export function pdfToMarkdown(
  doc: PdfDocumentIR,
  options: { readonly includeFrontmatter?: boolean } = {},
): string {
  const flow = {
    ...doc,
    kind: 'flow',
    format: 'docx',
    sections: doc.pages.map((page) => ({ blocks: page.blocks })),
    footnotes: {},
  } as unknown as FlowDocumentIR;
  return exportDocumentToMarkdown(flow, options);
}
