import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { parseDocumentAsync } from '@office-document-viewer/core';
import { inferPdfAccessibility } from '../../../packages/pdf-a11y/src/index.js';
import { convertOdvPdfToA11yInput } from '../src/a11y/runPdfA11yBench.js';

/**
 * Regression for the reflow layout bug on pdfjs-tracemonkey p.4 ("3.1 Traces"): two-column body
 * text was reported as a 2-column table (fragment-per-line column + wrong reading order).
 */
const here = dirname(fileURLToPath(import.meta.url));
const pdfPath = join(here, '../../../apps/viewer/public/test-documents/pdfjs-tracemonkey.pdf');

describe('pdfjs-tracemonkey reflow structure', async () => {
  const doc = await parseDocumentAsync(new Uint8Array(readFileSync(pdfPath)));
  const result = inferPdfAccessibility(convertOdvPdfToA11yInput((doc as never as { pdf?: never }).pdf ?? (doc as never)));

  it('does not turn two-column body prose into tables (pp. 4 and 14)', () => {
    for (const pageNumber of [4, 14]) {
      const page = result.pages.find((p) => p.pageNumber === pageNumber)!;
      expect(page.blocks.filter((b) => b.kind === 'table')).toHaveLength(0);
    }
  });

  it('reads page 4 column-major: the whole left column precedes the right column', () => {
    const page = result.pages.find((p) => p.pageNumber === 4)!;
    const texts = page.blocks.map((b) => ('text' in b ? b.text : ''));
    const idx = (needle: string): number => texts.findIndex((t) => t.includes(needle));
    const leftEnd = idx('predecessor node like regular nodes') >= 0 ? idx('predecessor node like regular nodes') : idx('A typed trace is a trace');
    const rightStart = idx('A trace records all its intermediate values');
    expect(leftEnd).toBeGreaterThan(-1);
    expect(rightStart).toBeGreaterThan(leftEnd);
    // "3.1 Traces" is followed by the left column's own text, not the right column's "All LIR primitives".
    const h = idx('3.1 Traces');
    expect(texts[h + 1]).toContain('A trace is simply a program path');
    // No one-word-per-line fragments: every paragraph on the page is a real paragraph.
    const paragraphs = page.blocks.filter((b) => b.kind === 'paragraph');
    const tiny = paragraphs.filter((b) => 'text' in b && b.text.trim().split(/\s+/).length < 2);
    expect(tiny.map((b) => ('text' in b ? b.text : ''))).toEqual([]);
  });
});
