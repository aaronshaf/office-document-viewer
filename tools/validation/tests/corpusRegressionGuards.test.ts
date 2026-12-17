import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  parseDocument,
  parseDocumentAsync,
  type FlowDocumentIR,
  type PdfDocumentIR,
  type PresentationIR,
} from '@office-document-viewer/core';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';
import { createHeuristicMeasureAdapter, paginateDocument } from '../../../packages/paginator/dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../../..');
const testDocsDir = join(repoRoot, 'apps/viewer/public/test-documents');

function readDemo(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(testDocsDir, name)));
}

/** Parses an OpenType/CFF (`OTTO`) table directory and checks `cmap` Format 4 mapping + `hmtx` advance for a BMP codepoint. */
function otfGlyphAdvanceForCodepoint(otf: Uint8Array, codepoint: number): { gid: number; advance: number } | undefined {
  if (otf.length < 12) return undefined;
  const view = new DataView(otf.buffer, otf.byteOffset, otf.byteLength);
  const tag = String.fromCharCode(otf[0]!, otf[1]!, otf[2]!, otf[3]!);
  if (tag !== 'OTTO' && tag !== '\x00\x01\x00\x00') return undefined;
  const numTables = view.getUint16(4, false);
  const tables = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    if (off + 16 > otf.length) break;
    const t = String.fromCharCode(otf[off]!, otf[off + 1]!, otf[off + 2]!, otf[off + 3]!);
    tables.set(t, { offset: view.getUint32(off + 8, false), length: view.getUint32(off + 12, false) });
  }
  const cmap = tables.get('cmap');
  const hmtx = tables.get('hmtx');
  const hhea = tables.get('hhea');
  if (!cmap || !hmtx || !hhea) return undefined;

  const numSubtables = view.getUint16(cmap.offset + 2, false);
  let gid: number | undefined;
  for (let i = 0; i < numSubtables; i++) {
    const rec = cmap.offset + 4 + i * 8;
    const subOffset = cmap.offset + view.getUint32(rec + 4, false);
    if (subOffset + 14 > otf.length) continue;
    const format = view.getUint16(subOffset, false);
    if (format !== 4) continue;
    const segCount = view.getUint16(subOffset + 6, false) / 2;
    const endCodesOff = subOffset + 14;
    const startCodesOff = endCodesOff + segCount * 2 + 2;
    const idDeltaOff = startCodesOff + segCount * 2;
    const idRangeOff = idDeltaOff + segCount * 2;
    for (let s = 0; s < segCount; s++) {
      const endCode = view.getUint16(endCodesOff + s * 2, false);
      const startCode = view.getUint16(startCodesOff + s * 2, false);
      if (codepoint < startCode || codepoint > endCode) continue;
      const idDelta = view.getInt16(idDeltaOff + s * 2, false);
      const ro = view.getUint16(idRangeOff + s * 2, false);
      if (ro === 0) {
        gid = (codepoint + idDelta) & 0xffff;
      } else {
        const gOff = idRangeOff + s * 2 + ro + (codepoint - startCode) * 2;
        const raw = view.getUint16(gOff, false);
        gid = raw === 0 ? 0 : (raw + idDelta) & 0xffff;
      }
      break;
    }
    if (gid !== undefined) break;
  }
  if (gid === undefined || gid === 0) return undefined;
  const numHMetrics = view.getUint16(hhea.offset + 34, false);
  const metricIdx = Math.min(gid, Math.max(0, numHMetrics - 1));
  const advance = view.getUint16(hmtx.offset + metricIdx * 4, false);
  return { gid, advance };
}

describe('Regression guards: status dashboard & vendored Apache-2.0 facts', () => {
  it('parity-report.json has valid schema, existing demo files, and per-format SSIM floors', () => {
    const reportPath = join(repoRoot, 'apps/viewer/public/status/parity-report.json');
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
      summary: { total: number; meanSsim: number; minSsim: number };
      facts: { vectorsPassed: number; vectorsTotal: number; factsMapped: number; factsTotal: number; unmappedFacts: number };
      pdfA11yBenchmark: { totalDocs: number; allPuaClean: boolean; meanBodyPreservation: number; meanReadingOrderTau: number };
      documents: Array<{
        file: string;
        format: string;
        meanSsim: number | null;
        pageSsim?: number[];
        odvPages: number | null;
        refPages: number | null;
        openable?: boolean;
      }>;
    };
    const coreDocs = report.documents.filter((d) => d.openable !== false);
    expect(coreDocs.length).toBeGreaterThanOrEqual(32);
    expect(report.documents.length).toBeGreaterThanOrEqual(564);
    expect(report.summary.total).toBe(report.documents.length);
    expect(report.summary.meanSsim).toBeGreaterThanOrEqual(0.76);
    expect(report.facts.unmappedFacts).toBe(0);
    expect(report.facts.vectorsPassed).toBe(report.facts.vectorsTotal);
    expect(report.facts.vectorsTotal).toBeGreaterThanOrEqual(559);
    expect(report.pdfA11yBenchmark.allPuaClean).toBe(true);
    expect(report.pdfA11yBenchmark.meanBodyPreservation).toBeGreaterThanOrEqual(0.945);

    for (const d of report.documents) {
      const fmt = d.format.toLowerCase();
      expect(['docx', 'odt', 'pptx', 'odp', 'pdf', 'pages', 'xps', 'key']).toContain(fmt);
      if (d.meanSsim !== null) {
        expect(Number.isFinite(d.meanSsim) && d.meanSsim > 0 && d.meanSsim <= 1).toBe(true);
      }
      if (d.odvPages !== null) {
        expect(d.odvPages).toBeGreaterThanOrEqual(1);
      }
    }

    const coreSsims: number[] = [];
    const byFormat = new Map<string, number[]>();
    for (const d of coreDocs) {
      const name = d.file.replace(/^\/test-documents\//, '');
      expect(existsSync(join(testDocsDir, name)), `${name} must exist in apps/viewer/public/test-documents`).toBe(true);
      const fmt = d.format.toLowerCase();
      expect(d.odvPages).not.toBeNull();
      expect(d.odvPages!).toBeGreaterThanOrEqual(1);
      if (d.meanSsim !== null) {
        coreSsims.push(d.meanSsim);
        const list = byFormat.get(fmt) ?? [];
        list.push(d.meanSsim);
        byFormat.set(fmt, list);
      }
    }
    const avg = (arr: number[]): number => arr.reduce((a, b) => a + b, 0) / arr.length;
    expect(avg(coreSsims)).toBeGreaterThanOrEqual(0.86);
    expect(avg(byFormat.get('pdf') ?? [])).toBeGreaterThanOrEqual(0.91);
    expect(avg(byFormat.get('pptx') ?? [])).toBeGreaterThanOrEqual(0.895);
    expect(avg(byFormat.get('odp') ?? [])).toBeGreaterThanOrEqual(0.92);
    expect(avg(byFormat.get('odt') ?? [])).toBeGreaterThanOrEqual(0.83);
    expect(avg(byFormat.get('docx') ?? [])).toBeGreaterThanOrEqual(0.78);
  });

  it('vendored office-format-facts carries Apache-2.0 license metadata and LICENSE text', () => {
    const upstream = JSON.parse(
      readFileSync(join(repoRoot, 'tools/validation/vendor/office-format-facts/UPSTREAM.json'), 'utf8'),
    ) as { license: string; commit: string };
    expect(upstream.license).toBe('Apache-2.0');
    expect(upstream.commit).toMatch(/^[0-9a-f]{40}$/);
    const licenseText = readFileSync(join(repoRoot, 'tools/validation/vendor/office-format-facts/LICENSE'), 'utf8');
    expect(licenseText).toContain('Apache License');
    expect(licenseText).toContain('Version 2.0, January 2004');
  });
});

describe('Regression guards: PDF embedded fonts, U+0020 space synthesis, Tw/TJ & scaleX', () => {
  it('arxiv-2411-12035-dns-parsing.pdf & pdfjs-tracemonkey.pdf embed Type 1 OTFs with valid U+0020 advances and clean prose', () => {
    for (const [file, minOtf] of [
      ['arxiv-2411-12035-dns-parsing.pdf', 11],
      ['pdfjs-tracemonkey.pdf', 15],
    ] as const) {
      const doc = parseDocument(readDemo(file), { fileName: file }) as PdfDocumentIR;
      const otfAssets = Object.values(doc.assets).filter((a) => a.mimeType === 'font/otf');
      expect(otfAssets.length, `${file} embedded font/otf count`).toBeGreaterThanOrEqual(minOtf);
      for (const asset of otfAssets) {
        const sp = otfGlyphAdvanceForCodepoint(asset.bytes, 0x0020);
        expect(sp, `${file} ${asset.id} must map U+0020 in cmap`).toBeDefined();
        expect(sp!.advance, `${file} ${asset.id} U+0020 advance must be positive`).toBeGreaterThan(0);
      }
      const p12Spans = doc.pages.slice(0, 2).flatMap((p) => p.textSpans);
      const wordSpaced = p12Spans.filter((s) => s.wordSpacingPt !== undefined);
      expect(wordSpaced.length, `${file} should emit Tw/TJ wordSpacingPt on justified lines`).toBeGreaterThan(5);
      for (const s of wordSpaced) {
        expect(s.wordSpacingPt!).toBeGreaterThanOrEqual(-0.4 * s.fontSizePt - 0.01);
        expect(s.wordSpacingPt!).toBeLessThanOrEqual(1.5 * s.fontSizePt + 0.01);
      }
      const longProse = p12Spans
        .map((s) => s.text)
        .filter((t) => /[A-Za-z]{4,}/.test(t))
        .join(' ');
      expect(/[\uE000-\uF8FF]/.test(longProse), `${file} English prose must not leak PUA codepoints`).toBe(false);
    }
  });

  it('irs-form-w9.pdf embeds Type1C OTFs and preserves anisotropic T_rm horizontalScale in HTML', () => {
    const doc = parseDocument(readDemo('irs-form-w9.pdf'), { fileName: 'irs-form-w9.pdf' }) as PdfDocumentIR;
    const otfAssets = Object.values(doc.assets).filter((a) => a.mimeType === 'font/otf');
    expect(otfAssets.length).toBeGreaterThanOrEqual(4);
    const condensed = doc.pages[0]!.textSpans.filter(
      (s) => s.horizontalScale !== undefined && s.horizontalScale < 0.99,
    );
    expect(condensed.length).toBeGreaterThan(0);
    const { html } = renderDocumentToHtml(doc, {
      mode: 'paginated',
      assetUrls: new Map(Object.keys(doc.assets).map((id) => [id, `blob:${id}`])),
    });
    expect(html).toContain('data-pdf-sx=');
    expect(html).toContain('scaleX(');
    expect(html).toContain('data-pdf-embedded="1"');
  });

  it('pdfjs-canvas-vectors.pdf isolates trailing TJ adjustments so spans keep tight width ratios', () => {
    const doc = parseDocument(readDemo('pdfjs-canvas-vectors.pdf'), {
      fileName: 'pdfjs-canvas-vectors.pdf',
    }) as PdfDocumentIR;
    const spans = doc.pages.slice(0, 2).flatMap((p) => p.textSpans);
    expect(spans.length).toBeGreaterThan(100);
    const extremeWide = spans.filter((s) => s.text.trim().length > 0 && s.widthPt > s.fontSizePt * s.text.length * 2.5);
    expect(extremeWide.length).toBeLessThan(5);
  });
});

describe('Regression guards: DOCX, ODT, ODP, PPTX & WASM media parity', () => {
  it('ieee-transactions-two-column.docx decodes LZW TIFF via WASM and aligns page 2 opening with Fig. 1', async () => {
    const doc = (await parseDocumentAsync(readDemo('ieee-transactions-two-column.docx'), {
      fileName: 'ieee-transactions-two-column.docx',
    })) as FlowDocumentIR;
    const tiffAsset = doc.assets['img:word/media/image3.tiff'];
    expect(tiffAsset).toBeDefined();
    expect(tiffAsset!.mimeType).toBe('image/png');
    expect(Array.from(tiffAsset!.bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(doc.diagnostics.filter((d) => d.code === 'LEGACY_MEDIA_DECODE_FAILED')).toEqual([]);

    const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    const p2Text = paginated.pages[1]!.blocks
      .flatMap((b) => (b.kind === 'paragraph' ? b.children.map((c) => (c.kind === 'text' ? c.text : '')) : []))
      .join(' ');
    expect(p2Text).toContain('Fig. 1');
  });

  it('oxpt-complicated-layout.docx renders behindDoc cover, VML blue bar, and CONFIDENTIAL watermark layers', () => {
    const doc = parseDocument(readDemo('oxpt-complicated-layout.docx'), {
      fileName: 'oxpt-complicated-layout.docx',
    }) as FlowDocumentIR;
    const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    const { html } = renderDocumentToHtml(doc, {
      mode: 'paginated',
      paginated,
      assetUrls: new Map(Object.keys(doc.assets).map((id) => [id, `blob:${id}`])),
    });
    expect(html).toContain('odv-anchored');
    const decoder = new TextDecoder();
    const svgTexts = Object.values(doc.assets)
      .filter((a) => a.mimeType === 'image/svg+xml')
      .map((a) => decoder.decode(a.bytes));
    expect(svgTexts.some((s) => s.includes('CONFIDENTIAL'))).toBe(true);
  });

  it('lo-odp-tile-background.odp emits exact pt tile origin and suppresses layout-only master placeholders', () => {
    const doc = parseDocument(readDemo('lo-odp-tile-background.odp'), {
      fileName: 'lo-odp-tile-background.odp',
    }) as PresentationIR;
    const { html } = renderDocumentToHtml(doc, {
      mode: 'paginated',
      assetUrls: new Map(Object.keys(doc.assets).map((id) => [id, `blob:${id}`])),
    });
    expect(html).toMatch(/background-position:\s*-?\d+(?:\.\d+)?pt\s+-?\d+(?:\.\d+)?pt/);
    expect(html).not.toContain('Click to edit Master');
  });

  it('lo-odt-floating-wrap.odt preserves header float offsets and centered footnote image', () => {
    const doc = parseDocument(readDemo('lo-odt-floating-wrap.odt'), {
      fileName: 'lo-odt-floating-wrap.odt',
    }) as FlowDocumentIR;
    const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    const { html } = renderDocumentToHtml(doc, {
      mode: 'paginated',
      paginated,
      assetUrls: new Map(Object.keys(doc.assets).map((id) => [id, `blob:${id}`])),
    });
    expect(html).toContain('odv-image-float-center');
  });

  it('flagship pagination locks hold (Hart 30=30, LibreOffice thesis 28=28, BME 29=29) and UCL TOC uses hanging slots', () => {
    const hart = parseDocument(readDemo('hart-natural-law-thesis.docx')) as FlowDocumentIR;
    expect(paginateDocument(hart, createHeuristicMeasureAdapter()).pages.length).toBe(30);

    const loThesis = parseDocument(readDemo('libreoffice-thesis.odt')) as FlowDocumentIR;
    expect(paginateDocument(loThesis, createHeuristicMeasureAdapter()).pages.length).toBe(28);

    const bme = parseDocument(readDemo('bme-engineering-thesis.docx')) as FlowDocumentIR;
    expect(paginateDocument(bme, createHeuristicMeasureAdapter()).pages.length).toBe(29);

    const ucl = parseDocument(readDemo('ucl-thesis-template.docx')) as FlowDocumentIR;
    const uclHtml = renderDocumentToHtml(ucl, {
      mode: 'paginated',
      paginated: paginateDocument(ucl, createHeuristicMeasureAdapter()),
    }).html;
    expect(uclHtml).toContain('odv-tab-hanging-prefix');
    expect(uclHtml).toContain('odv-tab-leader-tail');
  });

  it('charts render themed gridlines and picture backgrounds with zero NaN/Infinity SVG coordinates', () => {
    for (const file of ['poi-chart-picture-bg.pptx', 'poi-chartex-modern.docx', 'lo-docx-chart.docx'] as const) {
      const doc = parseDocument(readDemo(file), { fileName: file });
      const html = renderDocumentToHtml(doc, {
        ...(doc.kind === 'flow' ? { paginated: paginateDocument(doc, createHeuristicMeasureAdapter()) } : {}),
        assetUrls: new Map(Object.keys(doc.assets).map((id) => [id, `blob:${id}`])),
      }).html;
      expect(html, `${file} should render SVG chart`).toContain('odv-chart-svg');
      expect(html, `${file} SVG must not contain NaN`).not.toMatch(/\bNaN\b/);
      expect(html, `${file} SVG must not contain Infinity`).not.toMatch(/\bInfinity\b/);
      if (file === 'poi-chart-picture-bg.pptx') {
        expect(html).toContain('odv-chart-bg-image');
      }
    }
  });
});
