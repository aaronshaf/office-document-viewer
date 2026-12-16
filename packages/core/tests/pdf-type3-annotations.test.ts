import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';

const PDFJS = resolve(import.meta.dirname, '../../../tools/validation/corpus/pdfjs');

describe('PDF Type3 glyphs & annotations (Wave 3B/3C)', () => {
  it('does not attach clipRect to PatternType 1 tile paths (fold order)', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'tiling-pattern-fold-order.pdf')))) as PdfDocumentIR;
    const paths = doc.pages[0]!.paths;
    expect(paths.length).toBe(8);
    expect(paths.every((p) => p.clipRect === undefined && p.clipPathD === undefined)).toBe(true);
  });

  it('applies text rendering mode 7 as a clip on the next fill (CFF CID text clip)', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'text_clip_cff_cid.pdf')))) as PdfDocumentIR;
    const fill = doc.pages[0]!.paths[0];
    expect(fill?.clipText ?? fill?.clipRect).toBeDefined();
    expect(doc.pages[0]!.textSpans.length).toBe(0);
  });

  it('maps stamp /C colour to borderColor and preserves subtype', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'red_stamp.pdf')))) as PdfDocumentIR;
    const stamp = doc.pages[0]!.annotations.find((a) => (a as { subtype?: string }).subtype === 'Stamp');
    expect(stamp).toMatchObject({ kind: 'other', borderColor: '#db3425' });
  });

  it('maps link /C colour onto borderColor for blocked file:// URIs', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'file_url_link.pdf')))) as PdfDocumentIR;
    const link = doc.pages[0]!.annotations[0];
    expect(link?.kind).toBe('link');
    expect(link?.borderColor).toBe('#00ff00');
    expect(link?.href).toBeUndefined();
  });
});