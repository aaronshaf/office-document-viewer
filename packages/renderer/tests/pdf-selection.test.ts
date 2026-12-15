import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument, type PdfDocumentIR, type PdfTextSpan } from '@office-document-viewer/core';
import { describe, expect, it } from 'vitest';
import { getBaseStylesheet } from '../src/css.js';
import { orderPdfSpansForSelection, renderDocumentToHtml } from '../src/index.js';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';

function span(
  text: string,
  xPt: number,
  yPt: number,
  fontSizePt: number,
  extra: Partial<PdfTextSpan> = {},
): PdfTextSpan {
  return { text, xPt, yPt, fontSizePt, ...extra };
}

function pdfDoc(
  spans: readonly PdfTextSpan[],
  widthPt = 612,
  heightPt = 792,
  annotations: PdfDocumentIR['pages'][number]['annotations'] = [],
): PdfDocumentIR {
  const box = { x0: 0, y0: 0, x1: widthPt, y1: heightPt };
  return {
    kind: 'pdf',
    format: 'pdf',
    pdfVersion: '1.7',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    pages: [
      {
        pageNumber: 1,
        widthPt,
        heightPt,
        mediaBox: box,
        cropBox: box,
        rotateDeg: 0,
        userUnit: 1,
        textSpans: [...spans],
        paths: [],
        images: [],
        annotations: [...annotations],
        blocks: [],
      },
    ],
  };
}

function texts(ordered: readonly { span: PdfTextSpan }[]): string[] {
  return ordered.map((item) => item.span.text);
}

describe('PDF selection reading order', () => {
  it('reads a two-column page as header, left column, right column, footer', () => {
    const header = span('Paper Title Across The Page', 80, 48, 18, { widthPt: 450, bold: true });
    const left = [
      span('Left affiliation A', 56, 120, 10, { widthPt: 200 }),
      span('Left affiliation B', 56, 136, 10, { widthPt: 200 }),
      span('Left affiliation C', 56, 152, 10, { widthPt: 200 }),
      span('Left affiliation D', 56, 168, 10, { widthPt: 200 }),
    ];
    const right = [
      span('Abstract sentence one.', 330, 120, 10, { widthPt: 220 }),
      span('Abstract sentence two.', 330, 136, 10, { widthPt: 220 }),
      span('Abstract sentence three.', 330, 152, 10, { widthPt: 220 }),
      span('Abstract sentence four.', 330, 168, 10, { widthPt: 220 }),
    ];
    const footer = span('Page footer 1', 220, 760, 9, { widthPt: 160 });
    const shuffled = [right[2]!, left[1]!, footer, right[0]!, header, left[3]!, right[3]!, left[0]!, right[1]!, left[2]!];

    const ordered = orderPdfSpansForSelection(shuffled, 612);
    expect(texts(ordered)).toEqual([
      header.text,
      ...left.map((s) => s.text),
      ...right.map((s) => s.text),
      footer.text,
    ]);
    expect(ordered[0]?.colIndex).toBe(0);
    expect(ordered.slice(1, 5).every((item) => item.colIndex === 0)).toBe(true);
    expect(ordered.slice(5, 9).every((item) => item.colIndex === 1)).toBe(true);
    expect(ordered[9]?.colIndex).toBe(0);
    expect(ordered.every((item) => !item.isRotated)).toBe(true);

    const html = renderPdfDocumentToHtml(pdfDoc(shuffled), { mode: 'page-sheet' }, new Map());
    const titleAt = html.indexOf('Paper Title Across The Page');
    const leftAt = html.indexOf('Left affiliation A');
    const leftLastAt = html.indexOf('Left affiliation D');
    const rightAt = html.indexOf('Abstract sentence one.');
    const footerAt = html.indexOf('Page footer 1');
    expect(titleAt).toBeGreaterThan(-1);
    expect(leftAt).toBeGreaterThan(titleAt);
    expect(leftLastAt).toBeGreaterThan(leftAt);
    expect(rightAt).toBeGreaterThan(leftLastAt);
    expect(footerAt).toBeGreaterThan(html.indexOf('Abstract sentence four.'));
  });

  it('isolates rotated margin stamps after horizontal text', () => {
    const body = [
      span('Body line one', 72, 200, 11, { widthPt: 180 }),
      span('Body line two', 72, 216, 11, { widthPt: 180 }),
    ];
    const watermark = span('VERTICAL STAMP', 20, 400, 10, {
      rotationDeg: -90,
      widthPt: 220,
    });
    const ordered = orderPdfSpansForSelection([...body, watermark], 612);
    expect(texts(ordered)).toEqual(['Body line one', 'Body line two', 'VERTICAL STAMP']);
    expect(ordered[2]?.isRotated).toBe(true);
    expect(ordered[0]?.isRotated).toBe(false);
    expect(ordered[2]?.paraIndex).toBeGreaterThan(ordered[1]!.paraIndex);

    const html = renderPdfDocumentToHtml(
      pdfDoc([...body, watermark], 612, 792, [
        {
          kind: 'link',
          rect: { x0: 72, y0: 180, x1: 260, y1: 220 },
          href: 'https://ok.example/x',
        },
      ]),
      { mode: 'page-sheet' },
      new Map(),
    );
    expect(html).toContain('odv-pdf-rotated-layer');
    expect(html).toContain('odv-pdf-span-rotated');
    const layerStart = html.indexOf('<div class="odv-pdf-rotated-layer">');
    const stampAt = html.indexOf('VERTICAL STAMP');
    const bodyAt = html.indexOf('Body line one');
    expect(layerStart).toBeGreaterThan(-1);
    expect(stampAt).toBeGreaterThan(layerStart);
    expect(bodyAt).toBeLessThan(layerStart);
    expect(html.indexOf('odv-pdf-annots')).toBeLessThan(html.indexOf('odv-pdf-text-layer'));
  });

  it('increments paraIndex on vertical gaps, heading size shifts, and list prefixes', () => {
    const heading = span('Heading', 72, 80, 18, { bold: true, widthPt: 120 });
    const body = span('The following items apply.', 72, 120, 11, { widthPt: 280 });
    const gapBody = span('New paragraph after a gap.', 72, 200, 11, { widthPt: 280 });
    const list = span('1. First listed fact.', 72, 216, 11, { widthPt: 240 });
    const ordered = orderPdfSpansForSelection([list, gapBody, heading, body], 612);
    expect(texts(ordered)).toEqual([heading.text, body.text, gapBody.text, list.text]);
    const paras = ordered.map((item) => item.paraIndex);
    expect(paras[0]).toBe(0);
    expect(paras[1]).toBeGreaterThan(paras[0]!);
    expect(paras[2]).toBeGreaterThan(paras[1]!);
    expect(paras[3]).toBeGreaterThan(paras[2]!);
  });

  it('emits selection metadata attributes and selection CSS', () => {
    const spans = [span('Hello', 72, 720, 12, { widthPt: 40 })];
    const html = renderPdfDocumentToHtml(pdfDoc(spans), { mode: 'paginated' }, new Map());
    expect(html).toContain('data-pdf-page="1"');
    expect(html).toContain('data-pdf-col="0"');
    expect(html).toContain('data-pdf-para="0"');
    expect(html).toContain('data-pdf-line="0"');
    expect(html).toContain('data-pdf-x="72"');
    expect(html).toContain('data-pdf-y="720"');
    expect(html).toContain('data-pdf-w="40"');
    expect(html).toContain('data-pdf-fs="12"');

    const css = getBaseStylesheet('light');
    expect(css).toContain('padding: 0.2em 0.04em');
    expect(css).toContain('margin: -0.2em -0.04em');
    expect(css).toContain('.odv-pdf-end-of-content');
    expect(css).toContain('.odv-pdf-span::selection');
    expect(css).toContain("[data-theme='dark'] .odv-pdf-span::selection");
    expect(css).toContain('.odv-pdf-text-layer');
    expect(css).toContain('z-index: 3');
    expect(css).toContain('.odv-pdf-annots');
    expect(css).toContain('.odv-pdf-rotated-layer');
    expect(css).not.toContain('\\"');
  });

  it('uses estimated width when widthPt is missing', () => {
    const s = span('abcd', 10, 10, 10);
    const ordered = orderPdfSpansForSelection([s], 612);
    expect(ordered[0]?.estWidthPt).toBe(Math.max(10 * 0.5, 4 * 10 * 0.52));
  });
});

describe('PDF selection corpus', () => {
  const corpusDir = join(import.meta.dirname, '../../..', 'tools/validation/corpus/academic');

  it('orders arXiv two-column affiliations, abstract, and rotated watermark', () => {
    const path = join(corpusDir, 'arxiv-2411-12035-dns-parsing.pdf');
    if (!existsSync(path)) {
      return;
    }
    const doc = parseDocument(new Uint8Array(readFileSync(path)));
    expect(doc.kind).toBe('pdf');
    const page = doc.pages[0]!;
    const ordered = orderPdfSpansForSelection(page.textSpans, page.widthPt);
    const joined = texts(ordered).join('\n');
    const html = renderDocumentToHtml(doc, { mode: 'page-sheet' }).html;

    expect(html).toContain('data-pdf-para="');
    expect(html).toContain('data-pdf-line="');
    expect(html).toContain('data-pdf-col="');
    expect(html).toContain('data-pdf-x="');
    expect(html).toContain('data-pdf-w="');
    expect(html).toContain('data-pdf-fs="');
    expect(html).toContain('odv-pdf-rotated-layer');
    expect(html).toContain('odv-pdf-span-rotated');

    const firstRotated = ordered.findIndex((item) => item.isRotated);
    expect(firstRotated).toBeGreaterThan(0);
    expect(ordered.slice(firstRotated).every((item) => item.isRotated)).toBe(true);
    expect(ordered[firstRotated]?.span.text).toMatch(/arXiv:/);

    const htmlRotated = html.indexOf('odv-pdf-rotated-layer');
    expect(htmlRotated).toBeGreaterThan(html.indexOf('NLnet Labs'));

    const col0 = ordered
      .filter((item) => !item.isRotated && item.colIndex === 0)
      .map((item) => item.span.text)
      .join(' ');
    const col1 = ordered
      .filter((item) => !item.isRotated && item.colIndex === 1)
      .map((item) => item.span.text)
      .join(' ');
    expect(col0).toMatch(/NLnet Labs/);
    expect(col0).toMatch(/Amsterdam/);
    expect(col1).toMatch(/functioning of the Internet/);
    expect(joined.indexOf('NLnet Labs')).toBeLessThan(joined.indexOf('functioning of the Internet'));
    expect(joined.indexOf('RGPIN')).toBeLessThan(joined.indexOf('functioning of the Internet'));
  });

  it('emits structured text-layer attributes for IRS Form W-9', () => {
    const path = join(corpusDir, 'irs-form-w9.pdf');
    if (!existsSync(path)) {
      return;
    }
    const doc = parseDocument(new Uint8Array(readFileSync(path)));
    expect(doc.kind).toBe('pdf');
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('odv-pdf-text-layer');
    expect(html).toContain('data-pdf-para="');
    expect(html).toContain('data-pdf-line="');
    expect(html).toContain('data-pdf-col="');
    expect(html).toContain('data-pdf-x="');
    expect(html).toContain('data-pdf-w="');
    expect(html).toContain('data-pdf-fs="');
    const page = doc.pages[0]!;
    const ordered = orderPdfSpansForSelection(page.textSpans, page.widthPt);
    expect(ordered.length).toBe(page.textSpans.length);
    expect(ordered.some((item) => item.paraIndex > 0)).toBe(true);
    expect(ordered.some((item) => item.lineIndex > 0 || item.paraIndex > 0)).toBe(true);
  });
});
