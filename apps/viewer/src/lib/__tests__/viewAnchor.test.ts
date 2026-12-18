import { describe, expect, it } from 'vitest';
import {
  ANCHOR_SNIPPET_CHARS,
  decodeAnchorParam,
  encodeAnchorParam,
  locateAnchor,
  ordinalOf,
  squash,
  type AnchorBlock,
  type ViewAnchor,
} from '../viewAnchor';

const LONG_A = 'A trace is simply a program path, which may cross function call boundaries.';
const LONG_B = 'LIR traces are necessarily type-specialized because a trace is recorded in one pass.';
const LONG_C = 'Guards are inserted wherever the recorded path could diverge from later iterations.';

function block(text: string, page?: number, isHeading = false): AnchorBlock {
  return { text: squash(text), ...(page !== undefined ? { page } : {}), isHeading };
}

function anchorAt(blocks: readonly AnchorBlock[], index: number, offset = 0, screen = 0): ViewAnchor {
  const b = blocks[index]!;
  const next = blocks.slice(index + 1, index + 3);
  return {
    points: [
      { snippet: b.text.slice(offset, offset + ANCHOR_SNIPPET_CHARS), screen },
      ...next.map((n) => ({ snippet: n.text.slice(0, ANCHOR_SNIPPET_CHARS), screen: 0 })),
    ],
    ...(b.page !== undefined ? { page: b.page } : {}),
    ordinal: ordinalOf(index, blocks.length),
    fraction: 0.5,
  };
}

describe('squash', () => {
  it('ignores case, punctuation, whitespace, hyphens and ligatures', () => {
    expect(squash('Type-\nspecialized "Traces"')).toBe('typespecializedtraces');
    expect(squash('ﬁnal ﬂow')).toBe('finalflow');
    expect(squash('Ünïcode 123')).toBe('ünïcode123');
  });

  it('is concatenative so offsets can be computed piecewise', () => {
    const a = 'hel-lo, ';
    const b = 'Wor ld ﬁ';
    expect(squash(a + b)).toBe(squash(a) + squash(b));
  });
});

describe('locateAnchor on synthetic documents', () => {
  // "Pages" layout: a running header on every page, blocks split per page.
  const pages: AnchorBlock[] = [
    block('Running header text for the paper', 1),
    block('1 Introduction', 1, true),
    block(LONG_A, 1),
    block('Running header text for the paper', 2),
    block(LONG_B, 2),
    block(LONG_C, 2),
    block('Running header text for the paper', 3),
    block('2 Methods', 3, true),
    block(LONG_A, 3), // repeated paragraph, later in the document
  ];
  // "Reader" layout: no running headers, the same text.
  const reader: AnchorBlock[] = [
    block('1 Introduction', 1, true),
    block(LONG_A, 1),
    block(LONG_B, 2),
    block(LONG_C, 2),
    block('2 Methods', 3, true),
    block(LONG_A, 3),
  ];

  it('maps an exact snippet to its block and offset in the other layout', () => {
    const anchor = anchorAt(pages, 4, 12, 0.1);
    const match = locateAnchor(anchor, reader);
    expect(match.kind).toBe('exact');
    expect(match.blockIndex).toBe(2);
    expect(match.offset).toBe(12);
    expect(match.screen).toBeCloseTo(0.1);
  });

  it('tells repeated text apart by page, then by document position', () => {
    const early = locateAnchor(anchorAt(pages, 2), reader);
    const late = locateAnchor(anchorAt(pages, 8), reader);
    expect(early.blockIndex).toBe(1);
    expect(late.blockIndex).toBe(5);
    // Without a page hint the ordinal still separates them.
    const { page: _p, ...noPage } = anchorAt(pages, 8);
    expect(locateAnchor(noPage, reader).blockIndex).toBe(5);
  });

  it('skips page furniture that only exists in one layout (alternate probe)', () => {
    const anchor = anchorAt(pages, 3); // running header of page 2: absent from Reader
    const match = locateAnchor(anchor, reader);
    expect(match.kind).toBe('alternate');
    expect(match.blockIndex).toBe(2);
    expect(match.pointIndex).toBe(1);
  });

  it('round trips Pages -> Reader -> Pages to the same block', () => {
    for (const index of [2, 4, 5, 8]) {
      const there = locateAnchor(anchorAt(pages, index, 5), reader);
      const back = locateAnchor(anchorAt(reader, there.blockIndex!, there.offset), pages);
      expect(pages[back.blockIndex!]?.text).toBe(pages[index]?.text);
      expect(back.blockIndex).toBe(index);
    }
  });

  it('falls back to a prefix when the text changed after the snippet start', () => {
    const edited: AnchorBlock[] = [block('Completely new heading', 1, true), block(`${LONG_A.slice(0, 30)} but reworded afterwards entirely.`, 1)];
    const match = locateAnchor(anchorAt(pages, 2), edited);
    expect(['prefix', 'fuzzy']).toContain(match.kind);
    expect(match.blockIndex).toBe(1);
  });

  it('falls back to the nearest preceding heading, then to the scroll fraction', () => {
    const anchor: ViewAnchor = {
      points: [{ snippet: squash('nothing like this anywhere in the document at all'), screen: 0 }],
      ordinal: 0.9,
      heading: squash('2 Methods'),
      fraction: 0.42,
    };
    const viaHeading = locateAnchor(anchor, reader);
    expect(viaHeading.kind).toBe('heading');
    expect(viaHeading.blockIndex).toBe(4);

    const { heading: _h, ...noHeading } = anchor;
    const viaFraction = locateAnchor(noHeading, reader);
    expect(viaFraction.kind).toBe('fraction');
    expect(viaFraction.blockIndex).toBeUndefined();
  });

  it('handles tiny blocks that start a block (headings, labels)', () => {
    const blocks = [block('Abstract', 1, true), block(LONG_A, 1)];
    const anchor: ViewAnchor = { points: [{ snippet: 'abstract', screen: 0 }], page: 1, ordinal: 0, fraction: 0 };
    const match = locateAnchor(anchor, blocks);
    expect(match.blockIndex).toBe(0);
  });
});

describe('URL anchor parameter', () => {
  it('encodes the first probe as readable squashed text and decodes it back', () => {
    const anchor = anchorAt([block(LONG_A, 4)], 0, 0);
    const encoded = encodeAnchorParam(anchor);
    expect(encoded).toBe(squash(LONG_A).slice(0, 32));
    const decoded = decodeAnchorParam(encoded, { page: 4, pos: 0.25 });
    expect(decoded?.page).toBe(4);
    expect(decoded?.fraction).toBe(0.25);
    expect(decoded?.points[0]?.snippet).toBe(encoded);
  });

  it('ignores missing or too-short values so old links (page/pos only) keep working', () => {
    expect(decodeAnchorParam(undefined, { pos: 0.3 })).toBeUndefined();
    expect(decodeAnchorParam('ab', {})).toBeUndefined();
    expect(encodeAnchorParam({ points: [{ snippet: 'ab', screen: 0 }], ordinal: 0, fraction: 0 })).toBeUndefined();
  });
});
