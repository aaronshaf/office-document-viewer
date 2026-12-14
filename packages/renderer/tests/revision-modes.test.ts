import { describe, expect, it } from 'vitest';
import { DEFAULT_PAGE_SETUP, type FlowDocumentIR } from '@office-document-viewer/core';

import { renderDocumentToHtml } from '../src/index.js';

function makeTrackedDoc(): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: ['Latin'],
    assets: {},
    diagnostics: [],
    footnotes: {},
    comments: {
      c1: { id: 'c1', author: 'Reviewer', text: 'Check phrasing' },
    },
    sections: [
      {
        id: 'section-1',
        pageSetup: DEFAULT_PAGE_SETUP,
        blocks: [
          {
            kind: 'paragraph',
            style: {},
            pagination: {},
            children: [
              { kind: 'text', text: 'Keep ', style: {}, commentIds: ['c1'] },
              { kind: 'text', text: 'old ', style: {}, revision: { kind: 'del', author: 'Alice' } },
              { kind: 'text', text: 'new', style: {}, revision: { kind: 'ins', author: 'Alice' } },
            ],
          },
          {
            kind: 'table',
            style: {},
            columnWidthsPt: [100],
            rows: [
              {
                isHeader: false,
                cantSplit: false,
                cells: [{ colSpan: 1, rowSpan: 1, style: {}, blocks: [{ kind: 'paragraph', style: {}, pagination: {}, children: [{ kind: 'text', text: 'RowKeep', style: {} }] }] }],
              },
              {
                isHeader: false,
                cantSplit: false,
                revision: { kind: 'del', author: 'Alice' },
                cells: [{ colSpan: 1, rowSpan: 1, style: {}, blocks: [{ kind: 'paragraph', style: {}, pagination: {}, children: [{ kind: 'text', text: 'RowDel', style: {} }] }] }],
              },
              {
                isHeader: false,
                cantSplit: false,
                revision: { kind: 'ins', author: 'Alice' },
                cells: [{ colSpan: 1, rowSpan: 1, style: {}, blocks: [{ kind: 'paragraph', style: {}, pagination: {}, children: [{ kind: 'text', text: 'RowIns', style: {} }] }] }],
              },
            ],
          },
        ],
      },
    ],
  };
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

describe('renderer: 3-mode tracked-changes view (final | all-markup | original)', () => {
  it('final mode (default) renders plain + ins, omits del runs/rows and comments', () => {
    const doc = makeTrackedDoc();
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode: 'final' });
    expect(html).not.toContain('<del');
    expect(html).not.toContain('<ins');
    expect(html).not.toContain('Check phrasing');
    const text = stripTags(html);
    expect(text).toContain('Keep new');
    expect(text).not.toContain('old ');
    expect(text).toContain('RowKeep');
    expect(text).toContain('RowIns');
    expect(text).not.toContain('RowDel');
  });

  it('original mode renders plain + del as clean text, omits ins runs/rows and comments', () => {
    const doc = makeTrackedDoc();
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode: 'original' });
    expect(html).not.toContain('<del');
    expect(html).not.toContain('<ins');
    expect(html).not.toContain('Check phrasing');
    const text = stripTags(html);
    expect(text).toContain('Keep old ');
    expect(text).not.toContain('new');
    expect(text).toContain('RowKeep');
    expect(text).toContain('RowDel');
    expect(text).not.toContain('RowIns');
  });

  it('all-markup mode renders styled del + ins, marked rows, and comments panel', () => {
    const doc = makeTrackedDoc();
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode: 'all-markup' });
    expect(html).toContain('<del class="odv-del"');
    expect(html).toContain('<ins class="odv-ins"');
    expect(html).toContain('class="odv-tr-del"');
    expect(html).toContain('class="odv-tr-ins"');
    expect(html).toContain('Check phrasing');
  });

  it('revisionMode takes precedence over legacy showMarkup flag', () => {
    const doc = makeTrackedDoc();
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet', showMarkup: true, revisionMode: 'original' });
    expect(html).not.toContain('<ins');
    expect(stripTags(html)).toContain('Keep old ');
    expect(stripTags(html)).not.toContain('new');
  });
});
