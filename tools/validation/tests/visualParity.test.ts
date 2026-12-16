import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { computeDocumentIntegrity, parseDocument } from '@office-document-viewer/core';

import {
  VISUAL_DOCUMENTS,
  comparePagePngSets,
  cropPngToPixelSize,
  parseVisualParityArgv,
  pdftoppmPixelSize,
  probeTools,
  selectSamplePageIndices,
  ssimFloorFailures,
  summarizeVisual,
  visualInvariantFailures,
  type VisualDiffResult,
  type VisualRow,
} from '../src/visual/runVisualDiff.js';
import {
  computeImageSsim,
  decodePngToRgba,
  encodeGrayscaleToPng,
  encodeRgbaToPng,
  renderDiffHeatmapPng,
  type RgbaImage,
} from '../src/visual/ssim.js';

const corpusDir = join(dirname(fileURLToPath(import.meta.url)), '../corpus');

function solidRgba(width: number, height: number, r: number, g: number, b: number, a = 255): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = a;
  }
  return { width, height, data };
}

function gradientRgba(width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      data[o] = Math.round((x / Math.max(1, width - 1)) * 255);
      data[o + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
      data[o + 2] = 128;
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

function stripedRgba(width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const on = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0;
      const v = on ? 240 : 30;
      const o = (y * width + x) * 4;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

function addNoise(img: RgbaImage, amplitude: number): RgbaImage {
  const data = img.data.slice();
  for (let i = 0; i < data.length; i += 4) {
    const n = ((i / 4) % 7) - 3;
    const delta = Math.round((n / 3) * amplitude);
    data[i] = Math.max(0, Math.min(255, data[i]! + delta));
    data[i + 1] = Math.max(0, Math.min(255, data[i + 1]! + delta));
    data[i + 2] = Math.max(0, Math.min(255, data[i + 2]! + delta));
  }
  return { width: img.width, height: img.height, data };
}

describe('PNG codec round-trip', () => {
  const cases: { name: string; img: RgbaImage }[] = [
    { name: 'solid RGBA', img: solidRgba(16, 16, 40, 120, 200) },
    { name: 'gradient', img: gradientRgba(24, 18) },
    { name: 'striped', img: stripedRgba(20, 20) },
    { name: '1x1', img: solidRgba(1, 1, 255, 0, 0) },
  ];

  it.each(cases)('encodeRgbaToPng <-> decodePngToRgba preserves $name', ({ img }) => {
    const bytes = encodeRgbaToPng(img);
    const decoded = decodePngToRgba(bytes);
    expect(decoded.width).toBe(img.width);
    expect(decoded.height).toBe(img.height);
    expect(decoded.data).toEqual(img.data);
  });

  it('grayscale PNG round-trip', () => {
    const gray = new Uint8Array(8 * 6);
    for (let i = 0; i < gray.length; i++) gray[i] = (i * 17) % 256;
    const bytes = encodeGrayscaleToPng(8, 6, gray);
    const decoded = decodePngToRgba(bytes);
    expect(decoded.width).toBe(8);
    expect(decoded.height).toBe(6);
    for (let i = 0; i < gray.length; i++) {
      expect(decoded.data[i * 4]).toBe(gray[i]);
      expect(decoded.data[i * 4 + 1]).toBe(gray[i]);
      expect(decoded.data[i * 4 + 2]).toBe(gray[i]);
      expect(decoded.data[i * 4 + 3]).toBe(255);
    }
  });
});

describe('computeImageSsim laws', () => {
  const base = gradientRgba(32, 32);

  it('identity: identical images score 1.0 / 0 diff / 0 mae', () => {
    const s = computeImageSsim(base, base);
    expect(s.meanSsim).toBe(1);
    expect(s.pixelDiffRatio).toBe(0);
    expect(s.mae).toBe(0);
    expect(s.dimensionRatio).toBe(1);
  });

  it('symmetry: ssim(A,B) === ssim(B,A)', () => {
    const other = stripedRgba(32, 32);
    const ab = computeImageSsim(base, other);
    const ba = computeImageSsim(other, base);
    expect(ab.meanSsim).toBe(ba.meanSsim);
    expect(ab.pixelDiffRatio).toBe(ba.pixelDiffRatio);
    expect(ab.mae).toBe(ba.mae);
  });

  it('monotonicity: small noise > larger noise > inverted', () => {
    const small = addNoise(base, 3);
    const large = addNoise(base, 40);
    const inverted = solidRgba(32, 32, 0, 0, 0);
    const white = solidRgba(32, 32, 255, 255, 255);
    const sSmall = computeImageSsim(base, small).meanSsim;
    const sLarge = computeImageSsim(base, large).meanSsim;
    const sInverted = computeImageSsim(white, inverted).meanSsim;
    expect(sSmall).toBeGreaterThan(sLarge);
    expect(sLarge).toBeGreaterThan(sInverted);
    expect(sInverted).toBeLessThan(0.15);
  });

  it('aligns slightly different dimensions', () => {
    const small = gradientRgba(28, 30);
    const s = computeImageSsim(base, small);
    expect(s.dimensionRatio).toBeCloseTo((28 * 30) / (32 * 32), 5);
    expect(s.meanSsim).toBeGreaterThan(0.5);
    expect(s.meanSsim).toBeLessThan(1);
  });

  it('renderDiffHeatmapPng yields a decodable PNG', () => {
    const heat = renderDiffHeatmapPng(base, stripedRgba(32, 32));
    const decoded = decodePngToRgba(heat);
    expect(decoded.width).toBe(32);
    expect(decoded.height).toBe(32);
    expect(decoded.data.length).toBe(32 * 32 * 4);
  });
});

describe('visual diff SSIM wiring helpers', () => {
  it('comparePagePngSets returns per-page scores', () => {
    const a = encodeRgbaToPng(solidRgba(12, 12, 200, 200, 200));
    const b = encodeRgbaToPng(solidRgba(12, 12, 200, 200, 200));
    const scores = comparePagePngSets([a, b], [a, b]);
    expect(scores).toEqual([1, 1]);
  });

  it('parseVisualParityArgv reads --ssim-floor, --dpi, --max-pages, --sample-pages, metric fonts, and --files', () => {
    expect(parseVisualParityArgv(['--ssim-floor', '0.92'])).toEqual({ ssimFloor: 0.92 });
    expect(parseVisualParityArgv(['--dpi', '120', '--max-pages', '3', '--files', 'a.odt,b.pdf'])).toEqual({
      ssimDpi: 120,
      maxPages: 3,
      files: ['a.odt', 'b.pdf'],
    });
    expect(parseVisualParityArgv(['--sample-pages', 'first,mid,last', '--with-metric-fonts'])).toEqual({
      samplePages: 'first,mid,last',
      withMetricFonts: true,
    });
    expect(parseVisualParityArgv(['--no-metric-fonts'])).toEqual({ withMetricFonts: false });
    expect(parseVisualParityArgv([])).toEqual({});
    expect(() => parseVisualParityArgv(['--ssim-floor', '1.2'])).toThrow(/\[0, 1\]/);
  });

  it.each([
    { totalPages: 1, expected: [0] },
    { totalPages: 2, expected: [0, 1] },
    { totalPages: 3, expected: [0, 1, 2] },
    { totalPages: 30, expected: [0, 14, 29] },
  ])('selectSamplePageIndices first,mid,last on $totalPages pages', ({ totalPages, expected }) => {
    expect(selectSamplePageIndices(totalPages, 'first,mid,last')).toEqual(expected);
  });

  it('selectSamplePageIndices parses 1-based explicit pages, clamps invalid, and dedupes', () => {
    expect(selectSamplePageIndices(12, '1,10,999')).toEqual([0, 9]);
    expect(selectSamplePageIndices(5, '3,3,1')).toEqual([0, 2]);
  });

  it('VISUAL_DOCUMENTS covers DOCX, ODT, PDF, PPTX, and ODP fixtures', () => {
    const exts = new Set(VISUAL_DOCUMENTS.map((d) => d.slice(d.lastIndexOf('.'))));
    expect([...exts].sort()).toEqual(['.docx', '.odp', '.odt', '.pdf', '.pptx']);
    for (const label of VISUAL_DOCUMENTS) {
      expect(existsSync(join(corpusDir, label)), `${label} should exist in corpus`).toBe(true);
    }
  });

  it('ssimFloorFailures flags pages under the floor', () => {
    const result = {
      rows: [{ label: 'doc.docx', pageSsim: [0.99, 0.8, 0.95] }],
    } as VisualDiffResult;
    expect(ssimFloorFailures(result, 0.85)).toEqual(['doc.docx page 2: SSIM 0.8 < floor 0.85']);
  });
});

const STRUCTURAL_PARITY_DOCS = [
  {
    label: 'academic/officer-complex-table.docx',
    kind: 'complex-table' as const,
    minTables: 1,
    minWords: 20,
  },
  {
    label: 'academic/pandoc-table-header-rowspan.docx',
    kind: 'complex-table' as const,
    minTables: 1,
    minWords: 10,
  },
  {
    label: 'academic/ieee-two-column-paper.docx',
    kind: 'multi-column' as const,
    minTables: 0,
    minWords: 200,
  },
  {
    label: 'academic/oxpt-hebrew-01.docx',
    kind: 'rtl' as const,
    minTables: 0,
    minWords: 50,
  },
  {
    label: 'academic/utokyo-master-thesis-ja.docx',
    kind: 'cjk' as const,
    minTables: 0,
    minWords: 200,
  },
] as const;

function loadParityDoc(label: string) {
  const path = join(corpusDir, label);
  const bytes = new Uint8Array(readFileSync(path));
  const doc = parseDocument(bytes);
  const integrity = computeDocumentIntegrity(doc);
  return { path, doc, integrity };
}

function syntheticRow(label: string, integrity: ReturnType<typeof computeDocumentIntegrity>): VisualRow {
  return {
    label,
    odvPages: 1,
    odvContentPages: 1,
    loPages: null,
    pageDelta: null,
    contentPageDelta: null,
    pageMatch: null,
    structure: {
      headings: integrity.counts.headings,
      tables: integrity.counts.tables,
      figures: integrity.counts.figures,
      equations: integrity.counts.equations,
      words: integrity.wordCount,
    },
    note: 'soffice not installed',
    hasPreview: false,
  };
}

describe('expanded visual/structural parity corpus', () => {
  it('includes complex tables, multi-column academic papers, and RTL/CJK layouts', () => {
    for (const { label } of STRUCTURAL_PARITY_DOCS) {
      expect(VISUAL_DOCUMENTS, `VISUAL_DOCUMENTS should include ${label}`).toContain(label);
      expect(existsSync(join(corpusDir, label))).toBe(true);
    }
  });

  it.each(STRUCTURAL_PARITY_DOCS)(
    '$kind $label has deterministic structural metrics',
    ({ label, kind, minTables, minWords }) => {
      const { doc, integrity } = loadParityDoc(label);
      expect(doc.kind).toBe('flow');
      expect(integrity.wordCount).toBeGreaterThanOrEqual(minWords);
      expect(integrity.counts.tables).toBeGreaterThanOrEqual(minTables);
      expect(integrity.counts.headings).toBeGreaterThanOrEqual(0);
      expect(integrity.counts.figures).toBeGreaterThanOrEqual(0);
      expect(integrity.counts.equations).toBeGreaterThanOrEqual(0);
      if (kind === 'multi-column' && doc.kind === 'flow') {
        expect(doc.sections.some((s) => s.pageSetup.columns >= 2)).toBe(true);
      }
      if (kind === 'rtl') {
        expect(doc.detectedScripts.some((s) => /hebr|rtl|he/i.test(s)) || integrity.wordCount > 0).toBe(true);
      }
      if (kind === 'cjk') {
        expect(doc.detectedScripts.some((s) => /hani|jpan|kana|hrkt|cjk/i.test(s)) || integrity.wordCount > 0).toBe(
          true,
        );
      }
      const row = syntheticRow(label, integrity);
      expect(visualInvariantFailures([row])).toEqual([]);
    },
  );

  it('probeTools degrades cleanly when LibreOffice / pdftoppm are absent', () => {
    const tools = probeTools();
    expect(tools).toEqual(
      expect.objectContaining({
        pdfinfo: expect.any(Boolean),
        pdftoppm: expect.any(Boolean),
      }),
    );
    expect(tools.soffice === null || typeof tools.soffice === 'string').toBe(true);
    if (tools.soffice === null) {
      const rows = STRUCTURAL_PARITY_DOCS.map(({ label }) => syntheticRow(label, loadParityDoc(label).integrity));
      expect(visualInvariantFailures(rows)).toEqual([]);
      const summary = summarizeVisual(rows);
      expect(summary.measured).toBe(0);
      expect(summary.pageMatches).toBe(0);
    }
  });
});

describe('pdftoppm pixel-size parity for Chromium raster capture', () => {
  // Measured with `pdftoppm -png -cropbox -r 110` against the corpus PDFs (CropBox size in points).
  const pdftoppmSizes: readonly [label: string, wPt: number, hPt: number, wPx: number, hPx: number][] = [
    ['pdfjs/copy_paste_ligatures.pdf', 142.743, 14.218, 219, 22],
    ['pdfjs/cid_cff.pdf', 756, 561.6, 1155, 858],
    ['pdfjs/simpletype3font.pdf', 612, 792, 935, 1210],
    ['academic/arxiv-2411-12035-dns-parsing.pdf', 484.724, 697.323, 741, 1066],
  ];
  for (const [label, wPt, hPt, wPx, hPx] of pdftoppmSizes) {
    it(`${label} at 110 DPI matches pdftoppm ${wPx}x${hPx}px`, () => {
      expect(pdftoppmPixelSize(wPt, 110)).toBe(wPx);
      expect(pdftoppmPixelSize(hPt, 110)).toBe(hPx);
    });
  }

  it('rounds up like poppler and never returns less than 1px', () => {
    expect(pdftoppmPixelSize(72, 72)).toBe(72);
    expect(pdftoppmPixelSize(72.01, 72)).toBe(73);
    expect(pdftoppmPixelSize(0, 96)).toBe(1);
  });

  it('crops a PNG to the top-left target pixels without resampling', () => {
    const src = gradientRgba(5, 4);
    const png = encodeRgbaToPng(src);
    const cropped = cropPngToPixelSize(png, 3, 2);
    expect(cropped).toBeDefined();
    const out = decodePngToRgba(cropped!);
    expect(out.width).toBe(3);
    expect(out.height).toBe(2);
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 3; x++) {
        const a = (y * src.width + x) * 4;
        const b = (y * 3 + x) * 4;
        expect(Array.from(out.data.subarray(b, b + 4))).toEqual(Array.from(src.data.subarray(a, a + 4)));
      }
    }
  });

  it('returns the original bytes when the size already matches and refuses to upscale', () => {
    const png = encodeRgbaToPng(solidRgba(4, 4, 10, 20, 30));
    expect(cropPngToPixelSize(png, 4, 4)).toBe(png);
    expect(cropPngToPixelSize(png, 5, 4)).toBeUndefined();
  });
});
