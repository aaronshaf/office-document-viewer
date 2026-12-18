import { describe, expect, it } from 'vitest';

import {
  a11yGroundTruthFromExternalJson,
  createExternalLineLabeler,
  type ExternalGtJson,
} from '../src/a11y/externalGtCorpus.js';

const sample: ExternalGtJson = {
  bodyBlocks: [
    { kind: 'paragraph', text: 'a study of line roles', isTitle: true },
    { kind: 'heading', text: '1 introduction' },
    { kind: 'paragraph', text: 'when in the course of human events it becomes necessary' },
    { kind: 'list', text: 'first extract text lines from each page' },
    { kind: 'table', text: 'name score ada 36' },
  ],
  headings: [{ text: '1 introduction', level: 1 }],
  listItems: [{ text: 'first extract text lines from each page', ordered: true, level: 0, listId: 'L1' }],
  tables: [
    {
      cells: [
        { row: 0, col: 0, text: 'name', isHeader: true },
        { row: 0, col: 1, text: 'score', isHeader: true },
        { row: 1, col: 0, text: 'ada', isHeader: false },
        { row: 1, col: 1, text: '36', isHeader: false },
      ],
      adjacencies: [],
    },
  ],
  footnotes: ['1 see smith et al for a longer discussion'],
  codeBlocks: ['def fit(x, y)'],
  formulas: ['F1 = 2 P R / (P + R)'],
  headerFooterTemplates: ['a study of line'],
  blocks: [
    { role: 'h1', text: 'A Study of Line Roles', page: 1 },
    { role: 'h2', text: '1 Introduction', page: 1 },
    { role: 'body', text: 'When in the Course of human events it becomes necessary', page: 1 },
    { role: 'list_item', text: 'First extract text lines from each page', page: 1 },
    { role: 'table_cell', text: 'name', page: 1 },
    { role: 'caption', text: 'Figure 1. Layout of a sample page.', page: 1 },
    { role: 'formula', text: 'F1 = 2 P R / (P + R)', page: 1 },
    { role: 'footnote', text: '1 See Smith et al for a longer discussion', page: 1 },
    { role: 'other', text: 'def fit(x, y)', page: 1 },
    { role: 'artifact', text: 'A Study of Line', page: 1 },
  ],
};

describe('externalGtCorpus', () => {
  it('builds round-trip A11yGroundTruth (Title separate from Heading 1)', () => {
    const gt = a11yGroundTruthFromExternalJson(sample);
    expect(gt.bodyBlocks[0]?.isTitle).toBe(true);
    expect(gt.headings[0]?.level).toBe(1);
    expect(gt.footnotes).toHaveLength(1);
    expect(gt.headerFooterTemplates.length).toBeGreaterThan(0);
  });

  it('labels Title as h1 and Heading 1 as h2 (promote convention)', () => {
    const gt = a11yGroundTruthFromExternalJson(sample);
    const labeler = createExternalLineLabeler(sample, gt);
    expect(labeler.label('A Study of Line Roles').label).toBe('h1');
    expect(labeler.label('1 Introduction').label).toBe('h2');
    expect(labeler.label('F1 = 2 P R / (P + R)').label).toBe('formula');
    expect(labeler.label('Figure 1. Layout of a sample page.').label).toBe('caption');
    // synthetic generator tags code blocks role 'other'; the labeler aligns them with the `code` class
    expect(labeler.label('def fit(x, y)').label).toBe('code');
  });
});
