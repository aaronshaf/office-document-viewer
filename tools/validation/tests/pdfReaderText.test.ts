import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { parseDocumentAsync, type BlockNode, type InlineNode, type PdfDocumentIR } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml } from '@office-document-viewer/renderer';

/**
 * Reader-mode (reflow) text fidelity on real PDFs:
 *  - rfc9457: spaces at bold run boundaries, no auto-hyphen artefacts in the data, the ordered list that runs over a
 *    page break is ONE list, link annotations are anchors;
 *  - tracemonkey: italic / monospace / math-variable boundaries keep their spaces.
 */
const here = dirname(fileURLToPath(import.meta.url));
const docs = join(here, '../../../apps/viewer/public/test-documents');

async function load(name: string): Promise<PdfDocumentIR> {
  return (await parseDocumentAsync(new Uint8Array(readFileSync(join(docs, name))))) as unknown as PdfDocumentIR;
}

function inlineText(nodes: readonly InlineNode[]): string {
  return nodes
    .map((n) => (n.kind === 'text' ? n.text : n.kind === 'hyperlink' ? inlineText(n.children) : ''))
    .join('');
}

function paragraphs(doc: PdfDocumentIR): string[] {
  const out: string[] = [];
  for (const page of doc.pages) for (const b of page.blocks) if (b.kind === 'paragraph') out.push(inlineText(b.children));
  return out;
}

describe('rfc9457 reader text', async () => {
  const doc = await load('rfc9457-problem-details.pdf');
  const texts = paragraphs(doc);

  it('keeps the spaces around bold SHOULD runs', () => {
    const joined = texts.join('\n');
    expect(joined).toContain('and SHOULD comprise');
    expect(joined).toContain('they SHOULD be');
    expect(joined).toContain('appropriate circumstances');
    expect(joined).not.toMatch(/andSHOULD|SHOULDcomprise|theySHOULD|SHOULDbe\b/);
  });

  it('keeps the hyphen of "API-specific" (acronym stem) and has no glued words', () => {
    const joined = texts.join('\n');
    expect(joined).toContain('API-specific');
    expect(joined).not.toContain('APIspecific');
  });

  it('renders the list that crosses a page break as ONE list of 3 items, no blank page-gap element', () => {
    const lists: BlockNode[][] = [];
    let current: BlockNode[] = [];
    let currentId: string | undefined;
    for (const page of doc.pages) {
      for (const b of page.blocks) {
        const id = b.kind === 'paragraph' ? b.list?.listId : undefined;
        if (id !== undefined && id === currentId) current.push(b);
        else {
          if (current.length > 0) lists.push(current);
          current = id !== undefined ? [b] : [];
          currentId = id;
        }
      }
    }
    if (current.length > 0) lists.push(current);
    const problemList = lists.find((l) => l.some((b) => b.kind === 'paragraph' && inlineText(b.children).includes('a type URI')));
    expect(problemList).toBeDefined();
    expect(problemList).toHaveLength(3);
    expect(problemList!.map((b) => (b.kind === 'paragraph' ? b.list?.markerText : ''))).toEqual(['1.', '2.', '3.']);
    // no empty paragraph left behind by the dropped running header "RFC 9457 Problem Details for HTTP APIs July 2023"
    for (const page of doc.pages) {
      for (const b of page.blocks) {
        if (b.kind === 'paragraph') expect(inlineText(b.children).trim()).not.toBe('');
        if (b.kind === 'paragraph') expect(inlineText(b.children)).not.toMatch(/^RFC 9457\s+Problem Details for HTTP APIs\s+July 2023/);
      }
    }
  });

  it('carries link annotations into hyperlink nodes (external URI and internal page target)', () => {
    const links: Array<{ href: string; external: boolean; text: string }> = [];
    for (const page of doc.pages) {
      for (const b of page.blocks) {
        if (b.kind !== 'paragraph') continue;
        for (const c of b.children) if (c.kind === 'hyperlink') links.push({ href: c.href, external: c.external, text: inlineText(c.children) });
      }
    }
    expect(links.length).toBeGreaterThan(10);
    expect(links.some((l) => l.external && l.href.startsWith('https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3') && l.text.includes('Section'))).toBe(true);
    expect(links.some((l) => !l.external && /^#odv-pdf-page-\d+$/.test(l.href) && l.text === 'HTTP')).toBe(true);
    // every internal target is a real page section
    for (const l of links.filter((x) => !x.external)) {
      expect(Number(l.href.replace('#odv-pdf-page-', ''))).toBeLessThanOrEqual(doc.pages.length);
    }
  });

  it('reader HTML: one <ol> for the list, anchors present, no auto-hyphenation class override missing', () => {
    const html = renderPdfDocumentToHtml(doc, { mode: 'reflow' } as never, new Map());
    const ols = [...html.matchAll(/<ol class="odv-list odv-list-custom"[^>]*>(.*?)<\/ol>/gs)].filter((m) => m[1]!.includes('a type URI'));
    expect(ols).toHaveLength(1);
    expect((ols[0]![1]!.match(/<li /g) ?? []).length).toBe(3);
    expect(html).toContain('<a ');
    expect(html).toContain('href="https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3"');
  });
});

describe('tracemonkey reader text', async () => {
  const doc = await load('pdfjs-tracemonkey.pdf');
  const joined = paragraphs(doc).join('\n');

  it('keeps spaces at italic, monospace and math-variable boundaries', () => {
    expect(joined).not.toMatch(/onloop traces|mapgiving|variablexis|thatLOmust|iflohas/i);
    expect(joined).toMatch(/Note that LO must/);
  });

  it('joins syllable-split words that merely look like prefix-hyphen compounds', () => {
    expect(joined).not.toMatch(/\bre-lated\b|\bex-pensive\b|\bex-pression\b/);
  });
});
