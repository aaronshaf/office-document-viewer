import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type ParagraphBlock } from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '../src/index.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const PUBLIC_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');
const ACADEMIC = resolve(ROOT, 'tools/validation/corpus/academic');

function paragraphText(p: ParagraphBlock): string {
  return p.children
    .filter((c) => c.kind === 'text')
    .map((c) => c.text)
    .join('');
}

function loadPaginated(name: string, dir = PUBLIC_DOCS) {
  const path = resolve(dir, name);
  if (!existsSync(path)) return null;
  const ir = parseDocument(new Uint8Array(readFileSync(path)));
  if (ir.kind !== 'flow') return null;
  return paginateDocument(ir, createHeuristicMeasureAdapter());
}

describe('Campaign 2 Hart / IEEE pagination parity', () => {
  it('absorbs trailing empty paragraphs after soft overflow (page 2 starts at INTRODUCTION)', () => {
    const result = loadPaginated('hart-natural-law-thesis.docx');
    if (result === null) return;
    expect(result.pages.length).toBeGreaterThanOrEqual(2);
    const page2 = result.pages[1]!;
    const first = page2.blocks[0];
    expect(first?.kind).toBe('paragraph');
    expect(paragraphText(first as ParagraphBlock)).toMatch(/^0\.INTRODUCTION/);
  });

  it('keeps Hart thesis pagination close to reference without ad-hoc calibration factors', () => {
    const result = loadPaginated('hart-natural-law-thesis.docx');
    if (result === null) return;
    expect(result.pages.length).toBeGreaterThanOrEqual(29);
    expect(result.pages.length).toBeLessThanOrEqual(31);
  });

  it('keeps IEEE two-column paper at 6 pages once omitted w:sz is 10pt', () => {
    const result = loadPaginated('ieee-transactions-two-column.docx');
    if (result === null) return;
    expect(result.pages.length).toBe(6);
  });

  it('keeps BME engineering thesis at 29 pages', () => {
    const result = loadPaginated('bme-engineering-thesis.docx', ACADEMIC);
    if (result === null) {
      const fallback = loadPaginated('bme-engineering-thesis.docx', PUBLIC_DOCS);
      if (fallback === null) return;
      expect(fallback.pages.length).toBe(29);
      return;
    }
    expect(result.pages.length).toBe(29);
  });
});