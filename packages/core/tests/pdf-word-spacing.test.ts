import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR, type PdfTextSpan } from '../src/index.js';

/**
 * ISO 32000-1 §9.3.3 (`Tw` word spacing) and §9.4.3 (`TJ` word-space adjustments): justified lines
 * (pdfTeX, InDesign) stretch each space; `PdfTextSpan.wordSpacingPt` carries that per-space delta.
 */

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** Minimal one-page PDF using the standard Helvetica font (space width 278 / 1000 em, no /Widths). */
function pdfWithContent(content: string): Uint8Array {
  const objs: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.7\n';
  const offsets: number[] = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return enc(out);
}

function spansOf(content: string): readonly PdfTextSpan[] {
  const doc = parsePdf(pdfWithContent(content)) as PdfDocumentIR;
  return doc.pages[0]!.textSpans;
}

describe('PDF word spacing (§9.3.3 Tw, §9.4.3 TJ)', () => {
  it('records the TJ word-space stretch beyond the nominal space width', () => {
    // 10pt Helvetica: nominal space 2.78pt; TJ gap -400 => 4.00pt => +1.22pt per space.
    const spans = spansOf('BT /F1 10 Tf 72 700 Td [(Hello)-400(world)-400(again)] TJ ET');
    expect(spans).toHaveLength(1);
    expect(spans[0]!.text).toBe('Hello world again');
    expect(spans[0]!.wordSpacingPt).toBeCloseTo(1.22, 2);
  });

  it('records a negative (compressed) TJ word space', () => {
    const spans = spansOf('BT /F1 10 Tf 72 700 Td [(Hello)-200(world)-200(again)] TJ ET');
    expect(spans[0]!.wordSpacingPt).toBeCloseTo(-0.78, 2);
  });

  it('omits wordSpacingPt when the gap equals the nominal space width', () => {
    const spans = spansOf('BT /F1 10 Tf 72 700 Td [(Hello)-278(world)] TJ ET');
    expect(spans[0]!.text).toBe('Hello world');
    expect(spans[0]!.wordSpacingPt).toBeUndefined();
  });

  it('omits wordSpacingPt for text without spaces', () => {
    const spans = spansOf('BT /F1 10 Tf 72 700 Td [(Hel)25(lo)] TJ ET');
    expect(spans[0]!.wordSpacingPt).toBeUndefined();
  });

  it('adds the Tw word-spacing parameter to each ASCII space glyph', () => {
    const spans = spansOf('BT /F1 10 Tf 3 Tw 72 700 Td (a b c) Tj ET');
    expect(spans[0]!.text).toBe('a b c');
    expect(spans[0]!.wordSpacingPt).toBeCloseTo(3, 3);
  });

  it('does not record word spacing when Tw is zero', () => {
    const spans = spansOf('BT /F1 10 Tf 72 700 Td (a b c) Tj ET');
    expect(spans[0]!.wordSpacingPt).toBeUndefined();
  });

  it('expresses Tw in final page points when Tz scales horizontally', () => {
    // Th = 0.5: Tw = 4 advances 2pt on the page; horizontalScale (0.5) is applied by the renderer on top.
    const spans = spansOf('BT /F1 10 Tf 50 Tz 4 Tw 72 700 Td (a b) Tj ET');
    expect(spans[0]!.horizontalScale).toBeCloseTo(0.5, 3);
    expect(spans[0]!.wordSpacingPt).toBeCloseTo(2, 3);
  });

  it('pools in-word TJ kerning into the per-space stretch so natural width matches widthPt', () => {
    const plain = spansOf('BT /F1 10 Tf 72 700 Td [(AV)(AV)-400(AV)] TJ ET')[0]!;
    const kerned = spansOf('BT /F1 10 Tf 72 700 Td [(A)50(V)(A)50(V)-400(A)50(V)] TJ ET')[0]!;
    expect(kerned.widthPt!).toBeLessThan(plain.widthPt!);
    // One TJ space, so the whole kern shortfall (3 x 0.05em x 10pt = 1.5pt) lands on that single space.
    expect(kerned.wordSpacingPt!).toBeCloseTo(plain.wordSpacingPt! - 1.5, 2);
  });

  it('splits at a word space deviating by more than 1.5pt from the span mean', () => {
    // 20pt, nominal space 5.56pt: -150 => 3.00pt gap (-2.56pt), -400 => 8.00pt gap (+2.44pt): 5pt apart (> 1.5pt).
    const spans = spansOf('BT /F1 20 Tf 72 700 Td [(aa)-150(bb)-400(cc)] TJ ET');
    expect(spans.map((s) => s.text.trim())).toEqual(['aa bb', 'cc']);
    expect(spans[0]!.wordSpacingPt).toBeCloseTo(-2.56, 2);
    expect(spans[1]!.wordSpacingPt).toBeUndefined();
    expect(spans[1]!.xPt).toBeGreaterThan(spans[0]!.xPt + spans[0]!.widthPt!);
  });

  it('keeps near-uniform pdfTeX-style spaces (rounding +-1) in one span', () => {
    const spans = spansOf('BT /F1 10 Tf 72 700 Td [(one)-329(two)-330(three)-329(four)] TJ ET');
    expect(spans).toHaveLength(1);
    expect(spans[0]!.text).toBe('one two three four');
    expect(spans[0]!.wordSpacingPt).toBeCloseTo(0.51, 1);
  });
});

describe('PDF word spacing on justified corpus documents', () => {
  const docs = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');
  const maybe = (name: string) => (existsSync(resolve(docs, name)) ? it : it.skip);

  maybe('pdfjs-tracemonkey.pdf')('tracemonkey p2: justified body lines carry a per-line wordSpacingPt', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(docs, 'pdfjs-tracemonkey.pdf')))) as PdfDocumentIR;
    const spans = doc.pages[1]!.textSpans;
    const hence = spans.find((s) => s.text.startsWith('Hence, recording and compiling a trace'));
    expect(hence).toBeDefined();
    // `[(Hence,)-209(recording)...]` at 8.9664pt over NimbusRomNo9L (space 250): (0.209 - 0.250) em.
    expect(hence!.wordSpacingPt).toBeCloseTo(-0.368, 2);
    const bodyLines = spans.filter((s) => (s.text.match(/ /g) ?? []).length >= 6 && s.fontSizePt > 8);
    expect(bodyLines.length).toBeGreaterThan(20);
    const withWs = bodyLines.filter((s) => s.wordSpacingPt !== undefined).length;
    expect(withWs / bodyLines.length).toBeGreaterThan(0.8);
    for (const s of bodyLines) {
      if (s.wordSpacingPt !== undefined) expect(Math.abs(s.wordSpacingPt)).toBeLessThan(s.fontSizePt * 1.5);
    }
  });

  maybe('arxiv-2411-12035-dns-parsing.pdf')('arXiv p2: stretched and shrunk lines record opposite-signed spacing', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(docs, 'arxiv-2411-12035-dns-parsing.pdf')))) as PdfDocumentIR;
    const ws = doc.pages[1]!.textSpans.map((s) => s.wordSpacingPt).filter((v): v is number => v !== undefined);
    expect(ws.length).toBeGreaterThan(20);
    expect(ws.some((v) => v > 0.05)).toBe(true);
    expect(ws.some((v) => v < -0.05)).toBe(true);
  });
});
