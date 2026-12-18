import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { parseDocumentAsync, type PdfDocumentIR } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml } from '@office-document-viewer/renderer';

/**
 * arxiv-2411-12035 page 6 has two boxed listings with captions BELOW: FIGURE 1 (zone file) and FIGURE 2 (ABNF
 * grammar). Reader used to show the ABNF twice as an "Inferred diagram" blob, with FIGURE 1's caption on it.
 */
const here = dirname(fileURLToPath(import.meta.url));
const file = join(here, '../../../apps/viewer/public/test-documents/arxiv-2411-12035-dns-parsing.pdf');

describe('arxiv-dns page 6: boxed listings and their captions', async () => {
  const doc = (await parseDocumentAsync(new Uint8Array(readFileSync(file)))) as unknown as PdfDocumentIR;
  const page = doc.pages[5]!;
  const figs = page.inferredFigures ?? [];

  it('has exactly two figures, each with its own caption', () => {
    expect(figs.map((f) => f.caption)).toEqual([
      'FIGURE 1 Example of a simple zone file',
      'FIGURE 2 Augmented Backus–Naur form (ABNF) grammar for items in resource records',
    ]);
  });

  it('zone file is figure 1 (preformatted), the ABNF grammar is figure 2 with 8 lines', () => {
    expect(figs[0]!.textLines?.join('\n')).toContain('$ORIGIN example.com.');
    expect(figs[0]!.textLines?.join('\n')).not.toContain('::=');
    const abnf = figs[1]!.textLines ?? [];
    expect(abnf).toHaveLength(8);
    expect(abnf[0]).toBe('⟨non-special⟩ ::= OCTET - NUL, WSP, LF, DQUOTE, ;, (, ), and \\');
    expect(abnf[7]).toBe('⟨char-string⟩ ::= contiguous / quoted');
    for (const f of figs) expect(f.kind).toBe('figure');
  });

  it('Reader HTML: one preformatted block per figure, caption after its own block, no inferred diagram, no duplicates', async () => {
    const html = renderPdfDocumentToHtml(doc, { mode: 'reflow' } as never, new Map());
    const sec = html.split(/<section[^>]*data-page="6"/)[1]!.split('<section')[0]!;
    expect(sec).not.toContain('Inferred diagram');
    expect(sec.match(/FIGURE 1 Example of a simple zone file/g)).toHaveLength(1);
    expect(sec.match(/FIGURE 2 Augmented/g)).toHaveLength(1);
    expect(sec.match(/non-special⟩ ::=/g)).toHaveLength(1);
    expect(sec.match(/\$ORIGIN example\.com\./g)).toHaveLength(1);
    const figures = sec.match(/<figure[\s\S]*?<\/figure>/g) ?? [];
    expect(figures).toHaveLength(2);
    expect(figures[0]).toMatch(/\$ORIGIN[\s\S]*<figcaption>FIGURE 1 Example of a simple zone file<\/figcaption>/);
    expect(figures[1]).toMatch(/non-special[\s\S]*<figcaption>FIGURE 2 Augmented/);
  });
});
