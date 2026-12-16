/**
 * office-format-facts #50 / #51 (8488ae1): archival & form spec helpers, AcroForm widget metadata, PDF parser recovery
 * and ODP shape / table-cell styling.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { PdfAnnotation, PdfDocumentIR, PresentationIR, TableBlock } from '../src/index.js';
import {
  computeCombCellPt,
  hasPdfXBoxConflict,
  isAutoFontSizeDa,
  isDelimitedInlineImageEi,
  isPdfA1Permitted,
  isValidSubsetPrefix,
  parseOdp,
  parsePdf,
  resolveFormQuadding,
  validateDocumentIR,
} from '../src/index.js';

const DOCS = resolve(__dirname, '../../../apps/viewer/public/test-documents');
const CORPUS = resolve(__dirname, '../../../tools/validation/vendor/office-format-facts/corpus/pdf');
const loShapesPath = resolve(DOCS, 'lo-shapes-test.odp');

// ------------------------------------------------------------------ PDF builder

/** Assembles a PDF with a correct classic xref. `objects[i]` becomes object `i + 1`; `prefix` is junk before `%PDF-`. */
function buildPdf(objects: readonly (string | Uint8Array)[], opts: { prefix?: string; trailerExtra?: string } = {}): Uint8Array {
  const enc = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
  const chunks: Uint8Array[] = [];
  let len = 0;
  const push = (b: Uint8Array): void => { chunks.push(b); len += b.length; };
  const prefix = opts.prefix ?? '';
  push(enc(prefix));
  const headerAt = len;
  push(enc('%PDF-1.7\n'));
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(len - headerAt);
    push(enc(`${i + 1} 0 obj\n`));
    push(typeof o === 'string' ? enc(o) : o);
    push(enc('\nendobj\n'));
  });
  const xrefAt = len - headerAt;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${opts.trailerExtra ?? ''}>>\nstartxref\n${xrefAt}\n%%EOF\n`;
  push(enc(xref));
  const out = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

const streamObj = (body: string, extra = ''): string => `<< /Length ${body.length} ${extra}>>\nstream\n${body}\nendstream`;

function textPage(contents: string | readonly string[], extraPage = ''): string[] {
  const contentRefs = typeof contents === 'string' ? '4 0 R' : `[${contents.map((_, i) => `${4 + i} 0 R`).join(' ')}]`;
  const streams = (typeof contents === 'string' ? [contents] : contents).map((c) => streamObj(c));
  return [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${contentRefs} ${extraPage}>>`,
    ...streams,
  ];
}

// ------------------------------------------------------------------ spec helpers

describe('pdf archival & form spec helpers (PdfArchivalAndForms)', () => {
  it('isPdfA1Permitted allows Flate and forbids encryption, transparency, LZW, JBIG2, JPX', () => {
    expect(isPdfA1Permitted(false, false, 'FlateDecode')).toBe(true);
    expect(isPdfA1Permitted(false, false, 'DCTDecode')).toBe(true);
    expect(isPdfA1Permitted(false, false, '')).toBe(true);
    expect(isPdfA1Permitted(false, false, 'LZWDecode')).toBe(false);
    expect(isPdfA1Permitted(false, false, 'JBIG2Decode')).toBe(false);
    expect(isPdfA1Permitted(false, false, 'JPXDecode')).toBe(false);
    expect(isPdfA1Permitted(true, false, 'FlateDecode')).toBe(false);
    expect(isPdfA1Permitted(false, true, 'FlateDecode')).toBe(false);
    expect(isPdfA1Permitted(true, true, 'LZWDecode')).toBe(false);
  });

  it('hasPdfXBoxConflict is true only when both TrimBox and ArtBox are present', () => {
    expect(hasPdfXBoxConflict(true, true)).toBe(true);
    expect(hasPdfXBoxConflict(true, false)).toBe(false);
    expect(hasPdfXBoxConflict(false, true)).toBe(false);
    expect(hasPdfXBoxConflict(false, false)).toBe(false);
  });

  it('isValidSubsetPrefix requires exactly 6 uppercase ASCII letters, "+" and a non-empty name', () => {
    expect(isValidSubsetPrefix('ABCDEF+Helvetica')).toBe(true);
    expect(isValidSubsetPrefix('ZZZZZZ+X')).toBe(true);
    expect(isValidSubsetPrefix('Abcdef+Helvetica')).toBe(false);
    expect(isValidSubsetPrefix('ABCDEf+Helvetica')).toBe(false);
    expect(isValidSubsetPrefix('ABCDE+Helvetica')).toBe(false); // 5 letters
    expect(isValidSubsetPrefix('ABCDEFG+Helvetica')).toBe(false); // 7 letters
    expect(isValidSubsetPrefix('ABCDEF-Helvetica')).toBe(false);
    expect(isValidSubsetPrefix('ABCDEF+')).toBe(false); // empty name
    expect(isValidSubsetPrefix('ABC1EF+Helvetica')).toBe(false);
    expect(isValidSubsetPrefix('ÀBCDEF+Helvetica')).toBe(false);
    expect(isValidSubsetPrefix('Helvetica')).toBe(false);
    expect(isValidSubsetPrefix('')).toBe(false);
  });

  it('resolveFormQuadding maps /Q 1 → center, 2 → right, everything else → left', () => {
    expect(resolveFormQuadding(1)).toBe('center');
    expect(resolveFormQuadding(2)).toBe('right');
    expect(resolveFormQuadding(0)).toBe('left');
    expect(resolveFormQuadding(undefined)).toBe('left');
    expect(resolveFormQuadding(3)).toBe('left');
    expect(resolveFormQuadding(-1)).toBe('left');
    expect(resolveFormQuadding(Number.NaN)).toBe('left');
  });

  it('computeCombCellPt divides the width by /MaxLen and is safe for non-positive inputs', () => {
    expect(computeCombCellPt(100, 5)).toBe(20);
    expect(computeCombCellPt(10, 4)).toBe(2.5);
    expect(computeCombCellPt(100, 0)).toBeUndefined();
    expect(computeCombCellPt(0, 5)).toBeUndefined();
    expect(computeCombCellPt(-10, 5)).toBeUndefined();
    expect(computeCombCellPt(100, -1)).toBeUndefined();
  });

  it('isAutoFontSizeDa is true only for a 0 Tf size', () => {
    expect(isAutoFontSizeDa(0)).toBe(true);
    expect(isAutoFontSizeDa(12)).toBe(false);
    expect(isAutoFontSizeDa(0.5)).toBe(false);
  });

  it('isDelimitedInlineImageEi needs leading whitespace and trailing whitespace / delimiter / end of data', () => {
    const sp = 0x20;
    expect(isDelimitedInlineImageEi(sp, 0x0a)).toBe(true);
    expect(isDelimitedInlineImageEi(0x0a, 0x20)).toBe(true);
    expect(isDelimitedInlineImageEi(0x0d, 0x0d)).toBe(true);
    expect(isDelimitedInlineImageEi(sp, 0x2f)).toBe(true); // '/'
    expect(isDelimitedInlineImageEi(sp, 0x5b)).toBe(true); // '['
    expect(isDelimitedInlineImageEi(sp, undefined)).toBe(true); // end of data
    expect(isDelimitedInlineImageEi(0x41, sp)).toBe(false); // preceded by a regular byte
    expect(isDelimitedInlineImageEi(undefined, sp)).toBe(false); // nothing before
    expect(isDelimitedInlineImageEi(sp, 0x58)).toBe(false); // followed by a regular byte ('EIX')
    expect(isDelimitedInlineImageEi(sp, 0x31)).toBe(false);
  });
});

// ------------------------------------------------------------------ AcroForm widgets

function widgetDoc(): PdfDocumentIR {
  const objs: string[] = [
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R 6 0 R 7 0 R 8 0 R 9 0 R 10 0 R 11 0 R] /Q 2 >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Annots [5 0 R 6 0 R 7 0 R 8 0 R 9 0 R 10 0 R 11 0 R] >>',
    streamObj('0 0 1 rg 0 0 10 10 re f'),
    // 5: comb field, MaxLen inherited from the parent, /Q from the parent, gray border, CMYK background.
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (comb) /Rect [10 10 110 30] /Parent 12 0 R /Ff 16777216 /MK << /BC [0.5] /BG [0 0 0 0.5] >> >>',
    // 6: comb + multiline → comb is suppressed.
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (combml) /Rect [10 40 110 60] /Ff 16781312 /MaxLen 5 /Q 0 >>',
    // 7: password, RGB colors, no /Q on the widget → falls back to /AcroForm /Q 2 (right).
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (pw) /Rect [10 70 110 90] /Ff 8192 /MK << /BC [1 0 0] /BG [0 1 0] >> >>',
    // 8: multiline + read-only, centered via the widget's own /Q.
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (ml) /Rect [10 100 110 130] /Ff 4097 /Q 1 /MaxLen 0 >>',
    // 9: malformed values everywhere: must not throw and must produce no metadata.
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (bad) /Rect [10 140 110 160] /Q (x) /MaxLen -3 /MK << /BC [1 2] /BG (red) >> /AP << /N 99 0 R >> >>',
    // 10: file-select + comb → no comb.
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (file) /Rect [120 10 190 30] /Ff 17825792 /MaxLen 4 >>',
    // 11: checkbox: text-only flags are not reported.
    '<< /Type /Annot /Subtype /Widget /FT /Btn /T (chk) /Rect [120 40 140 60] /Ff 4096 /MaxLen 3 /MK << /BC [0] >> >>',
    // 12: field parent carrying /MaxLen and /Q.
    '<< /T (grp) /MaxLen 6 /Q 1 /Kids [5 0 R] >>',
  ];
  return parsePdf(buildPdf(objs)) as PdfDocumentIR;
}

describe('AcroForm widget appearance & flags', () => {
  const doc = widgetDoc();
  const byName = (n: string): PdfAnnotation => {
    const a = doc.pages[0]?.annotations.find((x) => x.fieldName === n || x.fieldName?.endsWith(`.${n}`));
    expect(a, `widget ${n}`).toBeDefined();
    return a as PdfAnnotation;
  };

  it('produces a valid IR', () => {
    expect(() => validateDocumentIR(doc)).not.toThrow();
    expect(doc.pages[0]?.annotations.filter((a) => a.kind === 'widget')).toHaveLength(7);
  });

  it('inherits /Q, /MaxLen and converts /MK colors; sets comb', () => {
    const a = byName('comb');
    expect(a.textAlign).toBe('center');
    expect(a.maxLen).toBe(6);
    expect(a.comb).toBe(true);
    expect(a.borderColor).toBe('#808080');
    expect(a.backgroundColor).toBe('#808080');
    expect(a.multiline).toBeUndefined();
    expect(a.password).toBeUndefined();
    expect(a.readOnly).toBeUndefined();
  });

  it('suppresses comb when Multiline, Password or FileSelect is set', () => {
    const ml = byName('combml');
    expect(ml.maxLen).toBe(5);
    expect(ml.multiline).toBe(true);
    expect(ml.comb).toBeUndefined();
    expect(ml.textAlign).toBe('left'); // the widget's own /Q 0 beats /AcroForm /Q 2
    expect(byName('file').comb).toBeUndefined();
    expect(byName('file').maxLen).toBe(4);
  });

  it('falls back to /AcroForm /Q, reads password and RGB colors', () => {
    const a = byName('pw');
    expect(a.password).toBe(true);
    expect(a.textAlign).toBe('right');
    expect(a.borderColor).toBe('#ff0000');
    expect(a.backgroundColor).toBe('#00ff00');
    expect(a.comb).toBeUndefined();
  });

  it('reads multiline + read-only; a zero /MaxLen is ignored', () => {
    const a = byName('ml');
    expect(a.multiline).toBe(true);
    expect(a.readOnly).toBe(true);
    expect(a.textAlign).toBe('center');
    expect(a.maxLen).toBeUndefined();
  });

  it('survives malformed /Q, /MaxLen, /MK and /AP values', () => {
    const a = byName('bad');
    expect(a.maxLen).toBeUndefined();
    expect(a.borderColor).toBeUndefined();
    expect(a.backgroundColor).toBeUndefined();
    // /Q (x) is not numeric → falls back to /AcroForm /Q.
    expect(a.textAlign).toBe('right');
  });

  it('does not report text-only flags on non-text fields', () => {
    const a = byName('chk');
    expect(a.fieldType).toBe('checkbox');
    expect(a.multiline).toBeUndefined();
    expect(a.maxLen).toBeUndefined();
    expect(a.borderColor).toBe('#000000');
  });

  it('keeps non-widget annotations free of widget metadata', () => {
    const objs = [
      ...textPage('0 0 10 10 re f', '/Annots [5 0 R]'),
      '<< /Type /Annot /Subtype /Link /Rect [0 0 10 10] /Border [0 0 0] /MK << /BC [1 0 0] >> /Q 2 >>',
    ];
    const d = parsePdf(buildPdf(objs)) as PdfDocumentIR;
    const a = d.pages[0]?.annotations[0];
    expect(a?.kind).toBe('link');
    expect(a?.textAlign).toBeUndefined();
    expect(a?.borderColor).toBeUndefined();
  });
});

// ------------------------------------------------------------------ parser recovery

describe('PDF parser recovery', () => {
  it('concatenates /Contents array streams with a newline so tokens never glue together', () => {
    // Without a separator the final `f` of part two would merge with `re` of part one into `ref`.
    const d = parsePdf(buildPdf(textPage(['1 0 0 rg 0 0 50 50 re', 'f']))) as PdfDocumentIR;
    expect(d.pages[0]?.paths.length).toBe(1);
    expect(d.pages[0]?.paths[0]?.fill).toBe('#ff0000');
    // Numeric operands split across streams must also stay separate: "10" + "20 re" is two numbers, not 1020.
    const d2 = parsePdf(buildPdf(textPage(['0 0 1 rg 5 5 10', '20 30 re f']))) as PdfDocumentIR;
    const p = d2.pages[0]?.paths[0];
    expect(p).toBeDefined();
    expect(d2.pages[0]?.paths.length).toBe(1);
  });

  it('recovers when junk precedes %PDF- within the first 1,024 bytes', () => {
    const base = textPage('0 0 1 rg 0 0 50 50 re f');
    const d = parsePdf(buildPdf(base, { prefix: 'X'.repeat(300) + '\n' })) as PdfDocumentIR;
    expect(d.pages).toHaveLength(1);
    expect(d.pages[0]?.paths).toHaveLength(1);
    expect(() => validateDocumentIR(d)).not.toThrow();
  });

  it('accepts a header at byte 1,000 and rejects one past the 1,024 byte window', () => {
    const base = textPage('0 0 1 rg 0 0 50 50 re f');
    const ok = parsePdf(buildPdf(base, { prefix: ' '.repeat(1000) })) as PdfDocumentIR;
    expect(ok.pages).toHaveLength(1);
    expect(() => parsePdf(buildPdf(base, { prefix: ' '.repeat(1100) }))).toThrow(/%PDF-/);
  });

  it('finds startxref with trailing padding of 1,024+ bytes after %%EOF', () => {
    const pdf = buildPdf(textPage('0 0 1 rg 0 0 50 50 re f'));
    const padded = new Uint8Array(pdf.length + 1500);
    padded.set(pdf);
    padded.fill(0x0a, pdf.length);
    const d = parsePdf(padded) as PdfDocumentIR;
    expect(d.pages).toHaveLength(1);
    expect(d.pages[0]?.paths).toHaveLength(1);
  });

  it('rebuilds a missing xref table instead of failing', () => {
    const pdf = buildPdf(textPage('0 0 1 rg 0 0 50 50 re f'));
    const text = Buffer.from(pdf).toString('latin1');
    const cut = text.slice(0, text.indexOf('xref\n0 '));
    const d = parsePdf(new Uint8Array(Buffer.from(cut, 'latin1'))) as PdfDocumentIR;
    expect(d.pages).toHaveLength(1);
  });

  it('stops an inline image at a delimited EI and keeps parsing later operators', () => {
    const content = 'q 10 0 0 10 0 0 cm BI /W 1 /H 1 /CS /G /BPC 8 ID ÿ EI Q 1 0 0 rg 0 0 20 20 re f';
    const d = parsePdf(buildPdf(textPage(content))) as PdfDocumentIR;
    expect(d.pages[0]?.paths).toHaveLength(1);
    expect(d.pages[0]?.paths[0]?.fill).toBe('#ff0000');
  });
});

// ------------------------------------------------------------------ corpus PDFs

const corpusFiles = ['alloy-pdf-bad-widget-ap.pdf', 'd25-archival-accessibility.pdf', 'd26-forms-appearances.pdf'];

describe.each(corpusFiles)('corpus %s', (name) => {
  const path = resolve(CORPUS, name);
  it.skipIf(!existsSync(path))('parses without throwing and yields a valid IR', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    expect(doc.kind).toBe('pdf');
    expect(doc.pages.length).toBeGreaterThan(0);
    expect(() => validateDocumentIR(doc)).not.toThrow();
    expect(doc.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code)).toEqual([]);
  });
});

describe('corpus d26-forms-appearances.pdf widgets', () => {
  const path = resolve(CORPUS, 'd26-forms-appearances.pdf');
  it.skipIf(!existsSync(path))('exposes widget metadata consistently', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const widgets = doc.pages.flatMap((p) => p.annotations).filter((a) => a.kind === 'widget');
    expect(widgets.length).toBeGreaterThan(0);
    for (const w of widgets) {
      if (w.comb === true) expect(w.maxLen ?? 0).toBeGreaterThan(0);
      if (w.comb === true) {
        expect(w.multiline).toBeUndefined();
        expect(w.password).toBeUndefined();
      }
      for (const c of [w.borderColor, w.backgroundColor]) if (c !== undefined) expect(c).toMatch(/^#[0-9a-f]{6}$/);
      if (w.textAlign !== undefined) expect(['left', 'center', 'right']).toContain(w.textAlign);
    }
  });
});

// ------------------------------------------------------------------ ODP

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
].join(' ');

function makeOdp(contentXml: string): Uint8Array {
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(contentXml),
  });
}

describe('ODP shape fills, strokes and table cell layout', () => {
  const content = `<?xml version="1.0"?>
<office:document-content ${NS} office:version="1.3">
  <office:automatic-styles>
    <style:style style:name="gr1" style:family="graphic">
      <style:graphic-properties draw:fill="solid" draw:fill-color="#336699" draw:stroke="solid" svg:stroke-color="#ff0000" svg:stroke-width="0.1cm"/>
    </style:style>
    <style:style style:name="gr2" style:family="graphic">
      <style:graphic-properties draw:fill="none" draw:stroke="none"/>
    </style:style>
    <style:style style:name="ce1" style:family="table-cell">
      <style:table-cell-properties fo:padding="0.2cm" fo:background-color="#ffcc00" style:vertical-align="middle"/>
    </style:style>
    <style:style style:name="ce2" style:family="table-cell">
      <style:table-cell-properties fo:padding-left="0.1cm" fo:padding-top="0.3cm" style:vertical-align="bottom"/>
    </style:style>
  </office:automatic-styles>
  <office:body><office:presentation>
    <draw:page draw:name="p1">
      <draw:custom-shape draw:style-name="gr1" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="3cm">
        <draw:enhanced-geometry draw:type="ellipse"/>
      </draw:custom-shape>
      <draw:custom-shape draw:style-name="gr2" svg:x="6cm" svg:y="1cm" svg:width="4cm" svg:height="3cm">
        <draw:enhanced-geometry draw:type="ellipse"/>
      </draw:custom-shape>
      <draw:frame svg:x="1cm" svg:y="6cm" svg:width="10cm" svg:height="4cm">
        <table:table>
          <table:table-column/><table:table-column/>
          <table:table-row>
            <table:table-cell table:style-name="ce1"><text:p>A</text:p></table:table-cell>
            <table:table-cell table:style-name="ce2"><text:p>B</text:p></table:table-cell>
          </table:table-row>
        </table:table>
      </draw:frame>
    </draw:page>
  </office:presentation></office:body>
</office:document-content>`;

  const ir = parseOdp(makeOdp(content));
  const els = ir.slides[0]?.elements ?? [];
  const shapes = els.flatMap((e) => (e.content.type === 'shape' ? [e.content] : []));

  it('resolves solid fill, stroke color and stroke width onto shapes', () => {
    const s = shapes[0];
    expect(s?.fill?.toLowerCase()).toBe('#336699');
    expect(s?.stroke?.toLowerCase()).toBe('#ff0000');
    expect(s?.strokeWidthPt).toBeCloseTo(2.835, 2); // 0.1cm
  });

  it('maps a zero stroke width to a visible hairline and tolerates draw:stroke-color', () => {
    const xml = `<?xml version="1.0"?>
<office:document-content ${NS} office:version="1.3">
  <office:automatic-styles>
    <style:style style:name="gh" style:family="graphic"><style:graphic-properties draw:stroke="solid" svg:stroke-color="#00ff00" svg:stroke-width="0cm"/></style:style>
    <style:style style:name="gd" style:family="graphic"><style:graphic-properties draw:stroke="solid" draw:stroke-color="#0000ff" svg:stroke-width="1pt"/></style:style>
  </office:automatic-styles>
  <office:body><office:presentation><draw:page draw:name="p1">
    <draw:custom-shape draw:style-name="gh" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>
    <draw:custom-shape draw:style-name="gd" svg:x="6cm" svg:y="1cm" svg:width="4cm" svg:height="3cm"><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape>
  </draw:page></office:presentation></office:body>
</office:document-content>`;
    const sh = parseOdp(makeOdp(xml)).slides[0]?.elements.flatMap((e) => (e.content.type === 'shape' ? [e.content] : [])) ?? [];
    expect(sh[0]?.stroke).toBe('#00ff00');
    expect(sh[0]?.strokeWidthPt).toBeGreaterThan(0);
    expect(sh[0]?.strokeWidthPt).toBeLessThan(0.75);
    expect(sh[1]?.stroke).toBe('#0000ff');
    expect(sh[1]?.strokeWidthPt).toBeCloseTo(1, 5);
  });

  it('honours draw:fill="none" and draw:stroke="none"', () => {
    const s = shapes[1];
    expect(s?.fill).toBeUndefined();
    expect(s?.stroke).toBeUndefined();
    expect(s?.strokeWidthPt).toBeUndefined();
  });

  it('resolves table-cell padding, background and vertical alignment', () => {
    const table = els.flatMap((e) => (e.content.type === 'table' ? [e.content.table] : []))[0] as TableBlock | undefined;
    const cells = table?.rows[0]?.cells ?? [];
    expect(cells).toHaveLength(2);
    expect(cells[0]?.backgroundColor?.toLowerCase()).toBe('#ffcc00');
    expect(cells[0]?.verticalAlign).toBe('middle');
    expect(cells[0]?.paddingPt?.top).toBeCloseTo(5.669, 2); // 0.2cm
    expect(cells[0]?.paddingPt?.left).toBeCloseTo(5.669, 2);
    expect(cells[1]?.verticalAlign).toBe('bottom');
    expect(cells[1]?.paddingPt?.left).toBeCloseTo(2.835, 2);
    expect(cells[1]?.paddingPt?.top).toBeCloseTo(8.504, 2);
    expect(cells[1]?.backgroundColor).toBeUndefined();
    expect(() => validateDocumentIR(ir)).not.toThrow();
  });
});

describe.skipIf(!existsSync(loShapesPath))('lo-shapes-test.odp', () => {
  const ir = parseOdp(new Uint8Array(readFileSync(loShapesPath))) as PresentationIR;
  const shapes = ir.slides.flatMap((s) => s.elements).flatMap((e) => (e.content.type === 'shape' ? [e.content] : []));

  it('parses into a valid presentation with many shapes', () => {
    expect(ir.kind).toBe('presentation');
    expect(ir.slides.length).toBeGreaterThan(3);
    expect(shapes.length).toBeGreaterThan(20);
    expect(() => validateDocumentIR(ir)).not.toThrow();
  });

  it('resolves fills and strokes with widths onto slide shapes', () => {
    const filled = shapes.filter((s) => s.fill !== undefined || s.fillGradient !== undefined);
    const stroked = shapes.filter((s) => s.stroke !== undefined);
    expect(filled.length).toBeGreaterThan(0);
    expect(stroked.length).toBeGreaterThan(0);
    for (const s of filled) if (s.fill !== undefined) expect(s.fill).toMatch(/^#[0-9a-fA-F]{6}$|^rgba?\(/);
    for (const s of stroked) {
      expect(s.strokeWidthPt).toBeGreaterThan(0);
      expect(s.stroke).toMatch(/^#[0-9a-fA-F]{6}$|^rgba?\(/);
    }
  });

  it('keeps the table slide cells intact', () => {
    const tables = ir.slides.flatMap((s) => s.elements).flatMap((e) => (e.content.type === 'table' ? [e.content.table] : []));
    expect(tables.length).toBe(2);
    expect(tables[0]?.rows[0]?.cells).toHaveLength(7);
    expect(tables[1]?.rows).toHaveLength(9);
  });
});
