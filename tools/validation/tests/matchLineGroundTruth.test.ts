import { describe, expect, it } from 'vitest';

import type { A11yGroundTruth } from '../src/a11y/extractGroundTruth.js';
import { DocLineLabeler, labelLineFromGroundTruth } from '../src/a11y/matchLineGroundTruth.js';

function gtOf(partial: Partial<A11yGroundTruth>): A11yGroundTruth {
  return {
    bodyBlocks: [],
    body4Grams: new Set(),
    headings: [],
    listItems: [],
    tables: [],
    footnotes: [],
    codeBlocks: [],
    headerFooterTemplates: [],
    ...partial,
  };
}

describe('matchLineGroundTruth', () => {
  it('labels headings and list items', () => {
    const gt = gtOf({
      bodyBlocks: [
        { kind: 'heading', text: 'introduction' },
        { kind: 'list', text: 'first item' },
        { kind: 'paragraph', text: 'body paragraph text for matching' },
      ],
      headings: [{ text: 'introduction', level: 1 }],
      listItems: [{ text: 'first item', ordered: true, level: 0, listId: 'a' }],
    });
    expect(labelLineFromGroundTruth('Introduction', gt)).toBe('h1');
    expect(labelLineFromGroundTruth('1. First item', gt)).toBe('list_item');
  });

  it('gives every line of a paragraph the paragraph label, across hyphenation, ligatures and whitespace', () => {
    const para =
      'abstract this document provides a guide for preparing manuscripts the efficient workflow of the office staff is described';
    const gt = gtOf({ bodyBlocks: [{ kind: 'paragraph', text: para }] });
    const labeler = new DocLineLabeler(gt);
    const lines = [
      'Abstract—This document provides a guide for preparing',
      'manuscripts. The e\uFB03cient work-',
      'flow of the office  staff is described.',
    ];
    for (const line of lines) {
      const r = labeler.label(line);
      expect(r.label).toBe('body');
      expect(r.matched).toBe(true);
    }
  });

  it('uses proximity to disambiguate repeated short lines and reports truly unmatched lines as other', () => {
    const gt = gtOf({
      bodyBlocks: [
        { kind: 'paragraph', text: 'first paragraph ends with the results.' },
        { kind: 'heading', text: 'results' },
        { kind: 'paragraph', text: 'second paragraph about something entirely different.' },
      ],
      headings: [{ text: 'results', level: 2 }],
    });
    const labeler = new DocLineLabeler(gt);
    expect(labeler.label('first paragraph ends with the').label).toBe('body');
    expect(labeler.label('results.').label).toBe('body');
    expect(labeler.label('Results').label).toBe('h2');
    const miss = labeler.label('zzz qqq unrelated gibberish line');
    expect(miss.label).toBe('other');
    expect(miss.matched).toBe(false);
  });

  it('labels TOC entries with dot leaders as body, never as the heading they name', () => {
    const gt = gtOf({
      bodyBlocks: [{ kind: 'heading', text: 'introduction' }],
      headings: [{ text: 'introduction', level: 1 }],
    });
    const labeler = new DocLineLabeler(gt);
    const r = labeler.label('Introduction..............................................5');
    expect(r.label).toBe('body');
    expect(labeler.label('Introduction').label).toBe('h1');
  });

  it('marks standalone page numbers and recurring header text as artifacts, and unmatched bare numbers as page furniture', () => {
    const gt = gtOf({
      bodyBlocks: [{ kind: 'paragraph', text: 'the quick brown fox jumps over the lazy dog many times' }],
      headerFooterTemplates: [/running title/],
    });
    const labeler = new DocLineLabeler(gt);
    const margin = { y0: 20, y1: 30, pageHeightPt: 800 };
    const middle = { y0: 400, y1: 410, pageHeightPt: 800 };
    expect(labeler.label('7', margin).label).toBe('artifact');
    expect(labeler.label('Running Title', { ...margin, repeatedOnPages: 5 }).label).toBe('artifact');
    // Line-number gutters / page numbers outside the margin bands: nothing in the GT contains them.
    expect(labeler.label('7', middle).reason).toBe('artifact-repeated');
    // Unmatched prose that does not recur stays `other`.
    expect(labeler.label('some prose that is nowhere in the document', middle).label).toBe('other');
  });

  it('anchors header/footer templates: a page-number template must not swallow ordinary words', () => {
    const gt = gtOf({
      bodyBlocks: [{ kind: 'heading', text: 'feladatkiiras' }],
      headings: [{ text: 'feladatkiiras', level: 1 }],
      headerFooterTemplates: [/(?:\d+|[ivxlcdm]+)/],
    });
    const labeler = new DocLineLabeler(gt);
    expect(labeler.label('FELADATKIIRAS', { y0: 10, y1: 20, pageHeightPt: 800, repeatedOnPages: 3 }).label).toBe('h1');
  });

  it('promotes Title-style paragraphs to h1 and shifts real headings down one level', () => {
    const gt = gtOf({
      bodyBlocks: [
        { kind: 'paragraph', text: 'a study of line roles', isTitle: true },
        { kind: 'heading', text: 'introduction' },
      ],
      headings: [{ text: 'introduction', level: 1 }],
    });
    const labeler = new DocLineLabeler(gt);
    expect(labeler.label('A Study of Line Roles').label).toBe('h1');
    expect(labeler.label('Introduction').label).toBe('h2');
  });

  it('labels table rows and footnotes', () => {
    const gt = gtOf({
      bodyBlocks: [{ kind: 'table', text: 'name age ada 36' }],
      tables: [
        {
          cells: [
            { row: 0, col: 0, text: 'name', isHeader: true },
            { row: 0, col: 1, text: 'age', isHeader: true },
            { row: 1, col: 0, text: 'ada', isHeader: false },
            { row: 1, col: 1, text: '36', isHeader: false },
          ],
          adjacencies: [],
        },
      ],
      footnotes: ['see smith 2020 for the full derivation'],
    });
    const labeler = new DocLineLabeler(gt);
    expect(labeler.label('Name Age').label).toBe('table_cell');
    expect(labeler.label('See Smith 2020 for the full derivation').label).toBe('footnote');
  });
});
