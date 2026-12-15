import { describe, expect, it } from 'vitest';

import type { FlowDocumentIR, PdfDocumentIR } from '@office-document-viewer/core';
import { getBaseStylesheet, renderDocumentToHtml } from '../src/index.js';

describe('renderer accessibility semantics', () => {
  it('labels PDF pages in both fixed-page and reflow modes (including custom page labels)', () => {
    const pdf: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      metadata: { title: 'Test PDF' },
      pdfVersion: '1.7',
      fonts: [],
      assets: {},
      diagnostics: [],
      detectedScripts: ['Latin'],
      pages: [
        {
          pageNumber: 1,
          label: 'i',
          widthPt: 612,
          heightPt: 792,
          paths: [],
          images: [],
          textSpans: [{ text: 'Preface', xPt: 72, yPt: 100, fontSizePt: 12 }],
          annotations: [],
          blocks: [
            {
              kind: 'paragraph',
              style: {},
              pagination: {},
              children: [{ kind: 'text', text: 'Preface', style: {} }],
            },
          ],
        },
        {
          pageNumber: 2,
          widthPt: 612,
          heightPt: 792,
          paths: [],
          images: [],
          textSpans: [{ text: 'Body', xPt: 72, yPt: 100, fontSizePt: 12 }],
          annotations: [],
          blocks: [
            {
              kind: 'paragraph',
              style: {},
              pagination: {},
              children: [{ kind: 'text', text: 'Body', style: {} }],
            },
          ],
        },
      ],
    };

    const fixed = renderDocumentToHtml(pdf, { mode: 'page-sheet' }).html;
    expect(fixed).toContain('aria-label="Page i (1 of 2)"');
    expect(fixed).toContain('aria-label="Page 2 of 2"');

    const reflow = renderDocumentToHtml(pdf, { mode: 'reflow' }).html;
    expect(reflow).toContain('<section class="odv-pdf-reflow-page"');
    expect(reflow).toContain('aria-label="Page i (1 of 2)"');
    expect(reflow).toContain('aria-label="Page 2 of 2"');
  });

  it('emits DPUB-ARIA doc-noteref, descriptive aria-label, and doc-backlink on footnotes & endnotes', () => {
    const flow: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [],
      assets: {},
      diagnostics: [],
      detectedScripts: ['Latin'],
      comments: {},
      footnotes: {
        fn1: {
          id: 'fn1',
          kind: 'footnote',
          marker: '1',
          blocks: [
            {
              kind: 'paragraph',
              style: {},
              pagination: {},
              children: [{ kind: 'text', text: 'Note one', style: {} }],
            },
          ],
        },
        en1: {
          id: 'en1',
          kind: 'endnote',
          marker: 'i',
          blocks: [
            {
              kind: 'paragraph',
              style: {},
              pagination: {},
              children: [{ kind: 'text', text: 'Endnote one', style: {} }],
            },
          ],
        },
      },
      sections: [
        {
          id: 'sec-1',
          pageSetup: {
            widthPt: 612,
            heightPt: 792,
            marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
            headerDistancePt: 36,
            footerDistancePt: 36,
            orientation: 'portrait',
            columns: 1,
            differentFirstPage: false,
            evenAndOddHeaders: false,
          },
          blocks: [
            {
              kind: 'paragraph',
              style: {},
              pagination: {},
              children: [
                { kind: 'text', text: 'Claim', style: {} },
                { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
                { kind: 'footnoteRef', noteId: 'en1', noteKind: 'endnote', marker: 'i' },
              ],
            },
          ],
        },
      ],
    };

    const { html } = renderDocumentToHtml(flow, { mode: 'reflow' });
    expect(html).toContain('role="doc-noteref" aria-label="Footnote 1"');
    expect(html).toContain('role="doc-noteref" aria-label="Endnote i"');
    expect(html).toContain('role="doc-backlink" aria-label="Back to reference 1"');
    expect(html).toContain('role="doc-backlink" aria-label="Back to reference i"');
  });

  it('emits accessible labels and roles on interactive PDF form controls', () => {
    const pdf: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      metadata: {},
      pdfVersion: '1.7',
      fonts: [],
      assets: {},
      diagnostics: [],
      detectedScripts: ['Latin'],
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          paths: [],
          images: [],
          textSpans: [],
          blocks: [],
          annotations: [
            {
              kind: 'widget',
              rect: { x0: 72, y0: 100, x1: 86, y1: 114 },
              fieldName: 'choice_group',
              fieldType: 'radio',
              fieldValue: 'OptA',
              onValue: 'OptA',
              objectNumber: 10,
            },
            {
              kind: 'widget',
              rect: { x0: 100, y0: 100, x1: 114, y1: 114 },
              fieldName: 'choice_group',
              fieldType: 'radio',
              fieldValue: 'Off',
              onValue: 'OptB',
              objectNumber: 11,
            },
          ],
        },
      ],
    };

    const { html } = renderDocumentToHtml(pdf, { mode: 'page-sheet' });
    expect(html).toContain('role="radio" aria-checked="true"');
    expect(html).toContain('role="radio" aria-checked="false"');
    expect(html).toContain('aria-label="choice group"');
  });

  it('includes forced-colors high-contrast rules in base stylesheet', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain('@media (forced-colors: active)');
    expect(css).toContain('outline: 2px solid Highlight');
  });
});
