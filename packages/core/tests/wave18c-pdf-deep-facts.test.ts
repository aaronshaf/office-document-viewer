import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { loadWasmJpxSync } from '@office-document-viewer/wasm-jpx';

import { parsePdf, type PdfDocumentIR } from '../src/index.js';
import { readPdfProfiles } from '../src/formats/pdf/index.js';
import { encodePng, unPremultiplyJpxPng } from '../src/formats/pdf/images.js';
import { zlibSync } from 'fflate';
import {
  evaluatePdfSimpleCalc,
  parseAfSimpleCalculate,
  detectDynamicXfa,
  readAcroForm,
  parseFieldMdpFromSignature,
} from '../src/formats/pdf/interactive.js';
import {
  detectPdfShadowAttackRisk,
  effectivePdfEnd,
  isFieldLockedByMdp,
  sha1Bytes,
  parsePdfDssSummary,
} from '../src/formats/pdf/signatures.js';
import { DiagnosticCollector } from '../src/diagnostics.js';
import { findPdfHeader, openPdf } from '../src/formats/pdf/xref.js';

const CORPUS = resolve(import.meta.dirname, '../../../tools/validation/corpus/pdfjs');
const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

type PdfBody = string | { dict: string; data: string | Uint8Array };

function buildPdf(
  objects: Readonly<Record<number, PdfBody>>,
  opts: { version?: string } = {},
): Uint8Array {
  const hdr = enc(`${opts.version ?? '%PDF-1.7'}\n`);
  const parts: Uint8Array[] = [hdr];
  let off = hdr.length;
  const offs = new Map<number, number>();
  const nums = Object.keys(objects)
    .map(Number)
    .sort((a, b) => a - b);
  for (const n of nums) {
    offs.set(n, off);
    const body = objects[n]!;
    if (typeof body === 'string') {
      const chunk = enc(`${n} 0 obj\n${body}\nendobj\n`);
      parts.push(chunk);
      off += chunk.length;
    } else {
      const data = typeof body.data === 'string' ? enc(body.data) : body.data;
      const head = enc(`${n} 0 obj\n${body.dict.replace(/>>\s*$/, '')} /Length ${data.length} >>\nstream\n`);
      const tail = enc('\nendstream\nendobj\n');
      parts.push(head, data, tail);
      off += head.length + data.length + tail.length;
    }
  }
  const xrefAt = off;
  let xref = `xref\n0 ${nums.length + 1}\n0000000000 65535 f \n`;
  for (const n of nums) xref += `${String(offs.get(n)).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${nums.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  parts.push(enc(xref));
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

describe('Wave 18C odf-pdf-deep pure helpers', () => {
  it('matches af-simple-sum, af-simple-avg-floor, af-simple-min-negative', () => {
    expect(evaluatePdfSimpleCalc('SUM', [1, 2, 3, 4])).toBe(10);
    expect(evaluatePdfSimpleCalc('AVG', [1, 2, 2])).toBe(1);
    expect(evaluatePdfSimpleCalc('MIN', [5, -2, 9])).toBe(-2);
    expect(evaluatePdfSimpleCalc('MAX', [5, -2, 9])).toBe(9);
    expect(evaluatePdfSimpleCalc('PRD', [2, 3, 4])).toBe(24);
    expect(evaluatePdfSimpleCalc('SUM', [])).toBe(0);
  });

  it('matches fieldmdp-include-miss', () => {
    expect(
      isFieldLockedByMdp({ action: 'Include', fields: ['Name', 'Total'] }, 'Email'),
    ).toBe(false);
    expect(isFieldLockedByMdp({ action: 'Include', fields: ['Name', 'Total'] }, 'Name')).toBe(true);
    expect(isFieldLockedByMdp({ action: 'All', fields: [] }, 'Any')).toBe(true);
    expect(isFieldLockedByMdp({ action: 'Exclude', fields: ['Skip'] }, 'Keep')).toBe(true);
    expect(isFieldLockedByMdp({ action: 'Exclude', fields: ['Skip'] }, 'Skip')).toBe(false);
  });
});

describe('Wave 18C AFSimple_Calculate parsing', () => {
  it('parses SUM with new Array and bracket literals', () => {
    expect(
      parseAfSimpleCalculate('AFSimple_Calculate("SUM", new Array("a","b","c"));'),
    )?.toEqual({ op: 'SUM', sources: ['a', 'b', 'c'] });
    expect(parseAfSimpleCalculate('AFSimple_Calculate("AVG", ["x","y"]);'))?.toEqual({
      op: 'AVG',
      sources: ['x', 'y'],
    });
  });
});

describe('Wave 18C JPX /SMaskInData 2 + /Matte', () => {
  it('decodes jpx_smaskindata.pdf with PNG assets after SMaskInData handling', () => {
    const pdfPath = resolve(CORPUS, 'jpx_smaskindata.pdf');
    const doc = parsePdf(new Uint8Array(readFileSync(pdfPath))) as PdfDocumentIR;
    const images = doc.pages.flatMap((p) => p.images);
    expect(images).toHaveLength(4);
    for (const img of images) {
      const asset = doc.assets[img.assetId]!;
      expect(asset.mimeType).toBe('image/png');
      expect([...asset.bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    }
    loadWasmJpxSync();
  });

  it('unPremultiplyJpxPng inverts premultiplied matte black', () => {
    const premul = new Uint8Array([128, 64, 32, 128]);
    const tiny = encodePng(1, 1, 4, premul);
    const out = unPremultiplyJpxPng(tiny, [0, 0, 0]);
    expect(out).toBeDefined();
    expect(out!.length).toBeGreaterThan(50);
    const px = decodePngPixel(out!);
    expect(px[0]).toBeGreaterThan(premul[0] as number);
  });
});

function decodePngPixel(png: Uint8Array): number[] {
  let pos = 8;
  const idat: Uint8Array[] = [];
  for (;;) {
    const len = (png[pos]! << 24) | (png[pos + 1]! << 16) | (png[pos + 2]! << 8) | png[pos + 3]!;
    const type = String.fromCharCode(png[pos + 4]!, png[pos + 5]!, png[pos + 6]!, png[pos + 7]!);
    if (type === 'IDAT') idat.push(png.subarray(pos + 8, pos + 8 + len));
    if (type === 'IEND') break;
    pos += 12 + len;
  }
  const cat = new Uint8Array(idat.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of idat) {
    cat.set(p, o);
    o += p.length;
  }
  const raw = zlibSync(cat, { windowBits: 15 });
  return [raw[1]!, raw[2]!, raw[3]!, raw[4]!];
}

describe('Wave 18C signatures & PAdES', () => {
  it('sha1Bytes matches node crypto for VRI keys', () => {
    const data = Uint8Array.of(0x30, 0x03, 0x01, 0x02, 0x03);
    const hex = [...sha1Bytes(data)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    expect(hex).toBe(createHash('sha1').update(data).digest('hex').toUpperCase());
  });

  it('detects shadow-attack incremental tail', () => {
    const signed = enc('%PDF-1.7\n% signed body\n%%EOF\n');
    const inc = enc(
      '\n1 0 obj\n<< /Type /Page /Annots [2 0 R] >>\nendobj\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Prev 10 /Root 1 0 R >>\nstartxref\n50\n%%EOF\n',
    );
    const bytes = new Uint8Array(signed.length + inc.length);
    bytes.set(signed);
    bytes.set(inc, signed.length);
    expect(detectPdfShadowAttackRisk(bytes, signed.length)).toBe(true);
    expect(effectivePdfEnd(bytes)).toBeGreaterThanOrEqual(signed.length);
  });

  it('marks ETSI.RFC3161 DocTimeStamp signatures', () => {
    const pdf = enc(
      `%PDF-1.4
1 0 obj<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] >>endobj
4 0 obj<< /FT /Sig /T (ts) /V 5 0 R /Subtype /Widget /Rect [0 0 10 10] >>endobj
5 0 obj<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.RFC3161 /ByteRange [0 40 40 400] /Contents <> >>endobj
xref
0 6
trailer<< /Size 6 /Root 1 0 R >>
startxref
0
%%EOF`,
    );
    const doc = parsePdf(pdf);
    expect(doc.signatures?.[0]?.isDocTimeStamp).toBe(true);
    expect(doc.signatures?.[0]?.subFilter).toBe('ETSI.RFC3161');
  });

  it('parses FieldMDP on signature dictionaries', () => {
    const pdf = enc(
      `%PDF-1.4
1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>endobj
5 0 obj<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 500 500 500]
/Reference [6 0 R] /Contents <> >>endobj
6 0 obj<< /TransformMethod /FieldMDP /TransformParams 7 0 R >>endobj
7 0 obj<< /Type /TransformParams /Action /Include /Fields [(Total)] >>endobj
xref
0 8
trailer<< /Size 8 /Root 1 0 R >>
startxref
0
%%EOF`,
    );
    const reader = openPdf(pdf, findPdfHeader(pdf)!, new DiagnosticCollector());
    const sig = reader.dict(reader.getObject(5))!;
    expect(parseFieldMdpFromSignature(reader, sig)).toEqual({
      action: 'Include',
      fields: ['Total'],
    });
  });
});

describe('Wave 18C XFA dynamic stub', () => {
  it('sets hasDynamicXfa and XFA_DYNAMIC_FORM diagnostic', () => {
    const pdf = enc(
      `%PDF-1.4
1 0 obj<< /Type /Catalog /Pages 2 0 R /AcroForm << /XFA [ (tpl) 4 0 R ] >> >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>endobj
4 0 obj<< /Length 11 >>stream\n<xdp>x</xdp>\nendstream endobj
xref
0 5
trailer<< /Size 5 /Root 1 0 R >>
startxref
0
%%EOF`,
    );
    const reader = openPdf(pdf, findPdfHeader(pdf)!, new DiagnosticCollector());
    const catalog = reader.dict(reader.trailer.m.get('Root'))!;
    const form = readAcroForm(reader, catalog);
    expect(detectDynamicXfa(reader, catalog, form)).toBe(true);
    const doc = parsePdf(pdf);
    expect(doc.hasDynamicXfa).toBe(true);
    expect(doc.diagnostics.some((d) => d.code === 'XFA_DYNAMIC_FORM')).toBe(true);
  });
});

describe('Wave 18C PDF profiles', () => {
  it('reads PDF/A-4, PDF/UA-2, and PDF/X from XMP and OutputIntents', () => {
    const xmp =
      "<x:xmpmeta><rdf:Description pdfaid:part=\"4\" pdfaid:conformance=\"f\" pdfuaid:part=\"2\"/></x:xmpmeta>";
    expect(/pdfaid:part="([^"]+)"/.exec(xmp)?.[1]).toBe('4');
    expect(/pdfuaid:part="([^"]+)"/.exec(xmp)?.[1]).toBe('2');
    const pdf = buildPdf(
      {
        1: `<< /Type /Catalog /Pages 2 0 R /Metadata 4 0 R /OutputIntents [<< /S /GTS_PDFX /OutputConditionIdentifier (PDF/X-4) >>] >>`,
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>',
        4: { dict: '<< /Type /Metadata /Subtype /XML >>', data: xmp },
      },
      { version: '%PDF-2.0' },
    );
    const reader = openPdf(pdf, findPdfHeader(pdf)!, new DiagnosticCollector());
    const catalog = reader.dict(reader.trailer.m.get('Root'))!;
    expect(readPdfProfiles(reader, catalog)).toEqual({
      pdfA: 'PDF/A-4f',
      pdfUA: 'PDF/UA-2',
      pdfX: 'PDF/X-4',
    });
    expect(parsePdf(pdf).pdfProfiles).toEqual({
      pdfA: 'PDF/A-4f',
      pdfUA: 'PDF/UA-2',
      pdfX: 'PDF/X-4',
    });
  });

  it('extracts AFSimple_Calculate from ISO 32000-1 /AA /C /JavaScript action dict', () => {
    const pdf = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /CO [4 0 R] >> >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] >>',
      4: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (Total) /Rect [10 10 100 30] /AA << /C << /S /JavaScript /JS (AFSimple_Calculate("SUM", new Array("a", "b"))) >> >> >>',
    });
    const doc = parsePdf(pdf);
    const widget = doc.pages[0]?.annotations?.find((a) => a.fieldName === 'Total');
    expect(widget?.simpleCalc).toEqual({ op: 'SUM', sources: ['a', 'b'] });
    expect(doc.calcOrder).toEqual(['Total']);
  });
});

describe('Wave 18C parsePdfDssSummary VRI', () => {
  it('reads /DSS /VRI keys', () => {
    const pdf = enc(
      `%PDF-1.4
1 0 obj<< /Type /Catalog /Pages 2 0 R /DSS << /VRI << /ABCD1234 << /Cert [5 0 R] /TU (D:20260101120000Z) >> >> >> >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>endobj
5 0 obj<< /Length 3 >>stream\nCRT\nendstream endobj
xref
0 6
trailer<< /Size 6 /Root 1 0 R >>
startxref
0
%%EOF`,
    );
    const reader = openPdf(pdf, findPdfHeader(pdf)!, new DiagnosticCollector());
    const dss = parsePdfDssSummary(reader);
    expect(dss?.vriEntries[0]?.key).toBe('ABCD1234');
  });
});