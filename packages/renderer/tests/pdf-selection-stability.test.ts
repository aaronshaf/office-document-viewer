import { describe, expect, it } from 'vitest';
import type { PdfDocumentIR, PdfTextSpan } from '@office-document-viewer/core';
import {
  orderPdfSpansForSelection,
  renderPdfDocumentToHtml,
  resolveSentinelPlacement,
} from '../src/index.js';
import {
  inferSpanColumns,
  isForwardInReadingOrder,
  resolveBoundaryFocus,
} from '../src/pdfSelectionStability.js';

function span(
  text: string,
  xPt: number,
  yPt: number,
  fontSizePt = 10,
  widthPt?: number,
): PdfTextSpan {
  return {
    text,
    xPt,
    yPt,
    fontSizePt,
    ...(widthPt !== undefined ? { widthPt } : {}),
  };
}

describe('PDF reading order & multi-line selection stability', () => {
  it('keeps superscript affiliation numbers on the same visual line as authors', () => {
    const spans: PdfTextSpan[] = [
      span('Alice Author', 72, 200, 14, 90),
      span('1', 162, 194, 9.5, 6),
      span('|', 175, 200, 14, 5),
      span('Bob Coauthor', 188, 200, 14, 92),
      span('2', 280, 194, 9.5, 6),
    ];

    const ordered = orderPdfSpansForSelection(spans, 612);
    expect(ordered.map((o) => o.span.text)).toEqual([
      'Alice Author',
      '1',
      '|',
      'Bob Coauthor',
      '2',
    ]);
    // All five runs stay on a single line (no false 2-column split caused by raised superscripts).
    expect(new Set(ordered.map((o) => o.colIndex)).size).toBe(1);
    expect(new Set(ordered.map((o) => o.paraIndex)).size).toBe(1);
  });

  it('keeps 1.65x-spaced prose lines in one paragraph and splits on indent', () => {
    const spans: PdfTextSpan[] = [
      span('First line of a wider-leading abstract paragraph.', 250, 200, 9, 260),
      span('Second line at 1.66x leading stays in same paragraph.', 250, 215, 9, 260),
      span('Third line also belongs to the first paragraph.', 250, 230, 9, 240),
      span('Indented second paragraph starts cleanly here.', 268, 245, 9, 242),
      span('Continuation of the second paragraph.', 250, 260, 9, 210),
    ];

    const ordered = orderPdfSpansForSelection(spans, 612);
    expect(ordered.map((o) => o.paraIndex)).toEqual([0, 0, 0, 1, 1]);
    expect(ordered.map((o) => o.lineIndex)).toEqual([0, 1, 2, 0, 1]);
  });

  it('emits the end-of-content sentinel before rotated margin layers', () => {
    const doc: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      pdfVersion: '1.7',
      metadata: {},
      fonts: [],
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          rotation: 0,
          textSpans: [
            span('Body line 1', 72, 100, 10, 80),
            { text: 'Watermark', xPt: 20, yPt: 400, fontSizePt: 14, rotationDeg: -90 },
          ],
          paths: [],
          images: [],
          annotations: [],
          blocks: [],
        },
      ],
      outlines: [],
      ocgs: [],
      assets: new Map(),
      warnings: [],
    };

    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet' }, new Map());
    const sentinelIdx = html.indexOf('class="odv-pdf-end-of-content"');
    const rotatedIdx = html.indexOf('class="odv-pdf-rotated-layer"');
    expect(sentinelIdx).toBeGreaterThan(-1);
    expect(rotatedIdx).toBeGreaterThan(sentinelIdx);
  });

  it('places the sentinel cleanly in inter-line gaps, right margins, and gutters without col-0 shadowing', () => {
    const makeEl = (id: string) => ({ id }) as unknown as HTMLElement;
    const title = makeEl('title');
    const left1 = makeEl('left1');
    const left2 = makeEl('left2');
    const right1 = makeEl('right1');
    const right2 = makeEl('right2');
    const right3Short = makeEl('right3Short');

    const boxes = [
      // Full-width title shares col 0 (must NOT shadow col 1 in the two-column band below).
      { el: title, col: 0, left: 100, right: 600, top: 40, bottom: 70 },
      // Left sidebar column (col 0)
      { el: left1, col: 0, left: 100, right: 260, top: 120, bottom: 138 },
      { el: left2, col: 0, left: 100, right: 250, top: 146, bottom: 164 },
      // Right abstract column (col 1)
      { el: right1, col: 1, left: 320, right: 600, top: 120, bottom: 138 },
      { el: right2, col: 1, left: 320, right: 600, top: 146, bottom: 164 },
      { el: right3Short, col: 1, left: 320, right: 440, top: 172, bottom: 190 },
    ];

    // 1. Inter-line gap between right1 & right2 while dragging forward in col 1 -> stays after right1!
    expect(resolveSentinelPlacement(boxes, 420, 142, 1, true)).toEqual({
      target: right1,
      position: 'after',
    });

    // 2. Inter-line gap between right1 & right2 while dragging upward in col 1 -> stays before right2!
    expect(resolveSentinelPlacement(boxes, 420, 142, 1, false)).toEqual({
      target: right2,
      position: 'before',
    });

    // 3. Empty whitespace to the right of short line right3Short -> stays after right3Short!
    expect(resolveSentinelPlacement(boxes, 560, 180, 1, true)).toEqual({
      target: right3Short,
      position: 'after',
    });

    // 4. Column gutter slightly left of col 1 -> stays before right2 (never grabs left sidebar)!
    expect(resolveSentinelPlacement(boxes, 305, 155, 1, true)).toEqual({
      target: right2,
      position: 'before',
    });
  });

  it('infers columns from reading-order jumps when data-pdf-col is 0 and never yanks into column 2 on upward whitespace drag', () => {
    const makeEl = (id: string) => ({ id }) as unknown as HTMLElement;
    const speedups = makeEl('speedups');
    const follows = makeEl('follows');
    const col1Bottom = makeEl('col1Bottom');
    const col2Top = makeEl('col2Top');
    const col2AtGap = makeEl('col2AtGap');

    // Simulates TraceMonkey page 2 where page.spanOrder emitted data-pdf-col="0" on all spans:
    // Column 1 (x=54..285), then upward Y-jump to Column 2 (x=315..540).
    const rawBoxes = [
      { el: speedups, col: 0, left: 67, right: 185, top: 615, bottom: 625 },
      { el: follows, col: 0, left: 66, right: 285, top: 634, bottom: 644 },
      { el: col1Bottom, col: 0, left: 54, right: 285, top: 710, bottom: 720 },
      { el: col2Top, col: 0, left: 315, right: 540, top: 550, bottom: 560 },
      // Column 2 line sits right at the vertical paragraph gap above "follows" (y=626..636)
      { el: col2AtGap, col: 0, left: 315, right: 540, top: 626, bottom: 636 },
    ];

    const boxes = inferSpanColumns(rawBoxes);
    expect(boxes.map((b) => b.col)).toEqual([0, 0, 0, 1, 1]);

    // Dragging upward from col 0 into empty whitespace right above "follows" (x=240, y=629):
    // must stay anchored to col 0 (before "follows"), NEVER yanking into col2AtGap!
    expect(resolveSentinelPlacement(boxes, 240, 629, 0, false)).toEqual({
      target: follows,
      position: 'before',
    });

    // Moving slightly higher to the empty whitespace right of short line "speedups" (x=240, y=620):
    // must stay after "speedups" in col 0, NEVER grabbing col 2!
    expect(resolveSentinelPlacement(boxes, 240, 620, 0, false)).toEqual({
      target: speedups,
      position: 'after',
    });
  });

  it('uses DOM column order before vertical position for reading-order drag direction', () => {
    // Dragging from Column 0 bottom (y=650) into Column 1 top (y=120) is FORWARD in reading order.
    expect(isForwardInReadingOrder(0, 1, 650, 120)).toBe(true);
    // Dragging from Column 1 top (y=120) back into Column 0 bottom (y=650) is BACKWARD.
    expect(isForwardInReadingOrder(1, 0, 120, 650)).toBe(false);
    // Same column falls back to vertical comparison.
    expect(isForwardInReadingOrder(0, 0, 400, 350)).toBe(false);
    expect(isForwardInReadingOrder(0, 0, 400, 450)).toBe(true);
  });

  it('keeps mixed-height sibling spans on the same visual row without snapping across the line', () => {
    const makeEl = (id: string) => ({ id }) as unknown as HTMLElement;
    const word1 = makeEl('word1');
    const italicWord2 = makeEl('italicWord2');
    const word3 = makeEl('word3');

    // italicWord2 has a 1.5px taller box than word1/word3; pointer at y=100.5 is inside
    // italicWord2's top..bottom and within 2px of word1/word3, in the gap between word1 and italicWord2.
    const boxes = [
      { el: word1, col: 0, left: 50, right: 110, top: 101.5, bottom: 112 },
      { el: italicWord2, col: 0, left: 118, right: 180, top: 100, bottom: 113 },
      { el: word3, col: 0, left: 188, right: 250, top: 101.5, bottom: 112 },
    ];

    expect(resolveSentinelPlacement(boxes, 114, 100.5, 0, false)).toEqual({
      target: word1,
      position: 'after',
    });
  });

  it('stays locked to activeCol across taller 30px paragraph gaps without leaking to column 2', () => {
    const makeEl = (id: string) => ({ id }) as unknown as HTMLElement;
    const para1End = makeEl('para1End');
    const para2Start = makeEl('para2Start');
    const col2Line = makeEl('col2Line');

    // 30px vertical gap between para1End (bottom=300) and para2Start (top=330) in col 0.
    const boxes = [
      { el: para1End, col: 0, left: 54, right: 200, top: 288, bottom: 300 },
      { el: para2Start, col: 0, left: 54, right: 285, top: 330, bottom: 342 },
      { el: col2Line, col: 1, left: 315, right: 540, top: 310, bottom: 322 },
    ];

    // Pointer in the middle of the 30px gap (x=240, y=315) while dragging upward from col 0:
    expect(resolveSentinelPlacement(boxes, 240, 315, 0, false)).toEqual({
      target: para2Start,
      position: 'before',
    });
    // Pointer dragging far left into the grey margin (x=-180, y=335) stays clamped before para2Start:
    expect(resolveSentinelPlacement(boxes, -180, 335, 0, false)).toEqual({
      target: para2Start,
      position: 'before',
    });
  });

  it('does not merge adjacent tightly-leaded rows whose padded boxes overlap vertically', () => {
    const makeEl = (id: string) => ({ id }) as unknown as HTMLElement;
    const row1The = makeEl('row1-the');
    const row1Call = makeEl('row1-call');
    const row2Tree = makeEl('row2-tree');
    const row2The = makeEl('row2-the');

    // Mirrors pdfjs-tracemonkey.pdf page 2: 16.8px padded span boxes on 13.2px leading
    // overlap vertically by 3.6px (row1 bottom=260.2, row2 top=256.6).
    const boxes = [
      { el: row1The, col: 0, left: 296.0, right: 311.6, top: 243.4, bottom: 260.2 },
      { el: row1Call, col: 0, left: 315.7, right: 334.0, top: 243.4, bottom: 260.2 },
      { el: row2Tree, col: 0, left: 296.0, right: 310.0, top: 256.6, bottom: 273.4 },
      { el: row2The, col: 0, left: 311.0, right: 325.0, top: 256.6, bottom: 273.4 },
    ];

    // Pointer in the 4px inter-word gap between "the" and "call" on row 1 (y=251.8, x=313.5):
    // must stay after row1The and NEVER jump down to row2The.
    expect(resolveSentinelPlacement(boxes, 313.5, 251.8, 0, true)).toEqual({
      target: row1The,
      position: 'after',
    });
    // Pointer in the vertical overlap band at y=258.5 (closer to row1 center 251.8 vs row2 center 265.0):
    // still picks the single closest row (row1, |251.8-258.5|=6.7 > |265.0-258.5|=6.5 -> row2).
    expect(resolveSentinelPlacement(boxes, 310.5, 265.0, 0, true)).toEqual({
      target: row2Tree,
      position: 'after',
    });
  });

  it('resolves exact edge text nodes for before/after boundary focus clamping', () => {
    const textA = { nodeValue: 'Hello ' } as unknown as Text;
    const textB = { nodeValue: 'world' } as unknown as Text;
    const makeSpan = (texts: Text[]): HTMLElement => {
      let i = 0;
      return {
        ownerDocument: {
          createTreeWalker: () => ({
            nextNode: () => (i < texts.length ? texts[i++]! : null),
          }),
        },
      } as unknown as HTMLElement;
    };

    expect(resolveBoundaryFocus(makeSpan([textA, textB]), 'before')).toEqual({
      node: textA,
      offset: 0,
    });
    expect(resolveBoundaryFocus(makeSpan([textA, textB]), 'after')).toEqual({
      node: textB,
      offset: 5,
    });
  });
});
