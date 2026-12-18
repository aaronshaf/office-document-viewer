// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseDocumentAsync, type PdfDocumentIR } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml } from '@office-document-viewer/renderer';
import { collectDomBlocks, type DomBlock } from '../viewAnchorDom';
import { ANCHOR_SNIPPET_CHARS, locateAnchor, ordinalOf, type ViewAnchor } from '../viewAnchor';

const here = dirname(fileURLToPath(import.meta.url));
const docsDir = join(here, '../../../public/test-documents');

async function layouts(file: string): Promise<{ pages: DomBlock[]; reader: DomBlock[] }> {
  const doc = (await parseDocumentAsync(new Uint8Array(readFileSync(join(docsDir, file))))) as PdfDocumentIR;
  const mk = (mode: 'page-sheet' | 'reflow'): DomBlock[] => {
    const host = document.createElement('div');
    host.innerHTML = renderPdfDocumentToHtml(doc, { mode }, new Map());
    return collectDomBlocks(host);
  };
  return { pages: mk('page-sheet'), reader: mk('reflow') };
}

function anchorFor(blocks: readonly DomBlock[], index: number, offset: number): ViewAnchor {
  const b = blocks[index]!;
  return {
    points: [
      { snippet: b.text.slice(offset, offset + ANCHOR_SNIPPET_CHARS), screen: 0 },
      ...blocks.slice(index + 1, index + 4).map((n) => ({ snippet: n.text.slice(0, ANCHOR_SNIPPET_CHARS), screen: 0 })),
    ],
    ...(b.page !== undefined ? { page: b.page } : {}),
    ordinal: ordinalOf(index, blocks.length),
    fraction: 0,
  };
}

/** Pages -> Reader -> Pages for every real text block; reports how many land on the same block / same page. */
function roundTrip(pages: readonly DomBlock[], reader: readonly DomBlock[], minChars = 24) {
  let tried = 0;
  let sameBlock = 0;
  let samePage = 0;
  let mappedToSamePageInReader = 0;
  const drifted: string[] = [];
  pages.forEach((b, i) => {
    if (b.text.length < minChars) {
      return; // figure labels, page numbers and axis ticks have no distinctive text to follow
    }
    tried += 1;
    const there = locateAnchor(anchorFor(pages, i, 0), reader);
    if (there.blockIndex === undefined) {
      drifted.push(`p${b.page}:${b.text.slice(0, 30)} (unmapped)`);
      return;
    }
    if (reader[there.blockIndex]?.page === b.page) {
      mappedToSamePageInReader += 1;
    }
    const back = locateAnchor(anchorFor(reader, there.blockIndex, there.offset), pages);
    const landed = back.blockIndex === undefined ? undefined : pages[back.blockIndex];
    if (back.blockIndex === i || (landed !== undefined && landed.text === b.text)) {
      sameBlock += 1;
    } else {
      drifted.push(`p${b.page}:${b.text.slice(0, 30)} -> p${landed?.page}:${landed?.text.slice(0, 30)}`);
    }
    if (landed?.page === b.page) {
      samePage += 1;
    }
  });
  return { tried, sameBlock, samePage, mappedToSamePageInReader, drifted };
}

describe('anchor mapping on real PDFs (Pages <-> Reader)', () => {
  it('pdfjs-tracemonkey (two-column paper): round trip returns to the same block', async () => {
    const { pages, reader } = await layouts('pdfjs-tracemonkey.pdf');
    expect(pages.length).toBeGreaterThan(300);
    expect(reader.length).toBeGreaterThan(300);
    const r = roundTrip(pages, reader);
    expect(r.tried).toBeGreaterThan(250);
    // Remaining drift is figure captions and code-listing lines that repeat inside a page (same page, other block).
    expect(r.sameBlock / r.tried).toBeGreaterThan(0.9);
    expect(r.samePage / r.tried).toBeGreaterThan(0.99);
    expect(r.mappedToSamePageInReader / r.tried).toBeGreaterThan(0.97);
    // Long blocks (80+ chars; the misses are code-listing and figure text) round-trip almost perfectly.
    const prose = roundTrip(pages, reader, 80);
    expect(prose.sameBlock / prose.tried).toBeGreaterThan(0.95);
    expect(prose.drifted.every((d) => /figure|stsp|mov|xfv|3dcube/.test(d))).toBe(true);
  }, 60_000);

  it('pdfjs-tracemonkey page 4: the first paragraph of page 4 maps to the page-4 paragraph in Reader', async () => {
    const { pages, reader } = await layouts('pdfjs-tracemonkey.pdf');
    const i = pages.findIndex((b) => b.page === 4 && b.text.startsWith('atracerecordsallitsintermediatevalues'));
    expect(i).toBeGreaterThan(-1);
    const match = locateAnchor(anchorFor(pages, i, 0), reader);
    expect(match.kind).toBe('exact');
    expect(reader[match.blockIndex!]?.page).toBe(4);
    expect(reader[match.blockIndex!]?.text.startsWith('atracerecordsallitsintermediatevalues')).toBe(true);
  }, 60_000);

  it('rfc9457 (single-column RFC): round trip returns to the same block', async () => {
    const { pages, reader } = await layouts('rfc9457-problem-details.pdf');
    const r = roundTrip(pages, reader);
    expect(r.tried).toBeGreaterThan(100);
    expect(r.sameBlock / r.tried).toBeGreaterThan(0.95);
    expect(r.samePage / r.tried).toBeGreaterThan(0.97);
  }, 60_000);

  it('mid-paragraph offsets survive the round trip (snippet starts inside the block)', async () => {
    const { pages, reader } = await layouts('rfc9457-problem-details.pdf');
    let checked = 0;
    pages.forEach((b, i) => {
      if (b.text.length < 200 || checked >= 40) {
        return;
      }
      const offset = 120;
      const there = locateAnchor(anchorFor(pages, i, offset), reader);
      if (there.blockIndex === undefined) {
        return;
      }
      checked += 1;
      const text = reader[there.blockIndex]!.text;
      // The matched position holds the same text the Pages anchor started at.
      expect(text.slice(there.offset, there.offset + 20)).toBe(b.text.slice(offset, offset + 20));
    });
    expect(checked).toBeGreaterThan(10);
  }, 60_000);
});
