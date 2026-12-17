import { describe, expect, it } from 'vitest';

import { labelLineFromGroundTruth } from '../src/a11y/matchLineGroundTruth.js';
import type { A11yGroundTruth } from '../src/a11y/extractGroundTruth.js';

describe('matchLineGroundTruth', () => {
  it('labels headings and list items', () => {
    const gt: A11yGroundTruth = {
      bodyBlocks: [
        { kind: 'heading', text: 'introduction' },
        { kind: 'list', text: 'first item' },
        { kind: 'paragraph', text: 'body paragraph text for matching' },
      ],
      body4Grams: new Set(),
      headings: [{ text: 'introduction', level: 1 }],
      listItems: [{ text: 'first item', ordered: true, level: 0, listId: 'a' }],
      tables: [],
      footnotes: [],
      codeBlocks: [],
      headerFooterTemplates: [],
    };
    expect(labelLineFromGroundTruth('Introduction', gt)).toBe('h1');
    expect(labelLineFromGroundTruth('1. First item', gt)).toBe('list_item');
  });
});