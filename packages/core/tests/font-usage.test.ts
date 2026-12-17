import { describe, expect, it } from 'vitest';
import {
  collectDocumentFontUsage,
  parseDocument,
  parsePdf,
  type FlowDocumentIR,
  type OfficeDocumentIR,
  type PageSetup,
  type ParagraphBlock,
  type PdfDocumentIR,
  type PresentationIR,
} from '../src/index.js';

const DEFAULT_PAGE_SETUP: PageSetup = {
  widthPt: 612,
  heightPt: 792,
  orientation: 'portrait',
  marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
  headerDistancePt: 36,
  footerDistancePt: 36,
  columns: 1,
  differentFirstPage: true,
  evenAndOddHeaders: true,
};

function para(children: ParagraphBlock['children'], extra?: Partial<ParagraphBlock>): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children,
    ...extra,
  };
}

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function buildMarkedPdf(marked: boolean): Uint8Array {
  const objects: Record<number, string | { dict: string; data: string }> = {
    1: `<< /Type /Catalog /Pages 2 0 R /MarkInfo << /Marked ${marked ? 'true' : 'false'} >> /StructTreeRoot 6 0 R >>`,
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    4: {
      dict: '',
      data: '/H1 << /MCID 0 >> BDC BT /F1 18 Tf 72 700 Td (Heading) Tj ET EMC /P << /MCID 1 >> BDC BT /F1 11 Tf 72 660 Td (Body copy) Tj ET EMC',
    },
    5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    6: '<< /Type /StructTreeRoot /K [7 0 R 8 0 R] >>',
    7: '<< /Type /StructElem /S /H1 /Pg 3 0 R /K 0 >>',
    8: '<< /Type /StructElem /S /P /Pg 3 0 R /K 1 >>',
  };

  const parts: Uint8Array[] = [enc('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let len = parts[0]!.length;
  const offsets = new Map<number, number>();
  for (const [numStr, body] of Object.entries(objects)) {
    const n = Number(numStr);
    offsets.set(n, len);
    const piece =
      typeof body === 'string'
        ? enc(`${n} 0 obj\n${body}\nendobj\n`)
        : enc(`${n} 0 obj\n<< ${body.dict} /Length ${body.data.length} >>\nstream\n${body.data}\nendstream\nendobj\n`);
    parts.push(piece);
    len += piece.length;
  }
  const max = Math.max(...offsets.keys());
  let xref = `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= max; i += 1) {
    const off = offsets.get(i);
    xref += off === undefined ? '0000000000 00000 f \n' : `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${max + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  parts.push(enc(xref));
  const out = new Uint8Array(parts.reduce((acc, p) => acc + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

describe('collectDocumentFontUsage', () => {
  it('collects active FlowDocumentIR runs across body, tables, headers, footers, footnotes, list markers, fields, and math while marking unused fontTable entries declaredOnly', () => {
    const doc: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [
        { name: 'Calibri' },
        { name: 'Georgia' },
        { name: 'UnusedWordTemplateFont' },
        { name: 'Wingdings' },
        { name: 'Cambria Math' },
      ],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      sections: [
        {
          id: 'sec-1',
          pageSetup: DEFAULT_PAGE_SETUP,
          header: {
            defaultBlocks: [para([{ kind: 'text', text: 'Hdr', style: { fontFamily: 'Trebuchet MS', italic: true } }])],
            firstBlocks: [para([{ kind: 'text', text: 'FirstHdr', style: { fontFamily: 'Consolas' } }])],
            evenBlocks: [para([{ kind: 'text', text: 'EvenHdr', style: { fontFamily: 'Verdana', bold: true } }])],
          },
          footer: {
            defaultBlocks: [
              para([
                { kind: 'field', fieldType: 'page', fallbackText: '1', style: { fontFamily: 'Tahoma' } },
              ]),
            ],
          },
          blocks: [
            para([
              { kind: 'text', text: 'AB', style: { fontFamily: 'Calibri' } },
              { kind: 'text', text: 'C', style: { fontFamily: 'calibri', bold: true, italic: true } },
              { kind: 'hyperlink', href: 'https://example.com', external: true, children: [{ kind: 'text', text: 'λ', style: { fontFamily: 'Calibri' } }] },
            ]),
            para(
              [{ kind: 'text', text: 'Item', style: { fontFamily: 'Calibri' } }],
              {
                list: {
                  listId: 'l1',
                  level: 0,
                  ordered: false,
                  markerText: '•',
                  markerStyle: { fontFamily: 'Symbol', bold: true },
                },
              },
            ),
            para([
              {
                kind: 'math',
                display: 'inline',
                mathml: '<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mi>x</mi></math>',
                fallbackText: 'x∑',
              },
            ]),
            {
              kind: 'table',
              columnWidthsPt: [200],
              rows: [
                {
                  isHeader: false,
                  cantSplit: false,
                  cells: [
                    {
                      colSpan: 1,
                      rowSpan: 1,
                      blocks: [para([{ kind: 'text', text: '中', style: { fontFamily: 'MS Mincho' } }])],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      footnotes: {
        fn1: {
          id: 'fn1',
          kind: 'footnote',
          blocks: [para([{ kind: 'text', text: 'Note', style: { fontFamily: 'Georgia', italic: true } }])],
        },
      },
    };

    const usage = collectDocumentFontUsage(doc);
    const byNorm = new Map(usage.entries.map((e) => [e.normalizedFamily, e]));

    expect(usage.activelyUsed.every((e) => e.declaredOnly === false)).toBe(true);
    expect(usage.declaredOnly.every((e) => e.declaredOnly === true)).toBe(true);

    const calibri = byNorm.get('calibri');
    expect(calibri).toBeDefined();
    expect(calibri?.declaredOnly).toBe(false);
    expect(calibri?.weights).toEqual([400, 700]);
    expect(calibri?.styles).toEqual(['normal', 'italic']);
    expect(calibri?.sampleCodepoints).toContain('A'.codePointAt(0)!);
    expect(calibri?.sampleCodepoints).toContain('λ'.codePointAt(0)!);

    expect(byNorm.get('symbol')).toMatchObject({
      weights: [700],
      styles: ['normal'],
      sampleCodepoints: ['•'.codePointAt(0)!],
      declaredOnly: false,
    });
    expect(byNorm.get('tahoma')).toMatchObject({
      weights: [400],
      styles: ['normal'],
      sampleCodepoints: ['1'.codePointAt(0)!],
      declaredOnly: false,
    });
    expect(byNorm.get('trebuchet ms')).toMatchObject({
      weights: [400],
      styles: ['italic'],
      declaredOnly: false,
    });
    expect(byNorm.get('consolas')?.declaredOnly).toBe(false);
    expect(byNorm.get('verdana')?.weights).toEqual([700]);
    expect(byNorm.get('georgia')?.styles).toEqual(['italic']);
    expect(byNorm.get('ms mincho')?.sampleCodepoints).toEqual(['中'.codePointAt(0)!]);
    expect(byNorm.get('cambria math')).toMatchObject({
      declaredOnly: false,
      sampleCodepoints: ['x'.codePointAt(0)!, '∑'.codePointAt(0)!].sort((a, b) => a - b),
    });

    expect(usage.declaredOnly.map((e) => e.normalizedFamily)).toEqual([
      'unusedwordtemplatefont',
      'wingdings',
    ]);
    expect(byNorm.get('unusedwordtemplatefont')).toMatchObject({
      family: 'UnusedWordTemplateFont',
      weights: [],
      styles: [],
      sampleCodepoints: [],
      declaredOnly: true,
    });
  });

  it('keeps Cambria Math in declaredOnly when a FlowDocumentIR has no math nodes', () => {
    const doc: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [{ name: 'Calibri' }, { name: 'Cambria Math' }],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      sections: [
        {
          id: 's1',
          pageSetup: DEFAULT_PAGE_SETUP,
          blocks: [para([{ kind: 'text', text: 'Plain text', style: { fontFamily: 'Calibri' } }])],
        },
      ],
      footnotes: {},
    };
    const usage = collectDocumentFontUsage(doc);
    expect(usage.activelyUsed.map((e) => e.normalizedFamily)).toEqual(['calibri']);
    expect(usage.declaredOnly.map((e) => e.normalizedFamily)).toEqual(['cambria math']);
  });

  it('collects PdfDocumentIR usage from textSpans and normalizes quoted CSS stacks', () => {
    const doc: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      pdfVersion: '1.7',
      metadata: {},
      fonts: [
        { name: 'Helvetica' },
        { name: 'UnusedPdfFont' },
      ],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          mediaBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
          cropBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
          rotateDeg: 0,
          userUnit: 1,
          textSpans: [
            { text: 'Title', xPt: 72, yPt: 72, fontSizePt: 18, fontFamily: 'Helvetica', bold: true },
            { text: 'Quote', xPt: 72, yPt: 100, fontSizePt: 11, fontFamily: "'Deja Vu Serif', serif", italic: true },
          ],
          paths: [],
          images: [],
          annotations: [],
          blocks: [],
        },
      ],
    };

    const usage = collectDocumentFontUsage(doc);
    expect(usage.activelyUsed.map((e) => e.normalizedFamily)).toEqual(['helvetica', 'deja vu serif']);
    expect(usage.activelyUsed[0]).toMatchObject({
      weights: [700],
      styles: ['normal'],
    });
    expect(usage.activelyUsed[1]).toMatchObject({
      family: 'Deja Vu Serif',
      weights: [400],
      styles: ['italic'],
    });
    expect(usage.declaredOnly.map((e) => e.normalizedFamily)).toEqual(['unusedpdffont']);
  });

  it('collects PresentationIR usage from slide shapes, tables, and speaker notes', () => {
    const doc: PresentationIR = {
      kind: 'presentation',
      format: 'pptx',
      metadata: {},
      fonts: [{ name: 'Aptos' }, { name: 'UnusedDeckFont' }],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      slideWidthPt: 960,
      slideHeightPt: 540,
      slides: [
        {
          index: 0,
          elements: [
            {
              id: 'title',
              xPt: 40,
              yPt: 40,
              widthPt: 400,
              heightPt: 60,
              zIndex: 1,
              content: {
                type: 'text',
                blocks: [para([{ kind: 'text', text: 'Slide', style: { fontFamily: 'Aptos', bold: true } }])],
              },
            },
            {
              id: 'tbl',
              xPt: 40,
              yPt: 120,
              widthPt: 400,
              heightPt: 120,
              zIndex: 2,
              content: {
                type: 'table',
                table: {
                  kind: 'table',
                  columnWidthsPt: [200],
                  rows: [
                    {
                      isHeader: false,
                      cantSplit: false,
                      cells: [
                        {
                          colSpan: 1,
                          rowSpan: 1,
                          blocks: [para([{ kind: 'text', text: 'Cell', style: { fontFamily: 'Segoe UI' } }])],
                        },
                      ],
                    },
                  ],
                },
              },
            },
          ],
          speakerNotes: [para([{ kind: 'text', text: 'Notes', style: { fontFamily: 'Calibri', italic: true } }])],
        },
      ],
    };

    const usage = collectDocumentFontUsage(doc as OfficeDocumentIR);
    expect(usage.activelyUsed.map((e) => e.normalizedFamily)).toEqual(['aptos', 'segoe ui', 'calibri']);
    expect(usage.declaredOnly.map((e) => e.normalizedFamily)).toEqual(['unuseddeckfont']);
  });
});

describe('pdfA11y parse option', () => {
  it('supports off, auto, and always on /Marked true PDFs and via parseDocument', () => {
    const markedPdf = buildMarkedPdf(true);
    const unmarkedPdf = buildMarkedPdf(false);

    const offDoc = parsePdf(unmarkedPdf, { pdfA11y: 'off' });
    expect(offDoc.a11yInference).toBeUndefined();
    expect(offDoc.pages[0]?.blocks).toEqual([]);
    expect(offDoc.pages[0]?.textSpans.length).toBeGreaterThan(0);

    const offViaParseDoc = parseDocument(markedPdf, { pdfA11y: 'off' }) as PdfDocumentIR;
    expect(offViaParseDoc.tagged).toBe(true);
    expect(offViaParseDoc.a11yInference).toBeUndefined();
    expect(offViaParseDoc.pages[0]?.blocks).toEqual([]);

    const autoMarked = parsePdf(markedPdf, { pdfA11y: 'auto' });
    expect(autoMarked.tagged).toBe(true);
    expect(autoMarked.a11yInference).toBeDefined();
    expect(autoMarked.pages[0]?.blocks.length).toBeGreaterThan(0);

    const alwaysMarked = parsePdf(markedPdf, {
      pdfA11y: 'always',
      pdfA11yOptions: { filterRunningArtifacts: true },
    });
    expect(alwaysMarked.tagged).toBe(true);
    expect(alwaysMarked.a11yInference).toBeDefined();
    expect(alwaysMarked.pages[0]?.blocks.length).toBeGreaterThan(0);
  });
});
