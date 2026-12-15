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

describe('worst-docs parity guards (page counts + column footnote layout)', () => {
  it('IEEE two-column template paragraph can split before inline Fig. 1. image', () => {
    const result = loadPaginated('ieee-transactions-two-column.docx');
    if (result === null) return;
    const page2 = result.pages[1];
    if (page2 === undefined) return;
    const figIdx = page2.blocks.findIndex(
      (b) =>
        b.kind === 'paragraph' &&
        b.children.some(
          (c) => c.kind === 'image' || (c.kind === 'text' && c.text.includes('Fig. 1.')),
        ),
    );
    expect(figIdx).toBeGreaterThanOrEqual(0);
    const figBlock = page2.blocks[figIdx];
    expect(figBlock?.kind).toBe('paragraph');
    if (figBlock?.kind === 'paragraph') {
      const imgAt = figBlock.children.findIndex((c) => c.kind === 'image');
      expect(imgAt).toBeGreaterThanOrEqual(0);
      if (imgAt > 0) {
        const lead = paragraphText({ ...figBlock, children: figBlock.children.slice(0, imgAt) });
        expect(lead).toMatch(/Microsoft/i);
      }
    }
  });

  it('IEEE page 1 keeps the pre-figure sentence and page 2 opens on Fig. 1', () => {
    const result = loadPaginated('ieee-transactions-two-column.docx');
    if (result === null) return;
    const page1 = result.pages[0];
    const page2 = result.pages[1];
    expect(page1).toBeDefined();
    expect(page2).toBeDefined();
    const page1Text = (page1?.blocks ?? [])
      .filter((b): b is ParagraphBlock => b.kind === 'paragraph')
      .map(paragraphText)
      .join('\n');
    expect(page1Text).toMatch(/When you open the template, select/);
    expect(page1Text).toMatch(/Microsoft Word/);
    const page2Head = page2?.blocks.find((b) => b.kind === 'paragraph' && paragraphText(b).includes('Fig. 1.'));
    expect(page2Head?.kind).toBe('paragraph');
    const alternate = page2?.blocks.find(
      (b) => b.kind === 'paragraph' && paragraphText(b).includes('alternate ways to access'),
    );
    expect(alternate).toBeDefined();
  });

  it('IEEE two-column: column-1 footnote split below full-width header band', () => {
    const result = loadPaginated('ieee-transactions-two-column.docx');
    if (result === null) return;
    // Omitted w:sz is 10pt (§17.3.2.38). Measuring the 2-column body at 11pt
    // ended column 2 early; at 10pt the template is 6 pages (LibreOffice is 7).
    expect(result.pages.length).toBe(6);
    const page1 = result.pages[0]!;
    const splitSlice = page1.slices?.find((s) => s.columnFootnoteSplitIndex !== undefined);
    expect(splitSlice).toBeDefined();
    const splitAt = splitSlice!.columnFootnoteSplitIndex!;
    expect(splitAt).toBeGreaterThan(0);
    const col2Head = splitSlice!.blocks[splitAt];
    expect(col2Head?.kind).toBe('paragraph');
    const headText = paragraphText(col2Head as ParagraphBlock).trim();
    expect(headText.length).toBeGreaterThan(0);
    expect(headText).not.toMatch(/^Index Terms/);
    const idx = splitSlice!.blocks.findIndex(
      (b) => b.kind === 'paragraph' && paragraphText(b as ParagraphBlock).startsWith('I. INTRODUCTION'),
    );
    expect(idx).toBeGreaterThanOrEqual(splitAt);
  });

  it('Hart thesis DOCX/ODT: 30 pages each', () => {
    for (const name of ['hart-natural-law-thesis.docx', 'hart-natural-law-thesis.odt'] as const) {
      const result = loadPaginated(name);
      if (result === null) continue;
      expect(result.pages.length).toBe(30);
    }
  });

  it('BME engineering thesis: 29 pages', () => {
    const result = loadPaginated('bme-engineering-thesis.docx');
    if (result === null) return;
    expect(result.pages.length).toBe(29);
  });
});
