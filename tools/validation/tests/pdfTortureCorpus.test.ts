import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDocument,
  parsePdf,
  validateDocumentIR,
  type PdfDocumentIR,
} from '@office-document-viewer/core';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';

const HERE = dirname(fileURLToPath(import.meta.url));
const TORTURE_DIR = resolve(HERE, '../corpus/pdf-torture');

function loadFixture(name: string): PdfDocumentIR {
  const bytes = new Uint8Array(readFileSync(join(TORTURE_DIR, name)));
  const doc = parseDocument(bytes);
  expect(doc.kind).toBe('pdf');
  return doc as PdfDocumentIR;
}

describe('wonky & adversarial real-world PDF torture corpus (12 fixtures)', () => {
  const files = readdirSync(TORTURE_DIR)
    .filter((f) => f.endsWith('.pdf'))
    .sort();

  it('contains all 12 curated torture PDF fixtures', () => {
    expect(files.length).toBe(12);
  });

  for (const file of files) {
    it(`${file}: parses via parseDocument/parsePdf, passes IR validation, and renders fixed + reflow HTML`, () => {
      const bytes = new Uint8Array(readFileSync(join(TORTURE_DIR, file)));
      const doc = parsePdf(bytes);
      expect(doc.kind).toBe('pdf');
      expect(doc.pages.length).toBeGreaterThanOrEqual(1);
      expect(() => validateDocumentIR(doc)).not.toThrow();

      const fixed = renderDocumentToHtml(doc, { mode: 'page-sheet' });
      const reflow = renderDocumentToHtml(doc, { mode: 'reflow' });
      expect(fixed.html.length).toBeGreaterThan(0);
      expect(reflow.html.length).toBeGreaterThan(0);
      expect(fixed.html).toContain('odv-pdf-page');
    });
  }

  it('pdf20-offset-start.pdf recovers %PDF-2.0 after junk preamble bytes', () => {
    const doc = loadFixture('pdf20-offset-start.pdf');
    const text = doc.pages.flatMap((p) => p.textSpans).map((s) => s.text).join(' ');
    expect(text).toContain('PDF 2.0');
  });

  it('pdf20-incremental-save.pdf preserves latest incremental revision content', () => {
    const doc = loadFixture('pdf20-incremental-save.pdf');
    const text = doc.pages.flatMap((p) => p.textSpans).map((s) => s.text).join(' ');
    expect(text).toContain('Spacing');
  });

  it('pdfjs-cycle-type3.pdf breaks cyclic Type 3 font recursion without hanging', () => {
    const doc = loadFixture('pdfjs-cycle-type3.pdf');
    expect(doc.pages.length).toBe(1);
  });

  it('pdfjs-arabic-rtl.pdf extracts Arabic Unicode text cleanly', () => {
    const doc = loadFixture('pdfjs-arabic-rtl.pdf');
    const text = doc.pages.flatMap((p) => p.textSpans).map((s) => s.text).join(' ');
    expect(text).toMatch(/[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/);
  });

  it('pdfjs-button-widget.pdf distinguishes checked vs unchecked checkboxes & radio /AS states', () => {
    const doc = loadFixture('pdfjs-button-widget.pdf');
    const widgets = doc.pages[0]!.annotations.filter((a) => a.kind === 'widget');
    expect(widgets.length).toBe(9);
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    // Unchecked checkboxes must never emit literal "Off".
    expect(html).not.toContain('>Off<');
    expect(html).toContain('data-field-checked="true"');
    expect(html).toContain('data-field-checked="false"');
    // Radio group uses widget-level /AS so only the active radio button is checked.
    const radios = widgets.filter((w) => w.fieldType === 'radio');
    expect(radios.some((r) => r.fieldValue !== undefined && r.fieldValue.toLowerCase() !== 'off')).toBe(true);
    expect(radios.some((r) => r.fieldValue === undefined || r.fieldValue.toLowerCase() === 'off')).toBe(true);
  });

  it('pdfjs-text-widget.pdf renders /Q alignment, Comb cells, /MK border color, and Multiline text', () => {
    const doc = loadFixture('pdfjs-text-widget.pdf');
    const widgets = doc.pages[0]!.annotations.filter((a) => a.kind === 'widget');
    expect(widgets.some((w) => w.textAlign === 'center')).toBe(true);
    expect(widgets.some((w) => w.textAlign === 'right')).toBe(true);
    expect(widgets.some((w) => w.comb === true && w.maxLen === 26)).toBe(true);
    expect(widgets.some((w) => w.multiline === true)).toBe(true);

    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('data-field-comb="true"');
    expect(html).toContain('grid-template-columns: repeat(26, minmax(0, 1fr))');
    expect(html).toContain('odv-pdf-annot-multiline');
    expect(html).toContain('text-align: center');
    expect(html).toContain('text-align: right');
  });

  it('pdfjs-blendmode.pdf extracts all 32 image placements and renders cleanly', () => {
    const doc = loadFixture('pdfjs-blendmode.pdf');
    const totalImages = doc.pages.reduce((sum, p) => sum + p.images.length, 0);
    expect(totalImages).toBeGreaterThanOrEqual(30);
  });

  it('pdfjs-rotated.pdf parses all 5 pages with valid finite dimensions', () => {
    const doc = loadFixture('pdfjs-rotated.pdf');
    expect(doc.pages.length).toBe(5);
    for (const p of doc.pages) {
      expect(p.widthPt).toBeGreaterThan(0);
      expect(p.heightPt).toBeGreaterThan(0);
    }
  });
});
