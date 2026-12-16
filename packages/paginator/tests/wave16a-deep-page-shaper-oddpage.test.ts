/**
 * Wave 16 Track 16A — deep-page wrap splits, oddPage screen/duplex parity, wasm-shaper hook.
 *
 * Spec anchors:
 * - Wrap-accurate paragraph splits (plain-text offsets from the heuristic line breaker)
 *   instead of a proportional character guess, so mid-book pages do not drift.
 * - ECMA-376 Part 1 §17.6.22 / §17.18.77 `w:type="oddPage"|"evenPage"`: print/duplex inserts
 *   blank verso sheets by default; screen mode (`insertDuplexBlankPages: false`) skips the
 *   physical sheet while keeping logical PAGE numbers.
 * - ODF 1.3 `fo:margin-*`: adjacent paragraph margins add unless `style:contextual-spacing`.
 * - Optional lazy HarfBuzz/RustyBuzz advances via `createHeuristicMeasureAdapter({ shaper })`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseDocument,
  type FlowDocumentIR,
  type PageSetup,
  type ParagraphBlock,
  type RunStyle,
} from '@office-document-viewer/core';
import {
  adjacentParagraphSpacingReductionPt,
  createHeuristicMeasureAdapter,
  paginateDocument,
  setShaperMeasureHook,
  splitParagraphAtPlainOffset,
  type HeuristicShaper,
} from '../src/index.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const PUBLIC_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');
const ACADEMIC = resolve(ROOT, 'tools/validation/corpus/academic');

const setup = (heightPt = 172, extra: Partial<PageSetup> = {}): PageSetup => ({
  widthPt: 612,
  heightPt,
  orientation: 'portrait',
  marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
  headerDistancePt: 18,
  footerDistancePt: 18,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
  ...extra,
});

const para = (
  text: string,
  opts: {
    style?: ParagraphBlock['style'];
    pagination?: ParagraphBlock['pagination'];
    fontFamily?: string;
    fontSizePt?: number;
  } = {},
): ParagraphBlock => ({
  kind: 'paragraph',
  style: opts.style ?? {},
  pagination: opts.pagination ?? {},
  children:
    text.length === 0
      ? []
      : [
          {
            kind: 'text',
            text,
            style: {
              ...(opts.fontFamily !== undefined ? { fontFamily: opts.fontFamily } : {}),
              ...(opts.fontSizePt !== undefined ? { fontSizePt: opts.fontSizePt } : {}),
            },
          },
        ],
});

const docOf = (
  sections: FlowDocumentIR['sections'],
  format: FlowDocumentIR['format'] = 'docx',
): FlowDocumentIR => ({
  kind: 'flow',
  format,
  metadata: {},
  fonts: [],
  detectedScripts: [],
  assets: {},
  diagnostics: [],
  footnotes: {},
  sections,
});

function loadFlow(name: string, dir = PUBLIC_DOCS): FlowDocumentIR | null {
  const path = resolve(dir, name);
  if (!existsSync(path)) {
    const fallback = resolve(dir === PUBLIC_DOCS ? ACADEMIC : PUBLIC_DOCS, name);
    if (!existsSync(fallback)) return null;
    const ir = parseDocument(new Uint8Array(readFileSync(fallback)));
    return ir.kind === 'flow' ? ir : null;
  }
  const ir = parseDocument(new Uint8Array(readFileSync(path)));
  return ir.kind === 'flow' ? ir : null;
}

afterEach(() => {
  setShaperMeasureHook(null);
});

function paginatePublic(name: string) {
  const ir = loadFlow(name) ?? loadFlow(name, ACADEMIC);
  if (ir === null) return null;
  return paginateDocument(ir, createHeuristicMeasureAdapter());
}

function mockShaper(opts: {
  advance?: (text: string, fontSizePt: number) => number;
  failRegister?: boolean;
  failMeasure?: boolean;
}): HeuristicShaper & { unregisterCalls: number[] } {
  const unregisterCalls: number[] = [];
  return {
    unregisterCalls,
    registerFont(bytes) {
      if (opts.failRegister === true || bytes.byteLength === 0) throw new Error('bad font');
      return 7;
    },
    unregisterFont(fontId) {
      unregisterCalls.push(fontId);
    },
    measureTextPt(_fontId, fontSizePt, text) {
      if (opts.failMeasure === true) throw new Error('shape failed');
      return opts.advance?.(text, fontSizePt) ?? text.length * fontSizePt * 2;
    },
    shapeText(_fontId, fontSizePt, text) {
      if (opts.failMeasure === true) throw new Error('shape failed');
      const totalAdvancePt = opts.advance?.(text, fontSizePt) ?? text.length * fontSizePt * 2;
      return { totalAdvancePt };
    },
  };
}

describe('Wave 16A wrap-accurate paragraph splits (deep-page drift)', () => {
  const m = createHeuristicMeasureAdapter();

  it('records wrap offsets at real line starts, not a proportional character guess', () => {
    const sample =
      'The theoretical framework demonstrates consistent empirical convergence across domains of natural law.';
    const p = para(sample, { fontFamily: 'Times New Roman', fontSizePt: 12 });
    const width = 160;
    const heights = m.measureParagraphLineHeightsPt(p, width);
    expect(heights.length).toBeGreaterThan(2);
    const offsets = m.measureParagraphWrapOffsets!(p, width);
    expect(offsets.length).toBe(heights.length + 1);
    expect(offsets[0]).toBe(0);
    expect(offsets[offsets.length - 1]).toBe(sample.length);
    for (let i = 1; i < offsets.length; i++) {
      expect(offsets[i]!).toBeGreaterThan(offsets[i - 1]!);
    }
    const cut = splitParagraphAtPlainOffset(p, offsets[1]!);
    expect(cut).not.toBeNull();
    const headText = cut![0].children[0]!.kind === 'text' ? cut[0].children[0].text : '';
    expect(headText.length).toBe(offsets[1]);
  });

  it('splits at the measured wrap offset so the head is a prefix of the source', () => {
    const sample = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu';
    const p = para(sample, { fontFamily: 'Times New Roman', fontSizePt: 12 });
    const width = 140;
    const offsets = m.measureParagraphWrapOffsets!(p, width);
    expect(offsets.length).toBeGreaterThan(3);
    const parts = splitParagraphAtPlainOffset(p, offsets[1]!);
    expect(parts).not.toBeNull();
    const [head, tail] = parts!;
    const headText = head.children[0]!.kind === 'text' ? head.children[0].text : '';
    const tailText = tail.children[0]!.kind === 'text' ? tail.children[0].text : '';
    expect(headText + tailText).toBe(sample);
    expect(head.style.spaceAfterPt).toBeUndefined();
    expect(tail.style.spaceBeforePt).toBeUndefined();
  });

  it('returns null for a cut that would empty either half', () => {
    const p = para('ab');
    expect(splitParagraphAtPlainOffset(p, 0)).toBeNull();
    expect(splitParagraphAtPlainOffset(p, 2)).toBeNull();
  });
});

describe('Wave 16A adjacent paragraph margin collapsing', () => {
  it('collapses adjacent spaceAfter/spaceBefore to max for both DOCX and ODT (matching CSS & contextual sections)', () => {
    const a = para('AAAA', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceAfterPt: 40 },
    });
    const b = para('BBBB', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 40 },
    });
    expect(adjacentParagraphSpacingReductionPt(a, b, 'docx')).toBe(40);
    expect(adjacentParagraphSpacingReductionPt(a, b, 'odt')).toBe(40);
    expect(adjacentParagraphSpacingReductionPt(a, b)).toBe(40);
  });
});

describe('Wave 16A oddPage duplex vs screen logical numbering (§17.6.22)', () => {
  const m = createHeuristicMeasureAdapter();

  it('default print/duplex still inserts a blank verso after a one-page prior section', () => {
    const r = paginateDocument(
      docOf([
        { id: 's1', pageSetup: setup(), blocks: [para('a')] },
        { id: 's2', pageSetup: setup(172, { sectionType: 'oddPage' }), blocks: [para('b')] },
      ]),
      m,
    );
    expect(r.pages).toHaveLength(3);
    expect(r.pages.map((p) => [p.pageNumber, p.blocks.length])).toEqual([
      [1, 1],
      [2, 0],
      [3, 1],
    ]);
    expect(r.contentPageCount).toBe(2);
  });

  it('insertDuplexBlankPages: false skips the physical verso but keeps odd logical PAGE numbers', () => {
    const r = paginateDocument(
      docOf([
        { id: 's1', pageSetup: setup(), blocks: [para('a')] },
        { id: 's2', pageSetup: setup(172, { sectionType: 'oddPage' }), blocks: [para('b')] },
      ]),
      m,
      { insertDuplexBlankPages: false },
    );
    expect(r.pages).toHaveLength(2);
    expect(r.pages.map((p) => [p.pageNumber, p.blocks.length])).toEqual([
      [1, 1],
      [3, 1],
    ]);
    expect(r.contentPageCount).toBe(2);
    expect(r.pages.every((p) => p.blocks.length > 0)).toBe(true);
  });

  it('evenPage screen mode skips an odd logical number without a blank sheet', () => {
    const r = paginateDocument(
      docOf([
        {
          id: 's1',
          pageSetup: setup(),
          blocks: Array.from({ length: 6 }, (_, i) =>
            para(`p${i}`, { style: { lineHeightRule: 'exact', lineHeightPt: 20 } }),
          ),
        },
        { id: 's2', pageSetup: setup(172, { sectionType: 'evenPage' }), blocks: [para('b')] },
      ]),
      m,
      { insertDuplexBlankPages: false },
    );
    const start = r.pages.find((p) =>
      p.blocks.some((b) => b.kind === 'paragraph' && b.children[0]?.kind === 'text' && b.children[0].text === 'b'),
    );
    expect(start?.pageNumber).toBe(4);
    expect(r.pages.every((p) => p.blocks.length > 0)).toBe(true);
  });
});

describe('Wave 16A wasm-shaper measurement hook', () => {
  afterEach(() => {
    setShaperMeasureHook(null);
  });

  it('shaped advance overrides heuristic width and can wrap extra lines', () => {
    const sample = 'hello world this is a shaping width test';
    const p = para(sample, { fontFamily: 'Test Face', fontSizePt: 12 });
    const heuristic = createHeuristicMeasureAdapter();
    const shaper = mockShaper({
      advance: (text, fontSizePt) => text.length * fontSizePt * 3,
    });
    const shaped = createHeuristicMeasureAdapter({
      shaper,
      fonts: { 'Test Face': new Uint8Array([1, 2, 3, 4]) },
    });
    const hLines = heuristic.measureParagraphLineHeightsPt(p, 180);
    const sLines = shaped.measureParagraphLineHeightsPt(p, 180);
    expect(sLines.length).toBeGreaterThan(hLines.length);
    shaped.dispose();
    expect(shaper.unregisterCalls).toContain(7);
  });

  it('falls back to the heuristic table when the font cannot be registered', () => {
    const p = para('fallback width check', { fontFamily: 'Missing', fontSizePt: 12 });
    const heuristic = createHeuristicMeasureAdapter();
    const shaped = createHeuristicMeasureAdapter({
      shaper: mockShaper({ failRegister: true }),
      fonts: { Missing: new Uint8Array([1, 2, 3, 4]) },
    });
    expect(shaped.measureParagraphLineHeightsPt(p, 400)).toEqual(
      heuristic.measureParagraphLineHeightsPt(p, 400),
    );
    shaped.dispose();
  });

  it('falls back to the heuristic table when shaping throws', () => {
    const p = para('shape error fallback', { fontFamily: 'Test Face', fontSizePt: 12 });
    const heuristic = createHeuristicMeasureAdapter();
    const shaped = createHeuristicMeasureAdapter({
      shaper: mockShaper({ failMeasure: true }),
      fonts: { 'Test Face': new Uint8Array([9, 9, 9]) },
    });
    expect(shaped.measureParagraphLineHeightsPt(p, 400)).toEqual(
      heuristic.measureParagraphLineHeightsPt(p, 400),
    );
    shaped.dispose();
  });

  it('setShaperMeasureHook is fail-soft and can be cleared', () => {
    const p = para('hook override words to wrap', { fontSizePt: 12 });
    const heuristic = createHeuristicMeasureAdapter();
    const beforeLines = heuristic.measureParagraphLineHeightsPt(p, 80).length;
    const base = heuristic.measureBlockHeightPt(p, 80);
    setShaperMeasureHook((_text, fontSizePt, _style: RunStyle) => fontSizePt * 40);
    expect(heuristic.measureParagraphLineHeightsPt(p, 80).length).toBeGreaterThan(beforeLines);
    setShaperMeasureHook(null);
    expect(createHeuristicMeasureAdapter().measureBlockHeightPt(p, 80)).toBeCloseTo(base, 5);
  });

  it('createHeuristicMeasureAdapter() without options does not require a shaper', () => {
    const adapter = createHeuristicMeasureAdapter();
    const p = para('plain latin');
    expect(adapter.measureBlockHeightPt(p, 400)).toBeGreaterThan(0);
    adapter.dispose();
  });
});

describe('Wave 16A flagship page-count regression guards', () => {
  it('holds Hart / BME / Writer thesis / IEEE page counts', () => {
    const expected: Record<string, number> = {
      'hart-natural-law-thesis.docx': 30,
      'hart-natural-law-thesis.odt': 30,
      'bme-engineering-thesis.docx': 29,
      'libreoffice-thesis.odt': 28,
      'ieee-transactions-two-column.docx': 6,
    };
    for (const [name, pages] of Object.entries(expected)) {
      const result = paginatePublic(name);
      if (result === null) continue;
      expect(result.pages.length, name).toBe(pages);
      expect(result.contentPageCount, name).toBe(pages);
    }
  });

  it('UCL default duplex still has 47 physical / 33 content pages; screen mode drops only blank versos', () => {
    const ir = loadFlow('ucl-thesis-template.docx');
    if (ir === null) return;
    const m = createHeuristicMeasureAdapter();
    const duplex = paginateDocument(ir, m);
    expect(duplex.pages.length).toBe(47);
    expect(duplex.contentPageCount).toBe(33);
    const blanks = duplex.pages.filter((p) => p.blocks.length === 0);
    expect(blanks.length).toBe(14);

    const screen = paginateDocument(ir, m, { insertDuplexBlankPages: false });
    expect(screen.pages.length).toBe(33);
    expect(screen.contentPageCount).toBe(33);
    expect(screen.pages.every((p) => p.blocks.length > 0)).toBe(true);
    const oddLogical = screen.pages.filter((p) => p.pageNumber % 2 === 1).length;
    expect(oddLogical).toBeGreaterThan(screen.pages.length / 2);
  });
});
