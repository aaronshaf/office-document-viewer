import { describe, expect, it } from 'vitest';
import { inferPdfAccessibility } from '../src/index.js';
import { detectTablesOnPage } from '../src/tables.js';
import type { PdfA11yPageInput, PdfA11ySpanInput } from '../src/types.js';

/**
 * Regression: pdfjs-tracemonkey p.4 (reflow mode). Two-column body text whose paragraphs have
 * first-line indents (x = 54 / 66 and 318 / 330) used to be read as a 4-column aligned "table"
 * (the 2-column prose guards only fired for exactly two anchors), and the page's blocks were then
 * globally y-sorted, interleaving the left and right columns paragraph by paragraph.
 */

function span(id: string, text: string, xPt: number, yPt: number, widthPt: number): PdfA11ySpanInput {
  return { id, text, xPt, yPt, fontSizePt: 9, widthPt };
}

const LEFT = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima';
const RIGHT = 'november oscar papa quebec romeo sierra tango uniform victor whiskey xray';

/** Paragraphs of `linesPerPara` lines; first line of each is indented 12 pt. */
function column(prefix: string, text: string, x0: number, paragraphs: number, linesPerPara: number, yStart: number) {
  const spans: PdfA11ySpanInput[] = [];
  let y = yStart;
  for (let p = 0; p < paragraphs; p++) {
    for (let l = 0; l < linesPerPara; l++) {
      const indent = l === 0 ? 12 : 0;
      const body = `${prefix}${p}.${l} ${text}`;
      spans.push(span(`${prefix}-${p}-${l}`, body, x0 + indent, y, 239 - indent));
      y += 10;
    }
  }
  return spans;
}

function twoColumnPage(extra: PdfA11ySpanInput[] = [], images: PdfA11yPageInput['images'] = []): PdfA11yPageInput {
  return {
    pageNumber: 1,
    widthPt: 612,
    heightPt: 792,
    spans: [
      ...column('L', LEFT, 54, 5, 5, 100),
      ...column('R', RIGHT, 318, 5, 5, 100),
      ...extra,
    ],
    ...(images !== undefined && images.length > 0 ? { images } : {}),
  };
}

describe('two-column prose with paragraph indents', () => {
  it('is not detected as a table (tall run, as on tracemonkey p.4)', () => {
    const tall: PdfA11yPageInput = {
      pageNumber: 1,
      widthPt: 612,
      heightPt: 792,
      spans: [...column('L', LEFT, 54, 4, 10, 330), ...column('R', RIGHT, 318, 4, 10, 330)],
    };
    expect(detectTablesOnPage(tall, 9).tables).toHaveLength(0);
    expect(detectTablesOnPage(twoColumnPage(), 9).tables).toHaveLength(0);
  });

  it('keeps blocks in column-major reading order (no left/right interleave)', () => {
    const doc = inferPdfAccessibility({ pages: [twoColumnPage()] });
    const page = doc.pages[0]!;
    expect(page.multiColumn).toBe(true);
    expect(page.blocks.every((b) => b.kind === 'paragraph')).toBe(true);
    const tags = page.blocks.map((b) => (b.kind === 'paragraph' ? b.text.slice(0, 1) : '?'));
    expect(tags.join('')).toBe('LLLLLRRRRR');
  });

  it('places a right-column figure among the right-column paragraphs, not between the columns', () => {
    const page = twoColumnPage([], [{ id: 'img1', bbox: { x0: 330, y0: 190, x1: 500, y1: 230 } }]);
    // Carve the image out of the right column text so paragraphs flow around it.
    const trimmed: PdfA11yPageInput = {
      ...page,
      spans: page.spans.filter((s) => !(s.id.startsWith('R-') && s.yPt >= 188 && s.yPt <= 232)),
    };
    const doc = inferPdfAccessibility({ pages: [trimmed] });
    const kinds = doc.pages[0]!.blocks.map((b) => (b.kind === 'figure' ? 'F' : b.kind === 'paragraph' ? b.text.slice(0, 1) : '?'));
    const joined = kinds.join('');
    const fig = joined.indexOf('F');
    expect(fig).toBeGreaterThan(-1);
    // All left-column paragraphs precede every right-column block, figure included.
    expect(joined.lastIndexOf('L')).toBeLessThan(joined.indexOf('R'));
    expect(fig).toBeGreaterThan(joined.lastIndexOf('L'));
  });
});
