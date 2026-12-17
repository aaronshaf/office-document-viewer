import { describe, expect, it } from 'vitest';

import { buildDocumentSemanticBlocks } from '../src/headingsAndLists.js';
import { computeDocumentBodySize, extractOrderedLines } from '../src/layout.js';
import { renderAccessibleHtml } from '../src/renderHtml.js';
import type { PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';

const BODY = 11;

function span(id: string, text: string, y: number, x = 72, extra: Partial<PdfA11ySpanInput> = {}): PdfA11ySpanInput {
  return {
    id,
    text,
    xPt: x,
    yPt: y,
    widthPt: Math.min(420, text.length * 5.5),
    fontSizePt: BODY,
    ...extra,
  };
}

function inferLists(pages: readonly PdfA11yPageInput[]) {
  const body = computeDocumentBodySize(pages);
  const lines = pages.map((p) => extractOrderedLines(p, new Set()).lines);
  const sem = buildDocumentSemanticBlocks(pages, lines, body, {});
  return sem.blocksByPage.flatMap((blocks) => blocks.filter((b) => b.kind === 'list'));
}

describe('list detection and nested Lbl/LBody HTML', () => {
  it('detects roman-numeral and letter ordered markers', () => {
    const page: PdfA11yPageInput = {
      pageNumber: 1,
      widthPt: 612,
      heightPt: 792,
      spans: [
        span('p0', 'Body line one two three four five six seven eight.', 220),
        span('p1', 'Body line nine ten eleven twelve thirteen fourteen.', 236),
        span('i', 'i. First item with enough words.', 260),
        span('ii', 'ii. Second item also long enough.', 276),
        span('a', 'a) Letter item with text.', 292),
      ],
    };
    const lists = inferLists([page]);
    expect(lists).toHaveLength(1);
    expect(lists[0]?.items.length).toBeGreaterThanOrEqual(3);
  });

  it('renders nested list levels with Lbl/LBody spans', () => {
    const page: PdfA11yPageInput = {
      pageNumber: 1,
      widthPt: 612,
      heightPt: 792,
      spans: [
        span('b', 'Paragraph prelude one two three four five six.', 200),
        span('b2', 'Paragraph prelude seven eight nine ten eleven.', 216),
        span('1', '1. Parent item alpha beta gamma delta.', 240),
        span('1b', '• Nested child epsilon zeta eta theta.', 256, 92),
        span('2', '2. Next parent lambda mu nu xi.', 280),
      ],
    };
    const lists = inferLists([page]);
    expect(lists.length).toBeGreaterThanOrEqual(1);
    const doc = {
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          multiColumn: false,
          blocks: lists,
          artifacts: [],
          widgets: [],
          figures: [],
          footnotes: [],
          spanOrder: [],
        },
      ],
      summary: {
        source: 'inferred' as const,
        multiColumnPages: 0,
        artifactsFiltered: 0,
        headingsInferred: 0,
        listsInferred: 1,
        tablesInferred: 0,
        codeBlocksInferred: 0,
        footnotesInferred: 0,
        formLabelsInferred: 0,
        figuresInferred: 0,
      },
    };
    const html = renderAccessibleHtml(doc);
    expect(html).toContain('pdf-a11y-lbl');
    expect(html).toContain('pdf-a11y-lbody');
    expect(html).toContain('<ul>');
  });
});