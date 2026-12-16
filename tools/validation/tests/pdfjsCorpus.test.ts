import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { parseDocumentAsync, validateDocumentIR, type PdfDocumentIR } from '@office-document-viewer/core';

import {
  PDFJS_FIXTURE_META,
  PDFJS_UPSTREAM_COMMIT,
  PDFJS_UPSTREAM_LICENSE,
} from '../src/visual/runPdfjsParity.js';
import { pdfjsSuiteLabels } from '../src/visual/runVisualDiff.js';

const here = dirname(fileURLToPath(import.meta.url));
const pdfjsDir = join(here, '../corpus/pdfjs');
const sourcesPath = join(pdfjsDir, 'SOURCES.md');
const noticePath = join(pdfjsDir, 'NOTICE');

function readHead(bytes: Uint8Array, max = 1024): string {
  const slice = bytes.subarray(0, Math.min(bytes.length, max));
  return new TextDecoder('latin1').decode(slice);
}

describe('PDF.js committed parity corpus', () => {
  const pdfs = readdirSync(pdfjsDir)
    .filter((f) => f.endsWith('.pdf'))
    .sort();

  it('has 25–35 curated PDF fixtures', () => {
    expect(pdfs.length).toBeGreaterThanOrEqual(25);
    expect(pdfs.length).toBeLessThanOrEqual(35);
  });

  it('SOURCES.md and NOTICE cite Apache-2.0 and the upstream commit SHA', () => {
    expect(existsSync(sourcesPath)).toBe(true);
    expect(existsSync(noticePath)).toBe(true);
    const sources = readFileSync(sourcesPath, 'utf8');
    const notice = readFileSync(noticePath, 'utf8');
    expect(sources).toContain(PDFJS_UPSTREAM_LICENSE);
    expect(sources).toContain(PDFJS_UPSTREAM_COMMIT);
    expect(notice).toContain('Apache License');
    expect(notice).toContain('Version 2.0');
    expect(notice).toContain('mozilla/pdf.js');
  });

  it('lists every corpus PDF in SOURCES.md and rejects *.pdf.link sidecars', () => {
    const sources = readFileSync(sourcesPath, 'utf8');
    const linkFiles = readdirSync(pdfjsDir).filter((f) => f.endsWith('.pdf.link'));
    expect(linkFiles).toEqual([]);
    for (const file of pdfs) {
      expect(sources).toContain(`\`${file}\``);
      expect(PDFJS_FIXTURE_META[file]).toBeDefined();
    }
    expect(Object.keys(PDFJS_FIXTURE_META).sort()).toEqual(pdfs);
  });

  it('pdfjsSuiteLabels matches on-disk PDFs', () => {
    expect(pdfjsSuiteLabels().map((l) => l.replace(/^pdfjs\//, ''))).toEqual(pdfs);
  });

  for (const file of pdfs) {
    it(`${file}: size, magic header, parseDocumentAsync + IR validation`, async () => {
      const path = join(pdfjsDir, file);
      const size = statSync(path).size;
      expect(size).toBeLessThan(300 * 1024);
      const bytes = new Uint8Array(readFileSync(path));
      expect(readHead(bytes)).toMatch(/%PDF-/);
      const doc = await parseDocumentAsync(bytes);
      expect(doc.kind).toBe('pdf');
      const pdf = doc as PdfDocumentIR;
      expect(pdf.pages.length).toBeGreaterThan(0);
      for (const page of pdf.pages) {
        expect(Number.isFinite(page.widthPt)).toBe(true);
        expect(Number.isFinite(page.heightPt)).toBe(true);
        expect(page.widthPt).toBeGreaterThan(0);
        expect(page.heightPt).toBeGreaterThan(0);
      }
      expect(() => validateDocumentIR(pdf)).not.toThrow();
    });
  }
});