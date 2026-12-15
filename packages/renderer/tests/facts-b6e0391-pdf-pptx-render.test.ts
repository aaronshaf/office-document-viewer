/**
 * office-format-facts b6e0391 (PR #49) renderer: PDF /Widths locking + PPTX
 * vertical anchors, colored bullets, and table row/cell geometry.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type PdfDocumentIR,
  type PdfTextSpan,
  type PresentationIR,
} from '@office-document-viewer/core';
import { fitPdfTextLayerWidths, getBaseStylesheet, renderDocumentToHtml } from '../src/index.js';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';

const DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');
const deckPath = resolve(DOCS, 'sample-deck.pptx');

function span(
  text: string,
  xPt: number,
  yPt: number,
  fontSizePt: number,
  extra: Partial<PdfTextSpan> = {},
): PdfTextSpan {
  return { text, xPt, yPt, fontSizePt, ...extra };
}

function pdfDoc(spans: readonly PdfTextSpan[], widthPt = 484.724, heightPt = 792): PdfDocumentIR {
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
        annotations: [],
        blocks: [],
      },
    ],
  };
}

function firstSpanTag(html: string): string {
  const match = /<span class="odv-pdf-span[^"]*"[^>]*>/.exec(html);
  expect(match).not.toBeNull();
  return match![0]!;
}

interface FakeRect {
  readonly width: number;
  readonly height: number;
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly x: number;
  readonly y: number;
  toJSON(): Record<string, number>;
}

function fakeRect(width: number): FakeRect {
  return {
    width,
    height: 12,
    top: 0,
    left: 0,
    bottom: 12,
    right: width,
    x: 0,
    y: 0,
    toJSON: () => ({ width }),
  };
}

function attrToDatasetKey(attr: string): string {
  const raw = attr.startsWith('data-') ? attr.slice(5) : attr;
  return raw.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

class FakeEl {
  className = '';
  textContent = '';
  style: { width: string; transform: string } = { width: '', transform: '' };
  dataset: Record<string, string | undefined> = {};
  children: FakeEl[] = [];
  rectWidth = 0;

  matches(selector: string): boolean {
    return elementMatches(this, selector);
  }

  getBoundingClientRect(): FakeRect {
    return fakeRect(this.rectWidth);
  }

  getAttribute(name: string): string | null {
    if (name === 'style') {
      const parts: string[] = [];
      if (this.style.width !== '') {
        parts.push(`width: ${this.style.width}`);
      }
      if (this.style.transform !== '') {
        parts.push(`transform: ${this.style.transform}`);
      }
      return parts.length > 0 ? parts.join('; ') : null;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (el: FakeEl): void => {
      for (const child of el.children) {
        if (elementMatches(child, selector)) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function elementMatches(el: FakeEl, selector: string): boolean {
  const classMatch = /^\.([A-Za-z0-9_-]+)/.exec(selector);
  if (classMatch === null) {
    return false;
  }
  if (!el.className.split(/\s+/).includes(classMatch[1]!)) {
    return false;
  }
  const attrMatch = /\[([A-Za-z0-9_-]+)\]/.exec(selector);
  if (attrMatch === null) {
    return true;
  }
  const value = el.dataset[attrToDatasetKey(attrMatch[1]!)];
  return value !== undefined && value !== '';
}

function asHtmlElement(el: FakeEl): HTMLElement {
  return el as unknown as HTMLElement;
}

function sectionHtml(html: string, slideIndex1: number): string {
  const re = new RegExp(
    `<section class="odv-slide" id="odv-slide-${slideIndex1}"[\\s\\S]*?</section>`,
  );
  const match = re.exec(html);
  expect(match, `missing odv-slide-${slideIndex1}`).not.toBeNull();
  return match![0]!;
}

describe('pdf.docfmt.fontSubstitutionMetricDrift + rotated baseline', () => {
  it('emits data-pdf-target-w without CSS width on .odv-pdf-span', () => {
    const html = renderPdfDocumentToHtml(
      pdfDoc([span('Hello PDF', 72, 720, 12, { widthPt: 40 })]),
      { mode: 'paginated' },
      new Map(),
    );
    expect(html).toContain('data-pdf-w="40"');
    expect(html).toContain('data-pdf-target-w="40"');
    const tag = firstSpanTag(html);
    expect(tag).not.toMatch(/(?:^|[^-])width:\s*40pt/);
    expect(tag).toContain('left: 72pt');
    expect(tag).toContain('font-size: 12pt');
  });

  it('emits data-pdf-rot so the width-fitting pass can preserve rotate(...)', () => {
    const html = renderPdfDocumentToHtml(
      pdfDoc([span('VERTICAL', 40, 400, 14, { widthPt: 80, rotationDeg: -90 })]),
      { mode: 'page-sheet' },
      new Map(),
    );
    const tag = firstSpanTag(html);
    expect(tag).toContain('data-pdf-rot="-90"');
    expect(tag).toContain('data-pdf-target-w="80"');
    expect(tag).toContain('transform: rotate(-90deg)');
    expect(tag).toContain('odv-pdf-span-rotated');
  });

  it('anchors .odv-pdf-span at the ISO 32000 left-baseline origin', () => {
    const css = getBaseStylesheet('light');
    expect(css).toMatch(/\.odv-pdf-span\s*\{[^}]*display:\s*inline-block/);
    expect(css).toMatch(/\.odv-pdf-span\s*\{[^}]*transform-origin:\s*0\.04em 1\.045em/);
    expect(css).toMatch(/\.odv-pdf-span\s*\{[^}]*white-space:\s*pre/);
  });

  it('fitPdfTextLayerWidths scales wide spans to match targetPt', () => {
    const page = new FakeEl();
    page.className = 'odv-pdf-page';
    page.style.width = '484.724pt';
    page.rectWidth = 484.724 * (96 / 72);

    const wide = new FakeEl();
    wide.className = 'odv-pdf-span';
    wide.textContent = 'Substituted heading run';
    wide.dataset.pdfTargetW = '100';
    wide.rectWidth = 200;
    page.children.push(wide);

    const root = new FakeEl();
    root.children.push(page);
    fitPdfTextLayerWidths(asHtmlElement(root));

    const targetPx = 100 * (96 / 72);
    const expected = (targetPx / 200).toFixed(4);
    expect(wide.style.transform).toBe(`scaleX(${expected})`);
    expect(wide.dataset.pdfScaled).toBe('1');
  });

  it('fitPdfTextLayerWidths skips rotated spans so rotate(...) stays clean', () => {
    const page = new FakeEl();
    page.className = 'odv-pdf-page';
    page.style.width = '612pt';
    page.rectWidth = 612 * (96 / 72);

    const rotated = new FakeEl();
    rotated.className = 'odv-pdf-span odv-pdf-span-rotated';
    rotated.textContent = 'WATERMARK';
    rotated.dataset.pdfTargetW = '120';
    rotated.dataset.pdfRot = '-90';
    rotated.style.transform = 'rotate(-90deg)';
    rotated.rectWidth = 300;
    page.children.push(rotated);

    const root = new FakeEl();
    root.children.push(page);
    fitPdfTextLayerWidths(asHtmlElement(root));

    expect(rotated.style.transform).toBe('rotate(-90deg)');
    expect(rotated.dataset.pdfScaled).toBeUndefined();
  });

  it('fitPdfTextLayerWidths is a no-op when getBoundingClientRect returns 0', () => {
    const page = new FakeEl();
    page.className = 'odv-pdf-page';
    page.style.width = '612pt';
    page.rectWidth = 0;

    const spanEl = new FakeEl();
    spanEl.className = 'odv-pdf-span';
    spanEl.textContent = 'jsdom zero-width';
    spanEl.dataset.pdfTargetW = '80';
    spanEl.rectWidth = 0;
    page.children.push(spanEl);

    const root = new FakeEl();
    root.children.push(page);
    expect(() => fitPdfTextLayerWidths(asHtmlElement(root))).not.toThrow();
    expect(spanEl.style.transform).toBe('');
    expect(spanEl.dataset.pdfScaled).toBeUndefined();
  });

  it('fitPdfTextLayerWidths skips single-character tiny spans', () => {
    const page = new FakeEl();
    page.className = 'odv-pdf-page';
    page.style.width = '612pt';
    page.rectWidth = 816;

    const tiny = new FakeEl();
    tiny.className = 'odv-pdf-span';
    tiny.textContent = 'i';
    tiny.dataset.pdfTargetW = '3';
    tiny.rectWidth = 12;
    page.children.push(tiny);

    const root = new FakeEl();
    root.children.push(page);
    fitPdfTextLayerWidths(asHtmlElement(root));
    expect(tiny.style.transform).toBe('');
    expect(tiny.dataset.pdfScaled).toBeUndefined();
  });
});

describe.skipIf(!existsSync(deckPath))('sample-deck.pptx renderer (pml bodyPr / bullets / table)', () => {
  const deck = parseDocument(new Uint8Array(readFileSync(deckPath))) as PresentationIR;
  const { html, css } = renderDocumentToHtml(deck);
  const slide1 = sectionHtml(html, 1);
  const slide2 = sectionHtml(html, 2);
  const slide3 = sectionHtml(html, 3);

  it('pml.bodyPr.verticalTextAnchorAndInsets: Slide 1 & 2 use flex justify + insets', () => {
    expect(slide1).toContain('odv-slide-el');
    expect(slide1).toContain('display: flex');
    expect(slide1).toContain('flex-direction: column');
    expect(slide1).toContain('box-sizing: border-box');
    expect(slide1).toContain('justify-content: center');
    expect(slide1).toContain('justify-content: flex-end');
    expect(slide1).toContain('padding: 3.6pt 7.2pt 3.6pt 7.2pt');

    expect(slide2).toContain('odv-slide-el');
    expect(slide2).toContain('justify-content: center');
    expect(slide2).toMatch(/justify-content: (flex-end|flex-start|center)/);
    expect(slide2).toContain('padding: 3.6pt 7.2pt 3.6pt 7.2pt');

    expect(css).toMatch(/\.odv-slide-el\s*>\s*\.odv-paragraph/);
    expect(css).toMatch(/\.odv-slide-el\s*>\s*ul/);
    expect(css).toMatch(/margin-top:\s*0/);
    expect(css).toMatch(/margin-bottom:\s*0/);
  });

  it('pml.text.bullets: Slide 2 bullets render #0c7c59 marker color with hanging indent gap', () => {
    expect(slide2).toContain('odv-list-marker');
    expect(slide2).toMatch(/--odv-marker-color:\s*#0c7c59/i);
    expect(slide2).toMatch(/color:\s*#0c7c59/i);
    expect(slide2).toContain('Core:');
    expect(slide2).toContain('Renderer:');
    expect(slide2).toContain('Viewer:');
    expect(slide2).not.toContain('•Core:');
    expect(css).toContain('column-gap: 0.35em');
    expect(css).toContain('--odv-marker-color');
  });

  it('pml.table.rowHeightAndCellMargins: Slide 3 rows are 44pt with middle + padding', () => {
    expect(slide3).toContain('<table class="odv-table"');
    expect(slide3).toContain('height: 44pt');
    expect(slide3).toContain('vertical-align: middle');
    expect(slide3).toContain('padding: 3.6pt 7.2pt 3.6pt 7.2pt');
    expect(css).toContain('.odv-slide-el table.odv-table');
    expect(css).toContain('.odv-slide-element table.odv-table');
  });
});
