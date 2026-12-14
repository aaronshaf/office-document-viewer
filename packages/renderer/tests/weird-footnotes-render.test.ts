import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PAGE_SETUP,
  type BlockNode,
  type FlowDocumentIR,
  type PageSetup,
  type ParagraphBlock,
  type TableBlock,
} from '@office-document-viewer/core';
import type { PaginatedDocumentIR, PaginatedPage } from '@office-document-viewer/paginator';
import { getBaseStylesheet, renderDocumentToHtml } from '../src/index.js';

function para(text: string, extras: Partial<ParagraphBlock> = {}): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children: [{ kind: 'text', text, style: {} }],
    ...extras,
  };
}

function emptyPara(): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children: [],
  };
}

function paraWithFootnote(text: string, noteId: string, marker: string): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children: [
      { kind: 'text', text, style: {} },
      { kind: 'footnoteRef', noteId, noteKind: 'footnote', marker },
    ],
  };
}

function makeDoc(
  blocks: readonly BlockNode[],
  footnotes: FlowDocumentIR['footnotes'],
  pageSetupOverrides: Partial<PageSetup> = {},
): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [
      {
        id: 'sec-1',
        pageSetup: { ...DEFAULT_PAGE_SETUP, ...pageSetupOverrides },
        blocks,
      },
    ],
    footnotes,
  };
}

function noteTable(): TableBlock {
  return {
    kind: 'table',
    columnWidthsPt: [80],
    rows: [
      {
        isHeader: false,
        cantSplit: false,
        cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('cell note')] }],
      },
    ],
  };
}

function page(
  pageNumber: number,
  totalPages: number,
  extras: Partial<PaginatedPage> & Record<string, unknown>,
): PaginatedPage {
  return {
    pageNumber,
    totalPages,
    sectionId: 'sec-1',
    pageSetup: { ...DEFAULT_PAGE_SETUP },
    blocks: [],
    footnoteIds: [],
    ...extras,
  } as PaginatedPage;
}

describe('unmarked and custom footnote marks', () => {
  it('does not invent a numeric marker or emit an empty <a> for marker: ""', () => {
    const doc = makeDoc(
      [paraWithFootnote('Affiliation line', 'fn1', '')],
      { fn1: { id: 'fn1', kind: 'footnote', blocks: [para('Author affiliation')] } },
    );
    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });

    expect(html).toContain('data-footnote-marker=""');
    expect(html).toContain(
      '<span class="odv-fnref odv-fnref-empty" id="odv-fnref-fn1" data-note-id="fn1" data-note-kind="footnote" aria-hidden="true"></span>',
    );
    expect(html).not.toMatch(/<a class="odv-fn-marker[^>]*>\s*<\/a>/);
    expect(html).not.toMatch(/data-footnote-marker="1"/);
    expect(html).not.toMatch(/<a class="odv-fnref"[^>]*>\s*<\/a>/);
    expect(html).toContain('Author affiliation');
  });

  it('renders custom marks * and † without numeric replacement', () => {
    const doc = makeDoc(
      [paraWithFootnote('Star claim', 'fn1', '*'), paraWithFootnote('Dagger claim', 'fn2', '†')],
      {
        fn1: { id: 'fn1', kind: 'footnote', blocks: [para('Star note')] },
        fn2: { id: 'fn2', kind: 'footnote', blocks: [para('Dagger note')] },
      },
    );
    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });

    expect(html).toContain('id="odv-fnref-fn1" data-note-id="fn1" data-note-kind="footnote">*</a>');
    expect(html).toContain('id="odv-fnref-fn2" data-note-id="fn2" data-note-kind="footnote">†</a>');
    expect(html).toContain('data-footnote-marker="*"');
    expect(html).toContain('data-footnote-marker="†"');
    expect(html).toMatch(/<a class="odv-fn-marker odv-fn-backref"[^>]*>\*<\/a>Star note/);
    expect(html).toMatch(/<a class="odv-fn-marker odv-fn-backref"[^>]*>†<\/a>Dagger note/);
    expect(html).not.toContain('data-footnote-marker="1"');
    expect(html).not.toContain('data-footnote-marker="2"');
  });
});

describe('duplicate and dangling footnote references', () => {
  it('mints unique ids for multiple refs to the same noteId', () => {
    const doc = makeDoc(
      [
        {
          kind: 'paragraph',
          style: {},
          pagination: {},
          children: [
            { kind: 'text', text: 'First ', style: {} },
            { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
            { kind: 'text', text: ' and again ', style: {} },
            { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
          ],
        },
      ],
      { fn1: { id: 'fn1', kind: 'footnote', blocks: [para('Shared note')] } },
    );
    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });

    expect(html).toContain('id="odv-fnref-fn1"');
    expect(html).toContain('id="odv-fnref-fn1-2"');
    expect(html.match(/id="odv-fnref-fn1"/g)).toHaveLength(1);
  });

  it('renders a dangling footnoteRef as a superscript, not a dead anchor', () => {
    const doc = makeDoc(
      [paraWithFootnote('Broken ref', 'missing', '7')],
      {},
    );
    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });

    expect(html).toContain(
      '<sup class="odv-fnref odv-fnref-dangling" data-note-id="missing" data-note-kind="footnote">7</sup>',
    );
    expect(html).not.toContain('href="#odv-fn-missing"');
    expect(html).not.toContain('id="odv-fnref-missing"');
  });
});

describe('footnote body structure: empty leads, tables, multi-paragraph spacing', () => {
  it('skips a leading empty paragraph and injects the marker into the first non-empty <p>', () => {
    const doc = makeDoc(
      [paraWithFootnote('Claim', 'fn1', '1')],
      {
        fn1: {
          id: 'fn1',
          kind: 'footnote',
          blocks: [emptyPara(), para('Real note text')],
        },
      },
    );
    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });

    expect(html).toMatch(
      /<div class="odv-fn-body"><p class="odv-paragraph"><br \/><\/p><p class="odv-paragraph"><a class="odv-fn-marker odv-fn-backref"[^>]*>1<\/a>Real note text<\/p><\/div>/,
    );
    expect(html).not.toContain('odv-fn-lead');
  });

  it('places .odv-fn-lead before a table-only footnote body', () => {
    const doc = makeDoc(
      [paraWithFootnote('See table', 'fn1', '1')],
      { fn1: { id: 'fn1', kind: 'footnote', blocks: [noteTable()] } },
    );
    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });

    expect(html).toMatch(
      /<span class="odv-fn-lead"><a class="odv-fn-marker odv-fn-backref"[^>]*>1<\/a><\/span><div class="odv-fn-body"><table class="odv-table"/,
    );
    expect(html).toContain('cell note');
  });

  it('ships multi-paragraph, table, empty-ref, and dangling-ref CSS', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain('.odv-fn-body > .odv-paragraph + .odv-paragraph {\n  margin-top: 3pt;\n}');
    expect(css).toContain('.odv-fn-body .odv-table {\n  font-size: 0.92em;\n  margin: 3pt 0;\n}');
    expect(css).toContain('.odv-fnref-empty {\n  display: none;\n}');
    expect(css).toContain('.odv-fnref-dangling {\n  opacity: 0.65;\n}');
    expect(css).toContain('.odv-page-footnotes-continued::before {\n  width: 100%;\n}');
    expect(css).toContain('margin-inline-end: auto;');
  });
});

describe('continued multi-page footnotes', () => {
  it('renders sliced continued notes without a duplicate marker and with unique continuation ids', () => {
    const source = makeDoc(
      [paraWithFootnote('Long claim', 'fn1', '1'), para('More body')],
      {
        fn1: {
          id: 'fn1',
          kind: 'footnote',
          blocks: [para('First slice of the note'), para('Second slice of the note')],
        },
      },
    );
    const paginated: PaginatedDocumentIR = {
      source,
      pages: [
        page(1, 2, {
          blocks: [paraWithFootnote('Long claim', 'fn1', '1')],
          footnoteIds: ['fn1'],
          footnoteSlices: { fn1: [para('First slice of the note')] },
        }),
        page(2, 2, {
          blocks: [para('More body')],
          footnoteIds: ['fn1'],
          footnoteSlices: { fn1: [para('Second slice of the note')] },
          footnoteContinuedIds: ['fn1'],
        }),
      ],
    };

    const { html, css } = renderDocumentToHtml(source, { mode: 'paginated', paginated });

    expect(html).toContain('id="odv-fn-fn1" data-footnote-marker="1"');
    expect(html).toMatch(/<a class="odv-fn-marker odv-fn-backref"[^>]*>1<\/a>First slice of the note/);
    expect(html).toContain('id="odv-fn-fn1-cont-2"');
    expect(html).toContain('data-footnote-continued="true"');
    expect(html).toContain('odv-page-footnotes-continued');
    expect(html).toContain('Second slice of the note');
    expect(html).not.toMatch(/id="odv-fn-fn1-cont-2"[^>]*>[\s\S]*odv-fn-marker/);
    expect((html.match(/id="odv-fn-fn1"/g) ?? []).length).toBe(1);
    expect(css).toContain('.odv-page-footnotes-continued::before {\n  width: 100%;\n}');
  });
});
