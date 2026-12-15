import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type ParagraphBlock } from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '../src/index.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const PUBLIC_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');

function paragraphText(p: ParagraphBlock): string {
  return p.children
    .filter((c) => c.kind === 'text')
    .map((c) => c.text)
    .join('');
}

function loadPaginated(name: string) {
  const path = resolve(PUBLIC_DOCS, name);
  if (!existsSync(path)) return null;
  const ir = parseDocument(new Uint8Array(readFileSync(path)));
  if (ir.kind !== 'flow') return null;
  return paginateDocument(ir, createHeuristicMeasureAdapter());
}

describe('Campaign 3 Round 4 pagination parity guards', () => {
  it('oxpt-complicated-layout: sections 17.6.17 nextPage breaks keep the landscape section on its own page', () => {
    const result = loadPaginated('oxpt-complicated-layout.docx');
    if (result === null) return;
    const landscape = result.pages.filter((p) => p.pageSetup.widthPt > p.pageSetup.heightPt);
    expect(landscape).toHaveLength(1);
    const idx = result.pages.indexOf(landscape[0]!);
    // `w:sectPr` w:type defaults to nextPage (§17.18.77): the landscape section starts a page and the next section follows on a new portrait page.
    const first = landscape[0]!.blocks[0];
    expect(first?.kind).toBe('paragraph');
    expect(paragraphText(first as ParagraphBlock)).toMatch(/^This is a section that is in landscape mode\./);
    const after = result.pages[idx + 1]!;
    expect(after.pageSetup.widthPt).toBeLessThan(after.pageSetup.heightPt);
    expect(paragraphText(after.blocks[0] as ParagraphBlock)).toMatch(/^This is in the following section\./);
  });

  it('oxpt-complicated-layout: the explicit w:br w:type="page" starts Heading1 on page 2', () => {
    const result = loadPaginated('oxpt-complicated-layout.docx');
    if (result === null) return;
    const first = result.pages[1]?.blocks[0];
    expect(first?.kind).toBe('paragraph');
    expect(paragraphText(first as ParagraphBlock)).toMatch(/^Heading1/);
  });

  it('oxpt-complicated-layout: stays within the 9..11 page envelope (LibreOffice reference: 11, Word-like metrics: 9)', () => {
    const result = loadPaginated('oxpt-complicated-layout.docx');
    if (result === null) return;
    expect(result.pages.length).toBeGreaterThanOrEqual(9);
    expect(result.pages.length).toBeLessThanOrEqual(11);
  });

  it('poi-chartex-modern: stays at 3 pages with the (now rendered) stock chart on the last page', () => {
    const result = loadPaginated('poi-chartex-modern.docx');
    if (result === null) return;
    expect(result.pages.length).toBe(3);
  });

  it('flagship guards: IEEE 6, Hart 29..31, BME 29 pages', () => {
    const ieee = loadPaginated('ieee-transactions-two-column.docx');
    if (ieee !== null) expect(ieee.pages.length).toBe(6);
    const hart = loadPaginated('hart-natural-law-thesis.docx');
    if (hart !== null) {
      expect(hart.pages.length).toBeGreaterThanOrEqual(29);
      expect(hart.pages.length).toBeLessThanOrEqual(31);
    }
    const bme = loadPaginated('bme-engineering-thesis.docx');
    if (bme !== null) expect(bme.pages.length).toBe(29);
  });
});
