import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  computeDocumentIntegrity,
  parseDocument,
  parsePdf,
  validateDocumentIR,
  type PdfDocumentIR,
} from '@office-document-viewer/core';
import { formatApaCitation, formatBibTeX } from '../citation';
import { detectMetricTwinFamilies } from '../metricFonts';
import { buildPdfOutline, pdfPageDomId } from '../outline';
import { pdfToMarkdown } from '../pdfExport';

const SAMPLE = fileURLToPath(
  new URL('../../../public/samples/iso-32000-pdf-showcase.pdf', import.meta.url),
);

function loadShowcase(): PdfDocumentIR {
  const doc = parsePdf(new Uint8Array(readFileSync(SAMPLE)));
  return doc;
}

describe('showcase PDF sample', () => {
  const doc = loadShowcase();

  it('starts with a PDF 1.7 header and parses to a valid fixed-page IR', () => {
    expect(readFileSync(SAMPLE).subarray(0, 8).toString('latin1')).toBe('%PDF-1.7');
    expect(() => validateDocumentIR(doc)).not.toThrow();
    expect(doc.kind).toBe('pdf');
    expect(doc.format).toBe('pdf');
    expect(doc.pdfVersion).toBe('1.7');
    expect(doc.pages).toHaveLength(3);
    expect(doc.pages.every((page) => page.widthPt === 612 && page.heightPt === 792)).toBe(true);
    expect(computeDocumentIntegrity(doc).grade).toBe('verified');
  });

  it('is detected by the generic loader entry point', () => {
    expect(parseDocument(new Uint8Array(readFileSync(SAMPLE))).kind).toBe('pdf');
  });

  it('reads /Info metadata', () => {
    expect(doc.metadata.title).toBe('ISO 32000 PDF Showcase');
    expect(doc.metadata.author).toBe('Office Document Viewer Contributors');
  });

  it('exposes vector paths, links and read-only form fields', () => {
    expect(doc.pages[1]!.paths.length).toBeGreaterThan(10);
    const links = doc.pages[0]!.annotations.filter((a) => a.kind === 'link');
    expect(links.some((a) => a.href?.startsWith('https://www.iso.org/'))).toBe(true);
    expect(links.some((a) => a.targetPage === 3)).toBe(true);
    const widgets = doc.pages[2]!.annotations.filter((a) => a.kind === 'widget');
    expect(widgets.map((w) => w.fieldName)).toEqual(['project_name', 'format_version', 'approved']);
    expect(widgets.find((w) => w.fieldName === 'project_name')?.readOnly).toBeUndefined();
    expect(widgets.find((w) => w.fieldName === 'format_version')?.readOnly).toBe(true);
    expect(widgets.find((w) => w.fieldName === 'approved')?.fieldType).toBe('checkbox');
  });
});

describe('PDF outline', () => {
  const doc = loadShowcase();

  it('flattens /Outlines bookmarks with depth and page targets', () => {
    const outline = buildPdfOutline(doc);
    expect(outline.map((item) => [item.level, item.text, item.targetPage])).toEqual([
      [1, '1. Document Structure', 1],
      [2, '1.2 Navigation', 1],
      [1, '2. Vector Graphics', 2],
      [1, '3. Interactive Forms', 3],
    ]);
    expect(new Set(outline.map((item) => item.id)).size).toBe(outline.length);
  });

  it('falls back to page headings when the document has no bookmarks', () => {
    const { outlines: _outlines, ...rest } = doc;
    const outline = buildPdfOutline(rest as PdfDocumentIR);
    expect(outline.length).toBeGreaterThan(0);
    expect(outline.every((item) => item.targetPage !== undefined)).toBe(true);
  });

  it('names rendered pages with a stable DOM id', () => {
    expect(pdfPageDomId(3)).toBe('odv-pdf-page-3');
  });
});

describe('PDF fonts, citation and export', () => {
  const doc = loadShowcase();

  it('detects fonts without throwing', () => {
    expect(() => detectMetricTwinFamilies(doc)).not.toThrow();
    const arial = {
      ...doc,
      fonts: [],
      pages: [
        {
          ...doc.pages[0]!,
          textSpans: [{ text: 'x', xPt: 0, yPt: 0, fontSizePt: 10, fontFamily: 'Arial' }],
        },
      ],
    } as PdfDocumentIR;
    expect(detectMetricTwinFamilies(arial)).toContain('arimo');
  });

  it('formats citations with the PDF label', () => {
    expect(formatBibTeX(doc)).toContain('note = {PDF document}');
    expect(formatApaCitation(doc)).toContain('[PDF document]');
  });

  it('exports Markdown from the reconstructed page blocks', () => {
    const markdown = pdfToMarkdown(doc, { includeFrontmatter: true });
    expect(markdown).toContain('ISO 32000 PDF Showcase');
    expect(markdown).toContain('Document Structure');
  });
});
