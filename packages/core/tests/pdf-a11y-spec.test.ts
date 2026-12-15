import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';
import { DiagnosticCollector } from '../src/diagnostics.js';
import { ContentInterpreter, type InternalSpan } from '../src/formats/pdf/contentStream.js';
import { extractWidgetTu, readStructTree } from '../src/formats/pdf/interactive.js';
import { OcgState } from '../src/formats/pdf/ocg.js';
import { findPdfHeader, openPdf } from '../src/formats/pdf/xref.js';
import type { Matrix } from '../src/formats/pdf/specHelpers.js';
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

function buildPdf(objects: Readonly<Record<number, Body>>): Uint8Array {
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
  xref += `trailer\n<< /Size ${max + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(enc(xref));
  return cat(...chunks);
}

function onePage(content: string, opts: { page?: string; extra?: Record<number, Body>; catalog?: string } = {}): Uint8Array {
  return buildPdf({
    1: `<< /Type /Catalog /Pages 2 0 R ${opts.catalog ?? ''} >>`,
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R ${opts.page ?? ''} >>`,
    4: { dict: '', data: content },
    5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    ...(opts.extra ?? {}),
  });
}

function interpretContentStream(content: string): InternalSpan[] {
  const bytes = onePage(content);
  const header = findPdfHeader(bytes);
  expect(header).toBeDefined();
  const diag = new DiagnosticCollector();
  const reader = openPdf(bytes, header!, diag);
  const pageRef = reader.trailer.m.get('Root');
  const catalog = reader.dict(pageRef);
  const pages = reader.dict(catalog?.m.get('Pages'));
  const kids = reader.array(pages?.m.get('Kids')) ?? [];
  const pageObj = reader.dict(kids[0]);
  expect(pageObj).toBeDefined();
  const resources = reader.dict(pageObj!.m.get('Resources'));
  const contentsRef = pageObj!.m.get('Contents');
  const stream = reader.stream(contentsRef);
  expect(stream).toBeDefined();
  const data = reader.decoded(stream!);
  const base: Matrix = [1, 0, 0, -1, 0, 792];
  const shared = {
    reader,
    ocg: new OcgState(reader, undefined),
    assets: {},
    fonts: new Map(),
    fontCache: new WeakMap(),
    imageIds: new Map(),
  };
  const interp = new ContentInterpreter(shared, base, { widthPt: 612, heightPt: 792 });
  interp.run(data, resources);
  return interp.out.spans;
}

describe('ISO 32000-1 §12.5.2 /Page /Tabs annotation traversal', () => {
  it('parses /Tabs /S and /Tabs /R onto page.tabOrder', () => {
    for (const tabs of ['S', 'R'] as const) {
      const doc = parsePdf(onePage('', { page: `/Tabs /${tabs}` })) as PdfDocumentIR;
      expect(doc.pages[0]?.tabOrder).toBe(tabs);
    }
  });

  it('ignores invalid /Tabs values', () => {
    const doc = parsePdf(onePage('', { page: '/Tabs /Z' })) as PdfDocumentIR;
    expect(doc.pages[0]?.tabOrder).toBeUndefined();
  });
});

describe('ISO 32000-1 §14.7.2 /OBJR and §14.8.5.7 table /Scope', () => {
  it('records OBJR object refs and TH table attributes on MCIDs', () => {
    const bytes = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 8 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
      8: '<< /Type /StructTreeRoot /K [9 0 R 12 0 R] >>',
      9: '<< /S /Table /K 10 0 R >>',
      10: '<< /S /TH /A << /O /Table /Scope /Column /ColSpan 2 >> /Pg 3 0 R /K 11 0 R >>',
      11: '<< /Type /MCR /MCID 0 /Pg 3 0 R >>',
      12: '<< /S /Link /Pg 3 0 R /K 13 0 R >>',
      13: '<< /Type /OBJR /Obj 14 0 R /Pg 3 0 R >>',
      14: '<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] >>',
    });
    const diag = new DiagnosticCollector();
    const reader = openPdf(bytes, findPdfHeader(bytes)!, diag);
    const catalog = reader.dict(reader.trailer.m.get('Root'));
    expect(catalog).toBeDefined();
    const struct = readStructTree(reader, catalog!);
    expect(struct).toBeDefined();
    expect(struct!.tableAttrs.get(3)?.get(0)).toEqual({ scope: 'Column', colSpan: 2 });
    expect(struct!.objRefs).toEqual([{ pageObjNum: 3, objNum: 14, role: 'Link' }]);
  });
});

describe('ISO 32000-1 §12.7.3.1 /TU widget field descriptions', () => {
  it('prefers /TU on the widget over /Contents for PdfAnnotation.contents', () => {
    const doc = parsePdf(
      onePage('', {
        catalog: '/AcroForm << /Fields [6 0 R] >>',
        page: '/Annots [6 0 R]',
        extra: {
          6: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (field1) /TU (Accessible name) /Contents (Legacy contents) /Rect [10 10 100 30] >>',
        },
      }),
    ) as PdfDocumentIR;
    const w = doc.pages[0]!.annotations.find((a) => a.kind === 'widget');
    expect(w?.contents).toBe('Accessible name');
  });

  it('inherits /TU from a /Parent field dictionary', () => {
    const doc = parsePdf(
      onePage('', {
        catalog: '/AcroForm << /Fields [7 0 R] >>',
        page: '/Annots [6 0 R]',
        extra: {
          7: '<< /FT /Tx /T (parentField) /TU (Parent TU label) /Kids [6 0 R] >>',
          6: '<< /Type /Annot /Subtype /Widget /Parent 7 0 R /Rect [10 10 100 30] /Contents (ignored when TU present) >>',
        },
      }),
    ) as PdfDocumentIR;
    const w = doc.pages[0]!.annotations.find((a) => a.kind === 'widget');
    expect(w?.contents).toBe('Parent TU label');
  });

  it('extractWidgetTu returns inherited TU for Phase 2 wiring', () => {
    const bytes = onePage('', {
      page: '/Annots [6 0 R]',
      extra: {
        7: '<< /FT /Tx /TU (Inherited only) /Kids [6 0 R] >>',
        6: '<< /Type /Annot /Subtype /Widget /Parent 7 0 R /Rect [0 0 1 1] >>',
      },
    });
    const reader = openPdf(bytes, findPdfHeader(bytes)!, new DiagnosticCollector());
    const annot = reader.dict({ t: 'ref', n: 6, g: 0 });
    expect(annot).toBeDefined();
    expect(extractWidgetTu(reader, annot!)).toBe('Inherited only');
  });
});

describe('ISO 32000-1 §14.8.2.2 /Artifact and §14.9.3–4 BDC /ActualText /Alt', () => {
  it('tags spans inside /Artifact BMC with isArtifact without suppressing text', () => {
    const content = `/Artifact BMC BT /F1 12 Tf 72 720 Td (Header chrome) Tj ET EMC BT /F1 12 Tf 72 700 Td (Body) Tj ET`;
    const spans = interpretContentStream(content);
    expect(spans.length).toBe(2);
    const artifactSpan = spans.find((s) => s.span.text === 'Header chrome');
    const bodySpan = spans.find((s) => s.span.text === 'Body');
    expect(artifactSpan?.isArtifact).toBe(true);
    expect(bodySpan?.isArtifact).toBeUndefined();
  });

  it('attaches /ActualText and /Alt from BDC properties onto emitted spans', () => {
    const content = `/P << /MCID 1 /ActualText (replacement) /Alt (description) >> BDC BT /F1 12 Tf 72 720 Td (visible) Tj ET EMC`;
    const spans = interpretContentStream(content);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.actualText).toBe('replacement');
    expect(spans[0]?.altText).toBe('description');
    expect(spans[0]?.mcid).toBe(1);
  });
});