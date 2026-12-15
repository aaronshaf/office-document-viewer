import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWasmMediaSync } from '@office-document-viewer/wasm-media';
import { parsePdf, type PdfDocumentIR, type PdfTextSpan } from '../src/index.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

type Body = string | { dict: string; data: Uint8Array | string };

function buildPdf(objects: Readonly<Record<number, Body>>, opts: { root?: number } = {}): Uint8Array {
  const chunks: Uint8Array[] = [enc('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let len = chunks[0]!.length;
  const offsets = new Map<number, number>();
  for (const [numStr, body] of Object.entries(objects)) {
    const n = Number(numStr);
    offsets.set(n, len);
    const piece =
      typeof body === 'string'
        ? enc(`${n} 0 obj\n${body}\nendobj\n`)
        : (() => {
            const data = typeof body.data === 'string' ? enc(body.data) : body.data;
            return cat(enc(`${n} 0 obj\n<< ${body.dict} /Length ${data.length} >>\nstream\n`), data, enc('\nendstream\nendobj\n'));
          })();
    chunks.push(piece);
    len += piece.length;
  }
  const max = Math.max(...offsets.keys());
  let xref = `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= max; i += 1) {
    const off = offsets.get(i);
    xref += off === undefined ? '0000000000 00000 f \n' : `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${max + 1} /Root ${opts.root ?? 1} 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(enc(xref));
  return cat(...chunks);
}

function onePage(content: string, fonts = ' /F1 5 0 R '): Uint8Array {
  return buildPdf({
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font <<${fonts}>> >> /Contents 4 0 R >>`,
    4: { dict: '', data: content },
    5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  });
}

function proseWithoutPua(spans: readonly PdfTextSpan[]): void {
  for (const s of spans) {
    const t = s.text.trim();
    if (t.length < 4 || !/[A-Za-z]{4,}/.test(t)) continue;
    expect(t).not.toMatch(/[\uE000-\uF8FF]/);
  }
}

function countType1OtfAssets(doc: PdfDocumentIR): number {
  return Object.values(doc.assets).filter((a) => a.mimeType === 'font/otf').length;
}

beforeAll(() => {
  expect(loadWasmMediaSync()).toBeDefined();
});

describe('PDF Type 1 /FontFile → OTF and horizontalScale (T_rm)', () => {
  it('registers font/otf assets for Type1 /FontFile corpus PDFs with clean Unicode body text', () => {
    const arxivPath = resolve(TEST_DOCS, 'arxiv-2411-12035-dns-parsing.pdf');
    const tmPath = resolve(TEST_DOCS, 'pdfjs-tracemonkey.pdf');
    expect(existsSync(arxivPath)).toBe(true);
    expect(existsSync(tmPath)).toBe(true);

    const arxiv = parsePdf(new Uint8Array(readFileSync(arxivPath))) as PdfDocumentIR;
    const arxivOtf = countType1OtfAssets(arxiv);
    expect(arxivOtf).toBeGreaterThan(0);
    expect(arxiv.fonts.some((f) => /Lato|NimbusRom|CMR/i.test(f.name) || /odv-pdf-emb/i.test(f.name))).toBe(true);
    proseWithoutPua(arxiv.pages.flatMap((p) => p.textSpans));

    const tm = parsePdf(new Uint8Array(readFileSync(tmPath))) as PdfDocumentIR;
    const tmOtf = countType1OtfAssets(tm);
    expect(tmOtf).toBeGreaterThan(0);
    proseWithoutPua(tm.pages.flatMap((p) => p.textSpans));

    expect(arxivOtf).toBeGreaterThanOrEqual(1);
    expect(tmOtf).toBeGreaterThanOrEqual(1);
  });

  it('synthesises U+0020 (/space) in embedded Type1/Type1C OTFs with resolved PDF space widths', () => {
    const readSpaceAdvance = (otf: Uint8Array): { spaceGid: number; advance1000: number } => {
      const dv = new DataView(otf.buffer, otf.byteOffset, otf.byteLength);
      const n = dv.getUint16(4);
      let upem = 1000;
      let cmapOff = 0;
      let hmtxOff = 0;
      for (let i = 0; i < n; i += 1) {
        const r = 12 + i * 16;
        const tag = String.fromCharCode(...otf.subarray(r, r + 4));
        const off = dv.getUint32(r + 8);
        if (tag === 'head') upem = dv.getUint16(off + 18);
        else if (tag === 'cmap') cmapOff = off;
        else if (tag === 'hmtx') hmtxOff = off;
      }
      const subOff = cmapOff + dv.getUint32(cmapOff + 8);
      const segCount = dv.getUint16(subOff + 6) / 2;
      let spaceGid = 0;
      for (let s = 0; s < segCount; s += 1) {
        const end = dv.getUint16(subOff + 14 + s * 2);
        const start = dv.getUint16(subOff + 14 + segCount * 2 + 2 + s * 2);
        if (0x20 >= start && 0x20 <= end) {
          const delta = dv.getInt16(subOff + 14 + segCount * 4 + 2 + s * 2);
          spaceGid = (0x20 + delta) & 0xffff;
          break;
        }
      }
      const adv = spaceGid > 0 ? dv.getUint16(hmtxOff + spaceGid * 4) : 0;
      return { spaceGid, advance1000: Math.round((adv * 1000) / upem) };
    };

    for (const fileName of ['arxiv-2411-12035-dns-parsing.pdf', 'pdfjs-tracemonkey.pdf', 'irs-form-w9.pdf']) {
      const doc = parsePdf(new Uint8Array(readFileSync(resolve(TEST_DOCS, fileName)))) as PdfDocumentIR;
      const otfs = Object.values(doc.assets).filter((a) => a.mimeType === 'font/otf');
      expect(otfs.length).toBeGreaterThan(0);
      for (const otf of otfs) {
        const { spaceGid, advance1000 } = readSpaceAdvance(otf.bytes);
        expect(spaceGid, `${fileName}:${otf.fileName}`).toBeGreaterThan(0);
        expect(advance1000, `${fileName}:${otf.fileName}`).toBeGreaterThan(0);
      }
    }

    // Verify CMTT9 in pdfjs-tracemonkey.pdf has its exact uniform monospace width (525/1000 em).
    const tm = parsePdf(new Uint8Array(readFileSync(resolve(TEST_DOCS, 'pdfjs-tracemonkey.pdf')))) as PdfDocumentIR;
    const monoOtf = Object.values(tm.assets).find((a) => a.mimeType === 'font/otf' && a.fileName.includes('-mono.otf'));
    expect(monoOtf).toBeDefined();
    expect(readSpaceAdvance(monoOtf!.bytes).advance1000).toBe(525);
  });

  it('irs-form-w9.pdf exposes horizontalScale ≈ 0.96 on anisotropic text spans', () => {
    const w9Path = resolve(TEST_DOCS, 'irs-form-w9.pdf');
    expect(existsSync(w9Path)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(w9Path))) as PdfDocumentIR;
    const spans = doc.pages.flatMap((p) => p.textSpans);
    const cert = spans.find((s) => s.text.includes('Certification instructions.'));
    const acq = spans.find((s) => s.text.includes('acquisition or abandonment'));
    expect(cert?.horizontalScale).toBeCloseTo(0.96, 2);
    expect(acq?.horizontalScale).toBeCloseTo(0.96, 2);
  });

  it('propagates Tz and anisotropic Tm horizontalScale and keeps spans with differing scale separate', () => {
    const contentTz =
      'BT /F1 12 Tf 72 700 Td 80 Tz (Wide) Tj 0 -20 Td 100 Tz (Normal) Tj ET';
    const docTz = parsePdf(onePage(contentTz)) as PdfDocumentIR;
    const tzSpans = docTz.pages[0]!.textSpans;
    expect(tzSpans).toHaveLength(2);
    expect(tzSpans[0]!.horizontalScale).toBeCloseTo(0.8, 2);
    expect(tzSpans[1]!.horizontalScale).toBeUndefined();

    const contentTm =
      'BT /F1 12 Tf 7.68 0 0 8 36 700 Tm (Scaled) Tj 1 0 0 1 36 680 Tm (Unit) Tj ET';
    const docTm = parsePdf(onePage(contentTm)) as PdfDocumentIR;
    const tmSpans = docTm.pages[0]!.textSpans;
    expect(tmSpans).toHaveLength(2);
    expect(tmSpans[0]!.horizontalScale).toBeCloseTo(0.96, 2);
    expect(tmSpans[1]!.horizontalScale).toBeUndefined();
    expect(tmSpans[0]!.horizontalScale).not.toBeCloseTo(tmSpans[1]!.horizontalScale ?? 1, 2);
  });
});