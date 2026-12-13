import { describe, expect, it } from 'vitest';
import type { ParagraphBlock, TableBlock, TableRow } from '@office-document-viewer/core';
import {
  createDomMeasureAdapter,
  createHeuristicMeasureAdapter,
  pxToPt,
  type DomMeasureDocument,
  type DomMeasureElement,
  type DomMeasureNode,
  type DomMeasureRange,
  type DomMeasureRect,
  type DomMeasureStyle,
} from '../src/index.js';

interface FakeElement extends DomMeasureElement {
  readonly tagName: string;
  readonly children: DomMeasureNode[];
  readonly attributes: Record<string, string>;
  parent: FakeElement | null;
  rectHeightPx: number;
}

function createEmptyStyle(): DomMeasureStyle {
  return {
    position: '',
    left: '',
    top: '',
    visibility: '',
    pointerEvents: '',
    boxSizing: '',
    display: '',
    width: '',
    height: '',
    margin: '',
    marginLeft: '',
    marginRight: '',
    padding: '',
    paddingTop: '',
    paddingRight: '',
    paddingBottom: '',
    paddingLeft: '',
    fontFamily: '',
    fontSize: '',
    fontWeight: '',
    fontStyle: '',
    textDecoration: '',
    textTransform: '',
    textAlign: '',
    textIndent: '',
    lineHeight: '',
    verticalAlign: '',
    direction: '',
    borderCollapse: '',
    tableLayout: '',
    overflowWrap: '',
    whiteSpace: '',
  };
}

function createFakeHost(options: {
  heightByTag?: Record<string, number>;
  lineRects?: readonly DomMeasureRect[];
  withBody?: boolean;
  withRange?: boolean;
} = {}): { doc: DomMeasureDocument; body: FakeElement | null } {
  const heightByTag = options.heightByTag ?? {};

  const makeElement = (tagName: string): FakeElement => {
    const el: FakeElement = {
      tagName: tagName.toLowerCase(),
      style: createEmptyStyle(),
      children: [],
      attributes: {},
      parent: null,
      rectHeightPx: heightByTag[tagName.toLowerCase()] ?? 0,
      get textContent(): string {
        return el.children.map((c) => c.textContent ?? '').join('');
      },
      set textContent(value: string | null) {
        el.children.length = 0;
        if (value !== null && value.length > 0) {
          el.children.push({ textContent: value });
        }
      },
      appendChild(node: DomMeasureNode) {
        if ('parent' in node) {
          (node as FakeElement).parent = el;
        }
        el.children.push(node);
        return node;
      },
      remove() {
        if (el.parent !== null) {
          const idx = el.parent.children.indexOf(el);
          if (idx >= 0) el.parent.children.splice(idx, 1);
          el.parent = null;
        }
      },
      removeChild(node: DomMeasureNode) {
        const idx = el.children.indexOf(node);
        if (idx >= 0) el.children.splice(idx, 1);
        return node;
      },
      setAttribute(name: string, value: string) {
        el.attributes[name] = value;
      },
      getBoundingClientRect(): DomMeasureRect {
        return { top: 0, bottom: el.rectHeightPx, height: el.rectHeightPx };
      },
    };
    return el;
  };

  const body = options.withBody === false ? null : makeElement('body');

  const doc: DomMeasureDocument = {
    body,
    createElement: (tagName: string) => makeElement(tagName),
    createTextNode: (data: string) => ({ textContent: data }),
    ...(options.withRange === false
      ? {}
      : {
          createRange(): DomMeasureRange {
            return {
              selectNodeContents() {},
              getClientRects: () => options.lineRects ?? [],
            };
          },
        }),
  };

  return { doc, body };
}

const samplePara = (text = 'Hello world'): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children: [{ kind: 'text', text, style: {} }],
});

describe('createDomMeasureAdapter', () => {
  it('mounts a single offscreen aria-hidden sandbox, reuses it, and removes it on dispose', () => {
    const { doc, body } = createFakeHost({ heightByTag: { p: 32 } });
    const adapter = createDomMeasureAdapter(doc);

    expect(body!.children).toHaveLength(0);
    expect(adapter.measureBlockHeightPt(samplePara(), 400)).toBe(pxToPt(32));
    expect(body!.children).toHaveLength(1);

    const sandbox = body!.children[0] as FakeElement;
    expect(sandbox.attributes['aria-hidden']).toBe('true');
    expect(sandbox.style.position).toBe('fixed');
    expect(sandbox.style.left).toBe('-99999px');
    expect(sandbox.style.top).toBe('0');
    expect(sandbox.style.visibility).toBe('hidden');
    expect(sandbox.style.pointerEvents).toBe('none');
    expect(sandbox.children).toHaveLength(0);

    // Second measurement reuses the same sandbox.
    expect(adapter.measureBlockHeightPt(samplePara('Second'), 300)).toBe(pxToPt(32));
    expect(body!.children).toHaveLength(1);
    expect(body!.children[0]).toBe(sandbox);

    // dispose() removes sandbox and is idempotent.
    adapter.dispose();
    adapter.dispose();
    expect(body!.children).toHaveLength(0);

    // Post-dispose measurements fall back to heuristic without recreating sandbox.
    const heuristic = createHeuristicMeasureAdapter();
    expect(adapter.measureBlockHeightPt(samplePara(), 400)).toBe(
      heuristic.measureBlockHeightPt(samplePara(), 400),
    );
    expect(body!.children).toHaveLength(0);
  });

  it('converts CSS px to typographic pt (72/96) for paragraphs, tables, and page breaks', () => {
    const { doc } = createFakeHost({ heightByTag: { p: 48, table: 96, tr: 24 } });
    const adapter = createDomMeasureAdapter(doc);

    expect(adapter.measureBlockHeightPt({ kind: 'pageBreak' }, 400)).toBe(0);
    expect(adapter.measureBlockHeightPt(samplePara(), 400)).toBe(36);

    const table: TableBlock = {
      kind: 'table',
      columnWidthsPt: [100, 200],
      rows: [
        {
          isHeader: false,
          cantSplit: false,
          cells: [
            { colSpan: 1, rowSpan: 1, blocks: [samplePara('A')] },
            { colSpan: 1, rowSpan: 1, blocks: [samplePara('B')] },
          ],
        },
      ],
    };
    expect(adapter.measureBlockHeightPt(table, 400)).toBe(72);

    const row: TableRow = table.rows[0]!;
    expect(adapter.measureTableRowHeightPt(row, [100, 200])).toBe(18);

    adapter.dispose();
  });

  it('groups Range.getClientRects() by vertical line tolerance and converts to pt', () => {
    const lineRects: DomMeasureRect[] = [
      // Zero-height noise rect (should be ignored)
      { top: 0, bottom: 0, height: 0 },
      // Line 1: two spans with slight baseline/superscript offset (top 10 and 11.5)
      { top: 10, bottom: 26, height: 16 },
      { top: 11.5, bottom: 25.5, height: 14 },
      // Line 2: distinct line starting at top 30
      { top: 30, bottom: 50, height: 20 },
      // Line 3: distinct line starting at top 54
      { top: 54, bottom: 70, height: 16 },
    ];
    const { doc } = createFakeHost({ lineRects });
    const adapter = createDomMeasureAdapter(doc, { lineTolerancePx: 2 });

    const heights = adapter.measureParagraphLineHeightsPt(samplePara('Multi-line'), 200);
    expect(heights).toEqual([pxToPt(16), pxToPt(20), pxToPt(16)]);

    adapter.dispose();
  });

  it('falls back cleanly to heuristic when host measures 0 or lacks body/createRange', () => {
    const heuristic = createHeuristicMeasureAdapter();
    const para = samplePara('Fallback paragraph text');
    const row: TableRow = {
      isHeader: false,
      cantSplit: false,
      cells: [{ colSpan: 1, rowSpan: 1, blocks: [para] }],
    };

    // Non-visual host returning 0 heights and empty rects
    const zeroHost = createFakeHost();
    const zeroAdapter = createDomMeasureAdapter(zeroHost.doc);
    expect(zeroAdapter.measureBlockHeightPt(para, 400)).toBe(
      heuristic.measureBlockHeightPt(para, 400),
    );
    expect(zeroAdapter.measureParagraphLineHeightsPt(para, 400)).toEqual(
      heuristic.measureParagraphLineHeightsPt(para, 400),
    );
    expect(zeroAdapter.measureTableRowHeightPt(row, [200])).toBe(
      heuristic.measureTableRowHeightPt(row, [200]),
    );
    zeroAdapter.dispose();

    // Host without body or createRange
    const headlessHost = createFakeHost({ withBody: false, withRange: false });
    const headlessAdapter = createDomMeasureAdapter(headlessHost.doc);
    expect(headlessAdapter.measureBlockHeightPt(para, 400)).toBe(
      heuristic.measureBlockHeightPt(para, 400),
    );
    expect(headlessAdapter.measureParagraphLineHeightsPt(para, 400)).toEqual(
      heuristic.measureParagraphLineHeightsPt(para, 400),
    );
    headlessAdapter.dispose();
  });
});
