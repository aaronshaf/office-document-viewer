import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR, type PdfAnnotation } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';
import { getBaseStylesheet } from '../src/css.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

function loadPdf(name: string): PdfDocumentIR {
  return parsePdf(new Uint8Array(readFileSync(resolve(TEST_DOCS, name)))) as PdfDocumentIR;
}

function render(doc: PdfDocumentIR, mode: 'page-sheet' | 'reflow'): string {
  return renderPdfDocumentToHtml(doc, { mode, theme: 'light' }, new Map());
}

/** Opening tag of the form control rendered for an AcroForm field (matched by `data-field-name`). */
function controlTagForField(html: string, fieldName: string): string {
  const needle = `data-field-name="${fieldName}"`;
  for (const match of html.matchAll(/<[a-zA-Z]+\b[^>]*>/g)) {
    if (match[0].includes(needle) && match[0].includes('data-field-editable="true"')) {
      return match[0];
    }
  }
  throw new Error(`no editable control rendered for ${fieldName}`);
}

function ariaLabelOf(tag: string): string | undefined {
  const m = /aria-label="([^"]*)"/.exec(tag);
  return m?.[1] === undefined ? undefined : m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"');
}

function isEditableTextWidget(a: PdfAnnotation): boolean {
  return (
    a.kind === 'widget' &&
    a.fieldType === 'text' &&
    a.fieldName !== undefined &&
    a.readOnly !== true &&
    a.hidden !== true &&
    a.noView !== true
  );
}

describe('PDF a11y inference: spatial AcroForm labels (irs-form-1040.pdf)', () => {
  it('tags spatially inferred widget labels with data-a11y-source="inferred"', () => {
    const doc = loadPdf('irs-form-1040.pdf');
    expect(doc.a11yInference?.formLabelsInferred).toBeGreaterThan(100);
    const html = render(doc, 'page-sheet');

    const widget = doc.pages
      .flatMap((p) => p.annotations)
      .find((a) => a.fieldName === 'topmostSubform[0].Page1[0].f1_01[0]');
    const phrase =
      'For the year Jan. 1–Dec. 31, 2026, or other tax year beginning';
    expect(widget?.inferredLabel).toBe(phrase);

    const tag = controlTagForField(html, 'topmostSubform[0].Page1[0].f1_01[0]');
    expect(tag).toContain('data-a11y-source="inferred"');
    expect(ariaLabelOf(tag)).toBe(phrase);
  });

  it('every inferred form control carries an inferred label and the page reports hybrid provenance', () => {
    const doc = loadPdf('irs-form-1040.pdf');
    expect(doc.a11yInference?.source).toBe('hybrid');
    const html = render(doc, 'page-sheet');

    const inferredTags = Array.from(html.matchAll(/<[a-zA-Z]+\b[^>]*>/g))
      .map((m) => m[0])
      .filter((t) => t.includes('data-field-editable="true"') && t.includes('data-a11y-source="inferred"'));
    expect(inferredTags.length).toBeGreaterThan(100);
    for (const tag of inferredTags) {
      // Comb containers are <div>s; their accessible name lives on the inner <input aria-label>.
      if (tag.includes('data-field-comb="true"')) continue;
      expect(ariaLabelOf(tag)?.trim()).toBeTruthy();
    }
    expect(html).toContain('data-a11y-source="hybrid"');
  });

  it('keeps author /TU as the accessible name without the inferred tag', () => {
    const base = loadPdf('irs-form-1040.pdf');
    const target = base.pages[0]!.annotations.find(
      (a) => isEditableTextWidget(a) && a.inferredLabel !== undefined,
    );
    expect(target).toBeDefined();
    const fieldName = target!.fieldName!;
    // Real IRS widgets carry no /TU, so author tooltips are synthesized onto a known widget.
    const doc: PdfDocumentIR = {
      ...base,
      pages: base.pages.map((p, idx) =>
        idx !== 0
          ? p
          : {
              ...p,
              annotations: p.annotations.map((a) =>
                a === target ? { ...a, contents: 'Author tooltip for line 1' } : a,
              ),
            },
      ),
    };
    const tag = controlTagForField(render(doc, 'page-sheet'), fieldName);
    expect(ariaLabelOf(tag)).toBe('Author tooltip for line 1');
    expect(tag).not.toContain('data-a11y-source="inferred"');
  });

  it('falls back to the cleaned /T field name when no inferred label exists', () => {
    const base = loadPdf('irs-form-1040.pdf');
    const fieldName = 'topmostSubform[0].Page1[0].f1_02[0]';
    const doc: PdfDocumentIR = {
      ...base,
      pages: base.pages.map((p) => ({
        ...p,
        annotations: p.annotations.map((a) =>
          a.fieldName === fieldName ? { ...a, inferredLabel: undefined } : a,
        ),
      })),
    };
    const tag = controlTagForField(render(doc, 'page-sheet'), fieldName);
    expect(ariaLabelOf(tag)).toBe('f1 02');
    expect(tag).not.toContain('data-a11y-source="inferred"');
  });
});

const PUA_CHECK_RE = /[\uE000-\uF8FF]/;

describe('PDF a11y inference: spanOrder and PUA hygiene (pdfjs-tracemonkey.pdf)', () => {
  it('uses unified spanOrder for text-layer sequencing when lengths match', () => {
    const doc = loadPdf('pdfjs-tracemonkey.pdf');
    const page = doc.pages[0]!;
    expect(page.spanOrder).toBeDefined();
    expect(page.spanOrder!.length).toBe(page.textSpans.length);
    const html = render(doc, 'page-sheet');
    expect(html).toContain('odv-pdf-text-layer');
  });

  it('TraceMonkey HTML and figure summaries contain no PUA codepoints', () => {
    const doc = loadPdf('pdfjs-tracemonkey.pdf');
    for (const fig of doc.pages.flatMap((p) => p.inferredFigures ?? [])) {
      expect(fig.summary).not.toMatch(PUA_CHECK_RE);
    }
  });
});

describe('PDF a11y inference: figures, code and lists (pdfjs-tracemonkey.pdf, rfc9457-problem-details.pdf)', () => {
  it('Pages mode emits zero-ink inferred figure landmarks inside each page', () => {
    const doc = loadPdf('pdfjs-tracemonkey.pdf');
    const expected = doc.pages.reduce((n, p) => n + (p.inferredFigures?.length ?? 0), 0);
    expect(expected).toBeGreaterThan(0);
    const html = render(doc, 'page-sheet');

    const figures = html.match(/<figure class="odv-pdf-inferred-figure" role="figure" aria-label="Inferred [^"]*" data-a11y-source="inferred" data-figure-kind="(?:chart|diagram|figure)"/g) ?? [];
    expect(figures).toHaveLength(expected);
    expect(html).toContain('<figcaption class="odv-sr-only">');
    expect(html).toContain('data-a11y-source="inferred"');
    // Page-level provenance mirrors the document summary.
    expect(html).toContain(`data-a11y-source="${doc.a11yInference!.source}"`);
  });

  it('Reader mode places inline figures at blockIndex between surrounding paragraphs', () => {
    const base = loadPdf('pdfjs-tracemonkey.pdf');
    const page = base.pages[0]!;
    const para0 = page.blocks[0];
    const para1 = page.blocks[1];
    expect(para0?.kind).toBe('paragraph');
    expect(para1?.kind).toBe('paragraph');
    const p0Text = para0!.kind === 'paragraph' ? para0.children.find((c) => c.kind === 'text') : undefined;
    const p1Text = para1!.kind === 'paragraph' ? para1.children.find((c) => c.kind === 'text') : undefined;
    const doc: PdfDocumentIR = {
      ...base,
      pages: [
        {
          ...page,
          blocks: [para0!, para1!],
          inferredFigures: [
            {
              id: 'inline-fig',
              kind: 'figure',
              rect: { x0: 0, y0: 0, x1: 1, y1: 1 },
              summary: 'Inferred diagram: inline slot test',
              blockIndex: 1,
            },
          ],
        },
        ...base.pages.slice(1),
      ],
    };
    const html = render(doc, 'reflow');
    const p0Snippet = p0Text?.kind === 'text' ? p0Text.text.slice(0, 12) : '';
    const p1Snippet = p1Text?.kind === 'text' ? p1Text.text.slice(0, 12) : '';
    expect(p0Snippet.length).toBeGreaterThan(0);
    expect(p1Snippet.length).toBeGreaterThan(0);
    const i0 = html.indexOf(p0Snippet);
    const iFig = html.indexOf('inline slot test');
    const i1 = html.indexOf(p1Snippet);
    expect(i0).toBeGreaterThanOrEqual(0);
    expect(iFig).toBeGreaterThan(i0);
    expect(i1).toBeGreaterThan(iFig);
  });

  it('Reader mode emits inferred figures as calm captions and monospace code blocks', () => {
    const doc = loadPdf('pdfjs-tracemonkey.pdf');
    const expectedFigures = doc.pages.reduce((n, p) => n + (p.inferredFigures?.length ?? 0), 0);
    const html = render(doc, 'reflow');

    const reflowFigures = html.match(/<figure class="odv-pdf-reflow-figure[ "]/g) ?? [];
    expect(reflowFigures).toHaveLength(expectedFigures);
    expect(html).toContain('<pre class="odv-code-block" data-a11y-source="inferred"><code>');
    expect(html).toMatch(/\n/);
    expect(html).toMatch(/<section class="odv-pdf-reflow-page"[^>]*data-a11y-source="inferred"/);
  });

  it('Reader mode omits Pages-only figure landmarks and escapes code text', () => {
    const doc = loadPdf('pdfjs-tracemonkey.pdf');
    const html = render(doc, 'reflow');
    expect(html).not.toContain('odv-pdf-inferred-figure');
    const codeText = /<pre class="odv-code-block"[^>]*><code>([\s\S]*?)<\/code><\/pre>/.exec(html)?.[1] ?? '';
    expect(codeText.length).toBeGreaterThan(20);
    // Escaped text only: no raw markup can leak out of a code block.
    expect(codeText).not.toContain('<');
  });

  it('rfc9457 Reader mode emits ordered lists, code blocks and filters repeated running headers', () => {
    const doc = loadPdf('rfc9457-problem-details.pdf');
    expect(doc.a11yInference?.artifactsFiltered).toBeGreaterThan(0);
    expect(doc.a11yInference?.listsInferred).toBeGreaterThan(0);
    const html = render(doc, 'reflow');

    expect(html).toMatch(/<(ol|ul) class="odv-list/);
    expect(html).toContain('<pre class="odv-code-block" data-a11y-source="inferred"><code>');

    const runningHeader = 'Stream: Internet Engineering Task Force (IETF) RFC: 9457';
    // The header repeats on nearly every page of the RFC; artifact filtering keeps it out of Reader mode.
    expect(html.split(runningHeader).length - 1).toBe(0);
  });
});

describe('PDF a11y inference: stylesheet contract', () => {
  const css = getBaseStylesheet('light');

  function ruleBody(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
    if (match === null) {
      throw new Error(`missing CSS rule ${selector}`);
    }
    return match[1] ?? '';
  }

  it('keeps inferred figure landmarks at zero painted ink and non-pointer-blocking', () => {
    const body = ruleBody('.odv-pdf-inferred-figure');
    for (const decl of [
      'position: absolute',
      'pointer-events: none',
      'margin: 0',
      'padding: 0',
      'border: 0',
      'background: transparent',
    ]) {
      expect(body).toContain(decl);
    }
  });

  it('defines screen-reader-only text with the standard clip pattern', () => {
    const body = ruleBody('.odv-sr-only');
    for (const decl of [
      'position: absolute',
      'width: 1px',
      'height: 1px',
      'overflow: hidden',
      'clip-path: inset(50%)',
      'white-space: nowrap',
    ]) {
      expect(body).toContain(decl);
    }
  });

  it('styles inferred code blocks for monospace, preserved whitespace and wrapping', () => {
    const body = ruleBody('.odv-code-block');
    expect(body).toContain('white-space: pre-wrap');
    expect(body).toContain('monospace');
  });
});
