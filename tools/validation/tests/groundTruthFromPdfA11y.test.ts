import { describe, expect, it } from 'vitest';

import type { PdfA11yDocument } from '../../../packages/pdf-a11y/src/types.js';
import {
  groundTruthFromPdfA11yDocument,
  taggedGroundTruthIsUsable,
} from '../src/a11y/groundTruthFromPdfA11y.js';

describe('groundTruthFromPdfA11yDocument', () => {
  it('keeps author-tagged headings and list items only when authorOnly is set', () => {
    const doc: PdfA11yDocument = {
      pages: [
        {
          pageNumber: 1,
          widthPt: 100,
          heightPt: 100,
          multiColumn: false,
          blocks: [
            {
              kind: 'heading',
              level: 2,
              text: 'Author',
              inlines: [{ kind: 'text', text: 'Author' }],
              provenance: {
                source: 'author',
                confidence: 1,
                rule: 'struct-tree:H2',
                pageNumber: 1,
                bbox: { x0: 0, y0: 0, x1: 10, y1: 10 },
                spanIds: ['a'],
              },
            },
            {
              kind: 'heading',
              level: 2,
              text: 'Guess',
              inlines: [{ kind: 'text', text: 'Guess' }],
              provenance: {
                source: 'inferred',
                confidence: 0.8,
                rule: 'font-tier-cluster',
                pageNumber: 1,
                bbox: { x0: 0, y0: 12, x1: 10, y1: 22 },
                spanIds: ['b'],
              },
            },
            {
              kind: 'list',
              ordered: false,
              items: [
                {
                  level: 0,
                  text: '• Item',
                  inlines: [{ kind: 'text', text: 'Item' }],
                  markerText: '•',
                  provenance: {
                    source: 'author',
                    confidence: 1,
                    rule: 'struct-tree:LI',
                    pageNumber: 1,
                    bbox: { x0: 0, y0: 30, x1: 10, y1: 40 },
                    spanIds: ['c'],
                  },
                },
              ],
              provenance: {
                source: 'author',
                confidence: 1,
                rule: 'struct-tree:L',
                pageNumber: 1,
                bbox: { x0: 0, y0: 30, x1: 10, y1: 40 },
                spanIds: ['c'],
              },
            },
          ],
          artifacts: [],
          widgets: [],
          figures: [],
          footnotes: [],
          spanOrder: [],
        },
      ],
      summary: {
        source: 'hybrid',
        multiColumnPages: 0,
        artifactsFiltered: 0,
        headingsInferred: 0,
        listsInferred: 0,
        tablesInferred: 0,
        codeBlocksInferred: 0,
        footnotesInferred: 0,
        formLabelsInferred: 0,
        figuresInferred: 0,
      },
    };
    const all = groundTruthFromPdfA11yDocument(doc);
    expect(all.headings).toHaveLength(2);
    const author = groundTruthFromPdfA11yDocument(doc, { authorOnly: true });
    expect(author.headings).toHaveLength(1);
    expect(author.listItems).toHaveLength(1);
    expect(taggedGroundTruthIsUsable(author)).toBe(false);
    const bumped = {
      ...author,
      tables: [{ cells: [{ row: 0, col: 0, text: 'a', isHeader: false }], adjacencies: [] }],
    };
    expect(taggedGroundTruthIsUsable(bumped)).toBe(true);
  });
});