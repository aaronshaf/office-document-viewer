import { describe, expect, it } from 'vitest';
import { inferPageFigures } from '../src/figures.js';
import type { PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';

function span(id: string, text: string, xPt: number, yPt: number, widthPt?: number): PdfA11ySpanInput {
  return { id, text, xPt, yPt, fontSizePt: 10, widthPt: widthPt ?? text.length * 5.2 };
}

/** Frame drawn as border + fill (two concentric rounded boxes), like LaTeX tcolorbox / mdframed listings. */
function frame(x0: number, y0: number, x1: number, y1: number) {
  return [
    { kind: 'curve-bbox' as const, bbox: { x0, y0, x1, y1 }, filled: true },
    { kind: 'curve-bbox' as const, bbox: { x0: x0 + 1.4, y0: y0 + 1.4, x1: x1 - 1.4, y1: y1 - 1.4 }, filled: true },
  ];
}

const caption = (id: string, text: string, y: number) => ({
  text,
  bbox: { x0: 100, y0: y - 8.5, x1: 400, y1: y + 2 },
  spanIds: [id],
});

describe('figures — one-to-one caption linking and boxed listings', () => {
  // Two boxed listings, captions BELOW each box. Box 1 is tall (250pt): the old 260pt window dropped it,
  // so FIGURE 1 grabbed the box under it (box 2) and both figures described box 2.
  const grammar = ['<a> ::= x y z / one two', '<b> ::= first / second third', '<c> ::= alpha beta (gamma)'];
  const listing = ['$ORIGIN example.com. ; zone', '@ 3600 SOA ns1.example.com. ( 1 )', '    3600 ; Refresh', '    600 ; Retry'];
  const page: PdfA11yPageInput = {
    pageNumber: 3,
    widthPt: 612,
    heightPt: 792,
    graphics: [...frame(40, 55, 444, 305), ...frame(40, 352, 444, 456)],
    spans: [
      ...listing.map((t, i) => span(`l${i}`, t, 56 + (t.startsWith(' ') ? 15 : 0), 70 + i * 12)),
      span('c1', 'FIGURE 1 Example of a simple zone file', 100, 328, 240),
      ...grammar.map((t, i) => span(`g${i}`, t, 56, 370 + i * 11)),
      span('c2', 'FIGURE 2 ABNF grammar for items', 100, 480, 240),
    ],
  };
  const figs = inferPageFigures(page, [
    caption('c1', 'FIGURE 1 Example of a simple zone file', 328),
    caption('c2', 'FIGURE 2 ABNF grammar for items', 480),
  ]);

  it('gives each caption its own box (no shared figure body, no duplicate)', () => {
    expect(figs).toHaveLength(2);
    expect(figs[0]!.caption).toBe('FIGURE 1 Example of a simple zone file');
    expect(figs[1]!.caption).toBe('FIGURE 2 ABNF grammar for items');
    expect(figs[0]!.provenance.bbox.y0).toBeLessThan(60);
    expect(figs[0]!.provenance.bbox.y1).toBeLessThan(340);
    expect(figs[1]!.provenance.bbox.y0).toBeGreaterThan(340);
    expect(figs[0]!.alt).not.toBe(figs[1]!.alt);
    const t0 = (figs[0] as { textLines?: string[] }).textLines ?? [];
    const t1 = (figs[1] as { textLines?: string[] }).textLines ?? [];
    expect(t0.join('\n')).not.toContain('::=');
    expect(t1.join('\n')).not.toContain('ORIGIN');
  });

  it('emits boxed listings as preformatted lines (one per source line), not an inferred diagram', () => {
    for (const f of figs) {
      expect(f.figureKind).toBe('figure');
      expect(f.alt).not.toContain('Inferred diagram');
      expect(f.provenance.rule).toBe('caption-listing');
    }
    const t1 = (figs[1] as { textLines?: string[] }).textLines;
    expect(t1).toEqual(grammar);
    const t0 = (figs[0] as { textLines?: string[] }).textLines!;
    expect(t0).toHaveLength(4);
    expect(t0[2]).toMatch(/^ {2,}3600 ; Refresh$/);
  });

  it('consumes the listing text spans so the body does not repeat them', () => {
    expect(figs[1]!.provenance.spanIds).toEqual(expect.arrayContaining(['c2', 'g0', 'g1', 'g2']));
    expect(figs[1]!.provenance.spanIds).not.toContain('l0');
  });

  it('a caption above its box (table style) still links to the box below it', () => {
    const p: PdfA11yPageInput = {
      pageNumber: 1,
      widthPt: 612,
      heightPt: 792,
      graphics: frame(40, 120, 444, 220),
      spans: [
        span('cap', 'Figure 7. Rules', 100, 100, 100),
        ...grammar.map((t, i) => span(`g${i}`, t, 56, 140 + i * 12)),
      ],
    };
    const [f] = inferPageFigures(p, [caption('cap', 'Figure 7. Rules', 100)]);
    expect(f!.provenance.bbox.y1).toBeGreaterThan(215);
    expect((f as { textLines?: string[] }).textLines).toEqual(grammar);
  });

  it('keeps real diagrams (several small node boxes) as inferred diagrams with one node per entry', () => {
    const p: PdfA11yPageInput = {
      pageNumber: 1,
      widthPt: 612,
      heightPt: 792,
      graphics: [
        { kind: 'curve-bbox', bbox: { x0: 60, y0: 100, x1: 160, y1: 130 } },
        { kind: 'curve-bbox', bbox: { x0: 220, y0: 100, x1: 320, y1: 130 } },
      ],
      spans: [span('a', 'Parser', 80, 120, 40), span('b', 'Lexer', 245, 120, 30), span('cap', 'Figure 1. Pipeline', 60, 160, 90)],
    };
    const [f] = inferPageFigures(p, [caption('cap', 'Figure 1. Pipeline', 160)]);
    expect(f!.figureKind).toBe('diagram');
    expect((f as { nodes?: string[] }).nodes).toEqual(['Parser', 'Lexer']);
  });

  it('a lone caption with no graphic nearby is not given a graphic claimed by a closer caption', () => {
    const p: PdfA11yPageInput = {
      pageNumber: 1,
      widthPt: 612,
      heightPt: 792,
      graphics: frame(40, 100, 444, 200),
      spans: [
        ...grammar.map((t, i) => span(`g${i}`, t, 56, 120 + i * 12)),
        span('c1', 'Figure 1. Near', 100, 220, 80),
        span('c2', 'Figure 2. Far', 100, 270, 80),
      ],
    };
    const out = inferPageFigures(p, [caption('c1', 'Figure 1. Near', 220), caption('c2', 'Figure 2. Far', 270)]);
    expect(out[0]!.provenance.bbox.y0).toBeLessThan(105);
    expect(out[1]!.provenance.bbox.y0).toBeGreaterThan(250);
  });
});
