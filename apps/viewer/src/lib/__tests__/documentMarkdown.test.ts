import { describe, expect, it } from 'vitest';
import type { FlowDocumentIR, PdfDocumentIR, PresentationIR } from '@office-document-viewer/core';
import { documentToMarkdown } from '../documentMarkdown';

describe('documentToMarkdown', () => {
  it('renders headings, inline emphasis, lists, GFM tables, and footnotes for flow docs', () => {
    const doc = {
      kind: 'flow',
      format: 'odt',
      metadata: {},
      assets: {},
      fonts: [],
      diagnostics: [],
      comments: {},
      endnotes: {},
      footnotes: {
        fn1: {
          id: 'fn1',
          kind: 'footnote',
          blocks: [
            { kind: 'paragraph', style: {}, children: [{ kind: 'text', text: 'Blueberry source note.' }] },
          ],
        },
      },
      sections: [
        {
          pageSetup: { widthPt: 595, heightPt: 842, marginsPt: { top: 72, right: 72, bottom: 72, left: 72 } },
          blocks: [
            {
              kind: 'paragraph',
              headingLevel: 2,
              list: { listId: 'h', level: 0, ordered: true, markerText: '3.3' },
              style: {},
              children: [{ kind: 'text', text: 'Compression' }],
            },
            {
              kind: 'paragraph',
              style: {},
              children: [
                { kind: 'text', text: 'Intro with ', style: {} },
                { kind: 'text', text: 'bold', style: { bold: true } },
                { kind: 'text', text: ' and ', style: {} },
                { kind: 'text', text: 'italic', style: { italic: true } },
                { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
                { kind: 'text', text: '.', style: {} },
              ],
            },
            {
              kind: 'table',
              rows: [
                {
                  cells: [
                    { blocks: [{ kind: 'paragraph', style: {}, children: [{ kind: 'text', text: 'Blueberry Type' }] }] },
                    { blocks: [{ kind: 'paragraph', style: {}, children: [{ kind: 'text', text: 'Tastiness' }] }] },
                  ],
                },
                {
                  cells: [
                    { blocks: [{ kind: 'paragraph', style: {}, children: [{ kind: 'text', text: 'Blue' }] }] },
                    { blocks: [{ kind: 'paragraph', style: {}, children: [{ kind: 'text', text: 'Good' }] }] },
                  ],
                },
              ],
            },
            {
              kind: 'paragraph',
              list: { listId: 'l1', level: 0, ordered: false, markerText: '•' },
              style: {},
              children: [{ kind: 'text', text: 'First item', style: {} }],
            },
            {
              kind: 'paragraph',
              list: { listId: 'l1', level: 1, ordered: false, markerText: '◦' },
              style: {},
              children: [{ kind: 'text', text: 'Nested item', style: {} }],
            },
          ],
        },
      ],
    } as unknown as FlowDocumentIR;

    const md = documentToMarkdown(doc);
    expect(md).toContain('## 3.3 Compression');
    expect(md).toContain('Intro with **bold** and *italic*[^1].');
    expect(md).toContain('| Blueberry Type | Tastiness |\n| --- | --- |\n| Blue | Good |');
    expect(md).toContain('- First item\n  - Nested item');
    expect(md).toContain('[^1]: Blueberry source note.');
  });

  it('renders slides and speaker notes for presentations', () => {
    const deck = {
      kind: 'presentation',
      format: 'pptx',
      metadata: {},
      assets: {},
      fonts: [],
      diagnostics: [],
      slideWidthPt: 720,
      slideHeightPt: 405,
      slides: [
        {
          index: 0,
          elements: [
            {
              content: {
                type: 'text',
                blocks: [{ kind: 'paragraph', headingLevel: 1, style: {}, children: [{ kind: 'text', text: 'Overview', style: {} }] }],
              },
            },
          ],
          speakerNotes: [{ kind: 'paragraph', style: {}, children: [{ kind: 'text', text: 'Mention benchmarks.', style: {} }] }],
        },
      ],
    } as unknown as PresentationIR;

    const md = documentToMarkdown(deck);
    expect(md).toContain('## Slide 1');
    expect(md).toContain('# Overview');
    expect(md).toContain('> Mention benchmarks.');
  });

  it('renders inferred headings and fenced code blocks for PDFs', () => {
    const pdf = {
      kind: 'pdf',
      format: 'pdf',
      metadata: {},
      assets: {},
      fonts: [],
      diagnostics: [],
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          textSpans: [],
          blocks: [
            { kind: 'paragraph', headingLevel: 2, style: {}, children: [{ kind: 'text', text: '6.2 Benchmarking Method' }] },
            { kind: 'paragraph', styleId: 'Code', style: {}, children: [{ kind: 'text', text: 'const x = 1;' }] },
            { kind: 'paragraph', styleId: 'Code', style: {}, children: [{ kind: 'text', text: 'return x;' }] },
          ],
        },
      ],
    } as unknown as PdfDocumentIR;

    const md = documentToMarkdown(pdf);
    expect(md).toContain('## 6.2 Benchmarking Method');
    expect(md).toContain('```\nconst x = 1;\nreturn x;\n```');
  });
});
