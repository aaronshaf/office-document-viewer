import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument, parsePdf, type PdfDocumentIR } from '@office-document-viewer/core';
import { describe, expect, it } from 'vitest';
import { getBaseStylesheet } from '../src/css.js';
import { exportSelfContainedHtml } from '../src/exportHtml.js';
import { exportDocumentToMarkdown } from '../src/exportMarkdown.js';
import { buildFontPlan, renderDocumentToHtml } from '../src/index.js';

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

function buildPdf(
  objects: Readonly<Record<number, Body>>,
  opts: { header?: string; trailer?: string; root?: number } = {},
): Uint8Array {
  const chunks: Uint8Array[] = [enc(`${opts.header ?? '%PDF-1.7'}\n%\xe2\xe3\xcf\xd3\n`)];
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
  xref += `trailer\n<< /Size ${max + 1} /Root ${opts.root ?? 1} 0 R ${opts.trailer ?? ''} >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(enc(xref));
  return cat(...chunks);
}

function onePage(
  content: string | Uint8Array,
  opts: { resources?: string; page?: string; extra?: Record<number, Body>; catalog?: string } = {},
): Uint8Array {
  return buildPdf({
    1: `<< /Type /Catalog /Pages 2 0 R ${opts.catalog ?? ''} >>`,
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> ${opts.resources ?? ''} >> /Contents 4 0 R ${opts.page ?? ''} >>`,
    4: { dict: '', data: content },
    5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    ...(opts.extra ?? {}),
  });
}

function renderPdf(doc: PdfDocumentIR, mode: 'page-sheet' | 'paginated' | 'reflow', assetUrls?: Map<string, string>) {
  return renderDocumentToHtml(doc, { mode, assetUrls, theme: 'light' });
}

describe('PDF renderer', () => {
  it('renders parsed PDFs in page-sheet, paginated, and reflow modes with fixed-page geometry', () => {
    const bytes = onePage(
      'BT /F1 20 Tf 100 700 Td (Hello PDF) Tj ET 1 0 0 rg 0 0 100 50 re f',
    );
    const fromParsePdf = parsePdf(bytes);
    const fromParseDocument = parseDocument(bytes);
    expect(fromParseDocument.kind).toBe('pdf');
    expect(fromParsePdf.kind).toBe('pdf');

    for (const mode of ['page-sheet', 'paginated'] as const) {
      const { html } = renderPdf(fromParsePdf, mode);
      expect(html).toContain('class="odv-root"');
      expect(html).toContain('data-format="pdf"');
      expect(html).toContain(`data-mode="${mode}"`);
      expect(html).toContain('id="odv-pdf-page-1"');
      expect(html).toContain('data-page="1"');
      expect(html).toContain('data-page-number="1"');
      expect(html).toContain('class="odv-page odv-pdf-page"');
      expect(html).toContain('width: 612pt');
      expect(html).toContain('height: 792pt');
      expect(html).toContain('class="odv-pdf-svg"');
      expect(html).toContain('viewBox="0 0 612 792"');
      expect(html).toContain('d="M0 792L100 792L100 742L0 742Z"');
      expect(html).toContain('fill="#ff0000"');
      expect(html).toContain('class="odv-pdf-text-layer"');
      expect(html).toContain('class="odv-pdf-span"');
      expect(html).toContain('Hello PDF');
      const span = fromParsePdf.pages[0]!.textSpans[0]!;
      const topPt = Math.round((span.yPt - span.fontSizePt * 0.845) * 1000) / 1000;
      const wrapperMatch = html.match(/class="odv-pdf-sem-block"[^>]*style="[^"]*left:\s*([\d.-]+)pt;\s*top:\s*([\d.-]+)pt/);
      const spanMatch = html.match(/class="odv-pdf-span"[^>]*style="[^"]*left:\s*([\d.-]+)pt;\s*top:\s*([\d.-]+)pt/);
      expect(spanMatch).not.toBeNull();
      const absLeft = (wrapperMatch ? Number(wrapperMatch[1]) : 0) + Number(spanMatch![1]);
      const absTop = (wrapperMatch ? Number(wrapperMatch[2]) : 0) + Number(spanMatch![2]);
      expect(absLeft).toBeCloseTo(span.xPt, 2);
      expect(absTop).toBeCloseTo(topPt, 2);
      expect(html).toContain(`font-size: ${span.fontSizePt}pt`);
    }

    const { html: reflow } = renderPdf(fromParsePdf, 'reflow');
    expect(reflow).toContain('odv-pdf-reflow-page');
    expect(reflow).toContain('data-mode="reflow"');
    expect(reflow).toContain('Hello PDF');
    expect(reflow).toContain('odv-paragraph');
  });

  it('positions image assets and selectable text from a real content stream', () => {
    const bytes = onePage('q 10 0 0 10 40 50 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \x80\nEI Q BT /F1 12 Tf 72 720 Td (Caption) Tj ET');
    const doc = parsePdf(bytes);
    expect(doc.pages[0]!.images.length).toBeGreaterThan(0);
    const img = doc.pages[0]!.images[0]!;
    const assetUrls = new Map<string, string>([[img.assetId, 'data:image/png;base64,AAAA']]);
    const { html } = renderPdf(doc, 'page-sheet', assetUrls);
    expect(html).toContain('class="odv-pdf-image"');
    expect(html).toContain(`src="data:image/png;base64,AAAA"`);
    expect(html).toContain(`left: ${img.xPt}pt`);
    expect(html).toContain(`top: ${img.yPt}pt`);
    expect(html).toContain('Caption');
  });

  it('renders link and widget annotations and excludes hidden and noView', () => {
    const bytes = onePage('', {
      catalog: '/AcroForm << /Fields [6 0 R] >>',
      page: '/Annots [6 0 R 7 0 R 8 0 R 9 0 R 10 0 R]',
      extra: {
        6: '<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /V (Ada) /Rect [10 10 100 30] >>',
        7: '<< /Type /Annot /Subtype /Link /Rect [10 20 110 70] /A << /S /URI /URI (https://ok.example/x) >> >>',
        8: '<< /Type /Annot /Subtype /Link /Rect [0 0 20 20] /Dest [3 0 R /Fit] >>',
        9: '<< /Type /Annot /Subtype /Text /Rect [5 5 25 25] /Contents (Note) /T (Ann) /F 3 >>',
        10: '<< /Type /Annot /Subtype /Highlight /Rect [5 5 25 25] /Contents (Hi) /F 36 >>',
      },
    });
    const doc = parsePdf(bytes);
    const { html } = renderPdf(doc, 'paginated');
    expect(html).toContain('odv-pdf-annot-link');
    expect(html).toContain('href="https://ok.example/x"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('href="#odv-pdf-page-1"');
    expect(html).toContain('odv-pdf-annot-widget');
    expect(html).toContain('data-field-name="Name"');
    expect(html).toContain('data-field-type="text"');
    expect(html).toContain('Ada');
    expect(html).not.toContain('title="Note"');
    expect(html).not.toContain('title="Hi"');
    expect(html).not.toContain('odv-pdf-annot-highlight');
    expect(html).not.toContain('odv-pdf-annot-note');
  });

  it('renders unchecked /V /Off checkboxes empty instead of literal "Off" and checked ones as checkmarks', () => {
    const bytes = onePage('', {
      catalog: '/AcroForm << /Fields [6 0 R 7 0 R] >>',
      page: '/Annots [6 0 R 7 0 R]',
      extra: {
        6: '<< /Type /Annot /Subtype /Widget /FT /Btn /T (BoxA) /V /Off /Rect [10 10 20 20] >>',
        7: '<< /Type /Annot /Subtype /Widget /FT /Btn /T (BoxB) /V /Yes /Rect [30 10 40 20] >>',
      },
    });
    const doc = parsePdf(bytes);
    const { html } = renderPdf(doc, 'page-sheet');
    expect(html).toContain('data-field-name="BoxA"');
    expect(html).toContain('data-field-checked="false"');
    expect(html).not.toContain('>Off<');
    expect(html).toContain('data-field-name="BoxB"');
    expect(html).toContain('data-field-checked="true"');
    expect(html).toContain('>✓<');
  });

  it('renders AcroForm /Q alignment, /MK border/bg colors, Comb cells, Password mask, and Multiline text', () => {
    const doc: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      pdfVersion: '1.7',
      metadata: {},
      fonts: [],
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          rotation: 0,
          textSpans: [],
          paths: [],
          images: [],
          annotations: [
            {
              kind: 'widget',
              rect: { x0: 10, y0: 10, x1: 110, y1: 30 },
              fieldName: 'CombCode',
              fieldType: 'text',
              fieldValue: 'ABC',
              maxLen: 5,
              comb: true,
              borderColor: '#112233',
            },
            {
              kind: 'widget',
              rect: { x0: 10, y0: 40, x1: 110, y1: 60 },
              fieldName: 'Secret',
              fieldType: 'text',
              fieldValue: 'pass',
              password: true,
              textAlign: 'center',
              backgroundColor: '#f5f5f5',
            },
            {
              kind: 'widget',
              rect: { x0: 10, y0: 70, x1: 110, y1: 120 },
              fieldName: 'Notes',
              fieldType: 'text',
              fieldValue: 'Line 1\rLine 2',
              multiline: true,
            },
          ],
          blocks: [],
        },
      ],
      outlines: [],
      ocgs: [],
      assets: new Map(),
      warnings: [],
    };
    const { html } = renderPdf(doc, 'page-sheet');
    expect(html).toContain('data-field-comb="true"');
    expect(html).toContain('grid-template-columns: repeat(5, minmax(0, 1fr))');
    expect(html).toContain('border: 0.75pt solid #112233');
    expect(html.match(/odv-pdf-comb-cell/g)?.length).toBe(5);
    expect(html).toContain('data-field-password="true"');
    expect(html).toContain('type="password"');
    expect(html).not.toContain('>pass<');
    expect(html).toContain('text-align: center;');
    expect(html).toContain('background: #f5f5f5');
    expect(html).toContain('odv-pdf-annot-multiline');
    expect(html).toContain('Line 1\nLine 2');
  });

  it('filters optional content that is explicitly hidden', () => {
    const bytes = onePage('/OC /L1 BDC BT /F1 12 Tf 10 700 Td (Hidden) Tj ET 0 0 5 5 re f EMC BT /F1 12 Tf 10 600 Td (Shown) Tj ET', {
      resources: '/Properties << /L1 6 0 R >>',
      catalog: '/OCProperties << /OCGs [6 0 R] /D << /OFF [6 0 R] >> >>',
      extra: { 6: '<< /Type /OCG /Name (Layer One) >>' },
    });
    const doc = parsePdf(bytes);
    expect(doc.ocgs?.[0]).toMatchObject({ id: 'ocg6', visible: false });
    const { html } = renderPdf(doc, 'page-sheet');
    expect(html).toContain('Shown');
    expect(html).not.toContain('Hidden');
    expect(html).not.toContain('M0 792L5 792L5 787L0 787Z');
  });

  it('emits an empty state when a PDF has no pages', () => {
    const empty: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      pdfVersion: '1.7',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      pages: [],
    };
    const { html } = renderPdf(empty, 'page-sheet');
    expect(html).toContain('odv-pdf-empty');
  });

  it('exports self-contained archival HTML and clean Markdown', () => {
    const bytes = onePage(
      'BT /F1 28 Tf 72 740 Td (Big Title) Tj ET BT /F1 11 Tf 72 700 Td (Body line) Tj ET',
    );
    const doc = parsePdf(bytes);
    const html = exportSelfContainedHtml(doc, { title: 'PDF Archive', mode: 'page-sheet' });
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('PDF Archive');
    expect(html).toContain('odv-pdf-page');
    expect(html).toContain('Big Title');
    expect(html).toContain("Content-Security-Policy");

    const md = exportDocumentToMarkdown(doc);
    expect(md).toContain('Big Title');
    expect(md).toContain('Body line');
    expect(md).toContain('## Page 1');
  });

  it('collects PDF fonts in the font plan', () => {
    const doc = parsePdf(onePage('BT /F1 12 Tf 72 720 Td (Hi) Tj ET'));
    const plan = buildFontPlan(doc);
    expect(plan.some((entry) => /helvetica/i.test(entry.requestedName))).toBe(true);
  });

  it('keeps css.ts selectors syntactically valid', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain("[data-dyslexia='true']");
    expect(css).toContain('@media print');
    expect(css).toContain('break-after: page');
    expect(css).toContain('.odv-pdf-page');
    expect(css).toContain('.odv-pdf-svg');
    expect(css).toContain('.odv-pdf-image');
    expect(css).toContain('.odv-pdf-text-layer');
    expect(css).toContain('.odv-pdf-span');
    expect(css).toContain('.odv-pdf-annots');
    expect(css).toContain('.odv-pdf-annot-link');
    expect(css).toContain('.odv-pdf-annot-widget');
    expect(css).not.toContain('\\"');
    const open = (css.match(/\{/g) ?? []).length;
    const close = (css.match(/\}/g) ?? []).length;
    expect(open).toBe(close);
  });

  it('renders a corpus PDF through parseDocument', () => {
    const corpus = join(
      import.meta.dirname,
      '../../..',
      'tools/validation/vendor/office-format-facts/corpus/pdf/d05-text-operators.pdf',
    );
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(corpus));
    } catch {
      bytes = onePage('BT /F1 12 Tf 72 720 Td (Corpus fallback) Tj ET');
    }
    const doc = parseDocument(bytes);
    expect(doc.kind).toBe('pdf');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('odv-pdf-page');
    expect(html).toContain('data-format="pdf"');
  });

  it('scales dense small-print PDF prose to a comfortable reading size in Reader (reflow) mode', () => {
    const denseForm = onePage(
      'BT /F1 18 Tf 72 740 Td (Form Header) Tj ET ' +
        'BT /F1 7 Tf 72 710 Td (Fine print instructions for completing this dense government form line by line.) Tj ET',
    );
    const doc = parsePdf(denseForm);
    const { html } = renderPdf(doc, 'reflow');
    expect(html).toContain('Form Header');
    expect(html).toContain('Fine print instructions');
    // 7pt body text scales up to comfortable >= 11pt reading size; never left at 7pt.
    expect(html).not.toContain('font-size: 7pt');
    expect(html).toMatch(/font-size:\s*11\.\d+pt/);
  });
});
