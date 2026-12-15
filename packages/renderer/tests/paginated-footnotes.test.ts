import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PAGE_SETUP,
  type BlockNode,
  type FlowDocumentIR,
  type PageSetup,
  type ParagraphBlock,
} from '@office-document-viewer/core';
import {
  createHeuristicMeasureAdapter,
  FOOTNOTE_SEPARATOR_HEIGHT_PT,
  paginateDocument,
  type MeasureAdapter,
} from '@office-document-viewer/paginator';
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

describe('paginated footnote positioning & numbering', () => {
  it('renders pageBottom footnotes anchored to bottom via flex column CSS & preserves real footnote markers across pages', () => {
    const doc = makeDoc(
      [
        paraWithFootnote('Page one claim', 'fn1', '1'),
        { kind: 'pageBreak' },
        paraWithFootnote('Page two claim', 'fn2', '2'),
        paraWithFootnote('Page two second claim', 'fn3', '3'),
      ],
      {
        fn1: { id: 'fn1', kind: 'footnote', blocks: [para('First note text')] },
        fn2: { id: 'fn2', kind: 'footnote', blocks: [para('Second note text')] },
        fn3: { id: 'fn3', kind: 'footnote', blocks: [para('Third note text')] },
      },
    );

    const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    expect(paginated.pages).toHaveLength(2);
    expect(paginated.pages[0]!.footnoteIds).toEqual(['fn1']);
    expect(paginated.pages[1]!.footnoteIds).toEqual(['fn2', 'fn3']);

    const { html, css } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });

    // Page 1 & Page 2 both use default pageBottom positioning.
    expect(html).toContain('odv-page-footnotes-bottom');
    expect(html).toContain('data-footnote-position="pageBottom"');
    // Page 2 footnotes retain markers 2 and 3 (NOT reset to 1, 2).
    expect(html).toContain('data-footnote-marker="2"');
    expect(html).toContain('data-footnote-marker="3"');
    expect(html).toMatch(/<p\b[^>]*><a class="odv-fn-marker odv-fn-backref" href="#odv-fnref-fn2"[^>]*>2<\/a>Second note text/);
    expect(html).toMatch(/<a class="odv-fn-marker odv-fn-backref" href="#odv-fnref-fn3"[^>]*>3<\/a>/);
    expect(html).not.toContain('<span class="odv-fn-marker"');
    expect(html.replace(/↩\uFE0E/g, '').replace(/↩&#xFE0E;/g, '')).not.toContain('↩');
    expect(css).toContain('-webkit-text-size-adjust: 100%');
    expect(css).toContain('a.odv-fn-backref:not(.odv-fn-marker)');
    expect(css).toContain('width: min(144pt, 36%);');

    // Flex column page layout + bottom anchoring + 2-inch separator rule + print parity.
    expect(css).toContain('.odv-mode-paginated .odv-page {\n  display: flex;\n  flex-direction: column;\n}');
    expect(css).toContain('.odv-page-footnotes {\n  position: relative;\n  margin-top: auto;');
    expect(css).toContain('.odv-page-footnotes-beneath {\n  margin-top: 10pt;\n}');
    expect(getBaseStylesheet('dark')).toContain('.odv-page-footnotes-bottom + .odv-footer');
  });

  it('honors w:footnotePr/w:pos="beneathText" while keeping page footer anchored at bottom', () => {
    const doc = makeDoc(
      [paraWithFootnote('Short page claim', 'fn1', '1')],
      { fn1: { id: 'fn1', kind: 'footnote', blocks: [para('Beneath text note')] } },
      { footnotePosition: 'beneathText' },
    );
    const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    expect(paginated.pages[0]!.footnotePosition).toBe('beneathText');

    const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    expect(html).toContain('odv-page-footnotes-beneath');
    expect(html).toContain('data-footnote-position="beneathText"');
  });

  it('restarts both in-body superscripts and bottom footnote markers per page when footnoteRestart="eachPage"', () => {
    const doc = makeDoc(
      [
        paraWithFootnote('First page note A', 'fn1', '1'),
        paraWithFootnote('First page note B', 'fn2', '2'),
        { kind: 'pageBreak' },
        paraWithFootnote('Second page note A', 'fn3', '3'),
        paraWithFootnote('Second page note B', 'fn4', '4'),
      ],
      {
        fn1: { id: 'fn1', kind: 'footnote', blocks: [para('Note 1')] },
        fn2: { id: 'fn2', kind: 'footnote', blocks: [para('Note 2')] },
        fn3: { id: 'fn3', kind: 'footnote', blocks: [para('Note 3')] },
        fn4: { id: 'fn4', kind: 'footnote', blocks: [para('Note 4')] },
      },
      { footnoteRestart: 'eachPage', footnoteNumFmt: 'lowerRoman', footnoteStart: 1 },
    );

    const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    expect(paginated.pages).toHaveLength(2);
    expect(paginated.pages[0]!.footnoteMarkers).toEqual({ fn1: 'i', fn2: 'ii' });
    expect(paginated.pages[1]!.footnoteMarkers).toEqual({ fn3: 'i', fn4: 'ii' });

    const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    expect(html).toContain('id="odv-fnref-fn3" data-note-id="fn3" data-note-kind="footnote">i</a>');
    expect(html).toContain('id="odv-fnref-fn4" data-note-id="fn4" data-note-kind="footnote">ii</a>');
    expect(html).toContain('id="odv-fn-fn3" data-footnote-marker="i"');
    expect(html).toContain('id="odv-fn-fn4" data-footnote-marker="ii"');
  });

  it('preserves endnotes in paginated mode and measures multi-column footnotes at full content width with separator overhead', () => {
    const measuredWidths: number[] = [];
    const spyMeasure: MeasureAdapter = {
      measureBlockHeightPt(block, widthPt) {
        if (block.kind === 'paragraph' && block.children[0]?.kind === 'text' && block.children[0].text === 'Wide footnote') {
          measuredWidths.push(widthPt);
        }
        return 20;
      },
      measureParagraphLineHeightsPt: () => [20],
      measureTableRowHeightPt: () => 20,
    };

    const doc = makeDoc(
      [
        para('a'),
        para('b'),
        para('c'),
        paraWithFootnote('noted', 'fn1', '1'),
      ],
      {
        fn1: { id: 'fn1', kind: 'footnote', blocks: [para('Wide footnote')] },
        en1: { id: 'en1', kind: 'endnote', blocks: [para('Endnote preserved')] },
      },
      {
        widthPt: 612,
        heightPt: 172, // contentH = 172 - 72 = 100pt (with 36pt top/bottom margins)
        marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
        columns: 2,
        columnGapPt: 18,
      },
    );

    const paginated = paginateDocument(doc, spyMeasure);
    // Multi-column sections measure footnotes at column width ((468 - 18) / 2 = 225pt)
    // so Column 1 carries footnotes while Column 2 flows full height (ECMA-376 §17.11.12).
    expect(measuredWidths.length).toBeGreaterThan(0);
    expect(measuredWidths.every((w) => w === 225)).toBe(true);
    expect(FOOTNOTE_SEPARATOR_HEIGHT_PT).toBeGreaterThan(0);

    const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    expect(html).toContain('odv-endnotes');
    expect(html).toContain('Endnote preserved');
  });
});

describe('footnote rendering on real corpus (hart-natural-law-thesis)', () => {
  it('renders inline markers, no bare arrow, and print keeps markers', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { parseDocument } = await import('@office-document-viewer/core');
    const file = resolve(
      fileURLToPath(new URL('.', import.meta.url)),
      '../../../tools/validation/corpus/academic/hart-natural-law-thesis.docx',
    );
    const doc = parseDocument(new Uint8Array(readFileSync(file)));
    const { html, css } = renderDocumentToHtml(doc);
    expect(html.length).toBeGreaterThan(0);
    expect(html.replace(/↩&#xFE0E;|↩\uFE0E/g, '')).not.toContain('↩');
    expect(css).toContain('text-size-adjust: 100%');
    const print = css.slice(css.indexOf('@media print'));
    expect(print).toContain('a.odv-fn-backref:not(.odv-fn-marker)');
    expect(print).not.toMatch(/\n\s*\.odv-fn-backref,/);
  });
});

describe('end-of-document footnote list & footnote CSS upgrades', () => {
  const noteDoc = makeDoc(
    [paraWithFootnote('Claim', 'fn7', '7'), paraWithFootnote('Other', 'en1', 'i')],
    {
      fn7: { id: 'fn7', kind: 'footnote', blocks: [para(' And that is so.')] },
      en1: { id: 'en1', kind: 'endnote', blocks: [para('Endnote body')] },
    },
  );

  it.each(['reflow', 'page-sheet'] as const)(
    'renders inline markers inside the first <p> with no orphan arrow in %s mode',
    (mode) => {
      const { html } = renderDocumentToHtml(noteDoc, { mode });
      expect(html).toContain('odv-footnotes');
      expect(html).toContain('<li id="odv-fn-fn7" data-footnote-marker="7">');
      expect(html).toMatch(
        /<div class="odv-fn-body"><p\b[^>]*><a class="odv-fn-marker odv-fn-backref" href="#odv-fnref-fn7"[^>]*>7<\/a>/,
      );
      expect(html).toMatch(/<a class="odv-fn-marker[^>]*>i<\/a>/);
      expect(html).not.toContain('↩');
      // No literal double space after the marker.
      expect(html).not.toMatch(/>7<\/a>(<span[^>]*>)?\s/);
      expect(html).toMatch(/>7<\/a>(<span[^>]*>)?And that is so\./);
    },
  );

  it('ships the footnote CSS refinements', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain('--odv-fn-color: #1a56db');
    expect(getBaseStylesheet('dark')).toContain('--odv-fn-color: #7db3ff');
    expect(css).toMatch(/\.odv-fnref \{[^}]*color: var\(--odv-fn-color/);
    expect(css).toMatch(/\.odv-fn-marker \{[^}]*color: var\(--odv-fn-color/);
    expect(css).toContain('.odv-footnotes li:target');
    expect(css).toContain('line-height: 1.48 !important');
    expect(css).toContain('line-height: 1.35');
    expect(css).not.toContain('[style$="line-height: 1"]');
    expect(css).toContain('.odv-mode-reflow .odv-footnotes .odv-paragraph');
    expect(css).toContain('text-indent: 0 !important');
    const print = css.slice(css.indexOf('@media print'));
    expect(print).toMatch(/\.odv-fn-marker \{[^}]*color: #000000/);
  });

  it('places section footnotes inside each .odv-page in page-sheet mode (never outside the sheet)', () => {
    const base = makeDoc([], {
      fn1: { id: 'fn1', kind: 'footnote', blocks: [para('Section one note.')] },
      fn2: { id: 'fn2', kind: 'footnote', blocks: [para('Section two landscape note.')] },
    });
    const doc: FlowDocumentIR = {
      ...base,
      sections: [
        {
          id: 'sec-portrait',
          pageSetup: {
            ...DEFAULT_PAGE_SETUP,
            widthPt: 612,
            heightPt: 792,
            orientation: 'portrait',
            marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
            columns: 1,
          },
          blocks: [paraWithFootnote('Portrait body', 'fn1', '1')],
        },
        {
          id: 'sec-landscape',
          pageSetup: {
            ...DEFAULT_PAGE_SETUP,
            widthPt: 792,
            heightPt: 612,
            orientation: 'landscape',
            marginsPt: { top: 54, right: 54, bottom: 54, left: 54 },
            columns: 1,
          },
          blocks: [paraWithFootnote('Landscape body', 'fn2', '2')],
        },
      ],
    };

    const { html, css } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    // Each section's footnotes render inside that section's .odv-page, before </section>.
    const sections = html.match(/<section class="odv-section"[\s\S]*?<\/section>/g) ?? [];
    expect(sections).toHaveLength(2);
    expect(sections[0]).toContain('id="odv-fn-fn1"');
    expect(sections[0]).not.toContain('id="odv-fn-fn2"');
    expect(sections[1]).toContain('id="odv-fn-fn2"');
    expect(sections[1]).not.toContain('id="odv-fn-fn1"');
    // Nothing with odv-footnotes sits outside </section>.
    const trailing = html.slice(html.lastIndexOf('</section>') + '</section>'.length);
    expect(trailing).not.toContain('odv-footnotes');
    // Portrait pages center inside wider landscape containers; page footnotes are not capped at 595pt.
    expect(css).toContain('margin-inline: auto;');
    expect(css).toContain('max-width: none;');
  });
});
