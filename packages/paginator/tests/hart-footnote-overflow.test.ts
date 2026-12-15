import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument } from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '../src/index.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const HART = resolve(ROOT, 'apps/viewer/public/test-documents/hart-natural-law-thesis.docx');

describe('hart-natural-law-thesis footnote overflow guard', () => {
  it('limits page-10 bottom footnotes so stacks fit the content box with safety margin', () => {
    if (!existsSync(HART)) return;
    const ir = parseDocument(new Uint8Array(readFileSync(HART)));
    if (ir.kind !== 'flow') return;

    const result = paginateDocument(ir, createHeuristicMeasureAdapter());
    expect(result.pages.length).toBeGreaterThanOrEqual(29);
    expect(result.pages.length).toBeLessThanOrEqual(31);

    const page10 = result.pages[9];
    expect(page10).toBeDefined();
    const fnIds = page10!.footnoteIds ?? [];
    expect(fnIds).not.toContain('fn38');

    const page11 = result.pages[10];
    expect(page11?.footnoteIds).toContain('fn38');
  });
});