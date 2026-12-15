/**
 * Campaign 3 Round 7 — ODT floating header figure parity (paginator).
 *
 * LibreOffice keeps `lo-odt-floating-wrap.odt` on one page: its header holds a floating (`text:anchor-type="char"`)
 * 6.77 cm figure, and a floating frame takes no flow height (ODF 1.3 §19.6). The body origin therefore comes
 * from the page margin, the header text line and `fo:margin-bottom`, not from the figure.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument } from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '../src/index.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const PUBLIC_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');

function paginatePublic(name: string) {
  const path = resolve(PUBLIC_DOCS, name);
  if (!existsSync(path)) return undefined;
  const ir = parseDocument(new Uint8Array(readFileSync(path)));
  if (ir.kind !== 'flow') return undefined;
  return paginateDocument(ir, createHeuristicMeasureAdapter());
}

describe('Campaign 3 Round 7 ODT floating header figure', () => {
  const floating = paginatePublic('lo-odt-floating-wrap.odt');
  const itMaybe = floating === undefined ? it.skip : it;

  itMaybe('keeps the document on one page, matching LibreOffice (floating header figure takes no flow height)', () => {
    expect(floating!.pages.length).toBe(1);
  });

  itMaybe('places the body origin below the 2 cm margin, the header line and its spacing only', () => {
    // 2 cm (56.69 pt) + one 12 pt header text line (~13.8 pt) + 0.499 cm spacing (~14.1 pt) ≈ 84.6 pt.
    const top = floating!.pages[0]!.pageSetup.marginsPt.top;
    expect(top).toBeGreaterThan(56.69);
    expect(top).toBeLessThan(100);
  });
});

describe('Campaign 3 Round 7 regression guard: documents without floating header figures', () => {
  const thesis = paginatePublic('libreoffice-thesis.odt');
  const itMaybe = thesis === undefined ? it.skip : it;

  itMaybe('keeps libreoffice-thesis.odt at its LibreOffice page count (28)', () => {
    expect(thesis!.pages.length).toBe(28);
  });
});
