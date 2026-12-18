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

describe('externalGtCorpus label audit fixes (ML-N)', () => {
  const para = 'we study how the proposed estimator behaves when the demand distribution is heavy tailed and noisy';
  const raw: ExternalGtJson = {
    bodyBlocks: [{ kind: 'paragraph', text: para }],
    headings: [],
    blocks: [
      { role: 'h1', text: 'A Title', page: 1, source: 'title' },
      { role: 'h3', text: 'Newsvendor Demand Models', page: 1, source: 'section' },
      { role: 'h2', text: 'Setup', page: 1, source: 'chapter' },
      { role: 'body', text: para, page: 1, source: 'paragraph' },
      { role: 'table_cell', text: '2', page: 3 },
      { role: 'table_cell', text: 'n', page: undefined },
      { role: 'formula', text: 'm', page: 1 },
      { role: 'list_item', text: 'Doe, J. A reference entry that is long enough to match', page: 5 },
    ],
  };
  const labeler = (): ReturnType<typeof createExternalLineLabeler> =>
    createExternalLineLabeler(raw, a11yGroundTruthFromExternalJson(raw));

  it('trusts a one-character exact hit on a table cell only on the cell\'s page', () => {
    expect(labeler().label('2', { pageIndex: 2 }).label).toBe('table_cell');
    // axis tick '2' on page 7: not the table's page -> page furniture (bare number), never a table cell
    expect(labeler().label('2', { pageIndex: 6 }).label).toBe('artifact');
    // block never aligned to a page / formula block on another page
    expect(labeler().label('n', { pageIndex: 0 }).label).not.toBe('table_cell');
    expect(labeler().label('M', { pageIndex: 4 }).label).not.toBe('formula');
  });

  it('matches headings through chapter / part / appendix numbering the source does not carry', () => {
    const l = labeler();
    expect(l.label('B.5 Newsvendor Demand Models').label).toBe('h3');
    expect(l.label('Appendix C. Newsvendor Demand Models').label).toBe('h3');
    expect(l.label('PART 1 - Setup').label).toBe('h2');
  });

  it('labels class-generated headings at the top sectioning level and reference entries as list items', () => {
    const l = labeler();
    expect(l.label('References')).toMatchObject({ label: 'h2', reason: 'generated-heading' });
    expect(l.label('[13] Luca de Alfaro and Rupak Majumdar. 2001. Quantitative solution of omega-regular games')).toMatchObject({
      label: 'list_item',
      reason: 'bibliography',
    });
    // the next real heading ends the bibliography
    expect(l.label('B.5 Newsvendor Demand Models').label).toBe('h3');
    expect(l.label('Nothing in the ground truth contains this text at all, honest').label).toBe('other');
  });

  it('matches body lines whose citations / inline math the TeX text dropped', () => {
    const l = labeler();
    const r = l.label('we study how the proposed estimator (Lau and Lau, 1996) behaves when the demand distribution is heavy tailed');
    expect(r.label).toBe('body');
    expect(r.matched).toBe(true);
    // pure math gibberish is left alone
    expect(l.label('∂πi(x∗i)/∂xi −ν = 0 = ∂πi(xUi)/∂xi').matched).toBe(false);
  });

  it('marks the arXiv margin stamp as artifact and bullet glyph lines as list items', () => {
    const l = labeler();
    expect(l.label('arXiv:2612.28446v1 [math.OC] 17 Dec 2026').label).toBe('artifact');
    expect(l.label('\u2022 Theorem 2 and Corollaries 3\u20134 are proved in the appendix of this note').label).toBe('list_item');
  });

  it('keeps TOC entries body, page furniture inside the reference list artifact, and prefers list items for [n] entries', () => {
    const l = labeler();
    expect(l.label('4.8 Newsvendor Demand Models................ 20').label).toBe('body');
    l.label('References');
    expect(l.label('37', { pageIndex: 8 }).label).toBe('artifact');
    const raw2: ExternalGtJson = {
      bodyBlocks: [{ kind: 'paragraph', text: 'x' }],
      headings: [],
      blocks: [
        { role: 'body', text: 'a stump and j r green position-space sampling for local multiquark operators in lattice qcd', page: 1 },
        { role: 'list_item', text: 'a stump and j r green position-space sampling for local multiquark operators in lattice qcd', page: 9 },
      ],
    };
    const l2 = createExternalLineLabeler(raw2, a11yGroundTruthFromExternalJson(raw2));
    expect(l2.label('[47] A. Stump and J.R. Green, Position-space sampling for local multiquark operators, in lattice qcd 2024').label).toBe(
      'list_item',
    );
  });

  it('ends the reference list when running text resumes (appendix after the bibliography)', () => {
    const l = labeler();
    l.label('References');
    expect(l.label('[1] Doe, J. 2020. Something else entirely, Journal of Things 3(2)').label).toBe('list_item');
    expect(l.label('we study how the proposed estimator behaves when the demand distribution is heavy tailed and noisy').label).toBe('body');
    expect(l.label('Lemma 3 follows from an argument that none of the blocks contain verbatim, so it stays unexplained').label).toBe('other');
  });
});
