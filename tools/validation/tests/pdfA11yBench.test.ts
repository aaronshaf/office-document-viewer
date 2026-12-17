import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'bun:test';

import { parseDocument, type FlowDocumentIR, type PdfDocumentIR } from '@office-document-viewer/core';

import {
  extractGroundTruth,
  fourGramsFromText,
  normalizeA11yText,
  tokenizeA11yText,
  unionBodyGrams,
  type A11yGroundTruth,
} from '../src/a11y/extractGroundTruth.js';
import {
  BODY_PRESERVATION_FLOOR,
  evaluateA11y,
  tableF1,
  type A11yMetrics,
} from '../src/a11y/metrics.js';
import { convertOdvPdfToA11yInput, flattenPdfOutline, pdfA11ySourceEntryUrl } from '../src/a11y/runPdfA11yBench.js';
import { stripPdfAccessibilityTags } from '../src/a11y/stripPdfTags.js';
import { svgPathToPrimitives } from '../../../packages/pdf-a11y/src/adapters/svgPaths.js';

import type {
  PdfA11yBlockNode,
  PdfA11yDocument,
  PdfA11yDocumentInput,
  PdfA11yProvenance,
} from '../../../packages/pdf-a11y/src/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../../..');
const testDocs = join(repoRoot, 'apps/viewer/public/test-documents');

function loadFlow(name: string): FlowDocumentIR {
  const path = join(testDocs, name);
  expect(existsSync(path)).toBe(true);
  const ir = parseDocument(new Uint8Array(readFileSync(path)));
  expect(ir.kind).toBe('flow');
  return ir as FlowDocumentIR;
}

function provenance(): PdfA11yProvenance {
  return {
    source: 'inferred',
    confidence: 1,
    rule: 'gt-oracle',
    pageNumber: 1,
    bbox: { x0: 0, y0: 0, x1: 10, y1: 10 },
    spanIds: [],
  };
}

function emptyGt(overrides: Partial<A11yGroundTruth> = {}): A11yGroundTruth {
  return {
    bodyBlocks: [],
    body4Grams: new Set(),
    headings: [],
    listItems: [],
    tables: [],
    footnotes: [],
    codeBlocks: [],
    headerFooterTemplates: [],
    ...overrides,
  };
}

function predDoc(blocks: readonly PdfA11yBlockNode[], extras: Partial<PdfA11yDocument['pages'][number]> = {}): PdfA11yDocument {
  return {
    pages: [
      {
        pageNumber: 1,
        widthPt: 612,
        heightPt: 792,
        multiColumn: false,
        blocks,
        artifacts: extras.artifacts ?? [],
        widgets: extras.widgets ?? [],
        figures: extras.figures ?? [],
        footnotes: extras.footnotes ?? [],
        spanOrder: extras.spanOrder ?? [],
        ...extras,
      },
    ],
    summary: {
      source: 'inferred',
      multiColumnPages: 0,
      artifactsFiltered: 0,
      headingsInferred: 0,
      listsInferred: 0,
      tablesInferred: 0,
      codeBlocksInferred: 0,
      footnotesInferred: 0,
      formLabelsInferred: 0,
      figuresInferred: 0,
    },
  };
}

function paragraphBlock(text: string): PdfA11yBlockNode {
  return { kind: 'paragraph', text, inlines: [{ kind: 'text', text }], provenance: provenance() };
}

function headingBlock(text: string, level: 1 | 2 | 3 | 4 | 5 | 6): PdfA11yBlockNode {
  return { kind: 'heading', level, text, inlines: [{ kind: 'text', text }], provenance: provenance() };
}

function listBlock(items: readonly { text: string; ordered: boolean }[], ordered = items[0]?.ordered ?? false): PdfA11yBlockNode {
  return {
    kind: 'list',
    ordered,
    items: items.map((item) => ({
      level: 0,
      text: item.text,
      inlines: [{ kind: 'text' as const, text: item.text }],
      provenance: provenance(),
    })),
    provenance: provenance(),
  };
}

function tableBlock(rows: readonly (readonly string[])[], headerRows = 1): PdfA11yBlockNode {
  return {
    kind: 'table',
    rows: rows.map((cells, r) => ({
      isHeaderRow: r < headerRows,
      cells: cells.map((text) => ({
        text,
        inlines: [{ kind: 'text' as const, text }],
        isHeader: r < headerRows,
        bbox: { x0: 0, y0: 0, x1: 1, y1: 1 },
      })),
    })),
    provenance: provenance(),
  };
}

function codeBlock(text: string): PdfA11yBlockNode {
  return { kind: 'code-block', lines: text.split(' '), text, provenance: provenance() };
}

function footnoteNode(text: string, id = 'fn1'): Extract<PdfA11yBlockNode, { readonly kind: 'footnote' }> {
  return { kind: 'footnote', id, marker: '1', text, inlines: [{ kind: 'text', text }], provenance: provenance() };
}

function figureNode(alt: string, caption?: string): Extract<PdfA11yBlockNode, { readonly kind: 'figure' }> {
  return {
    kind: 'figure',
    id: 'fig-1',
    figureKind: 'figure',
    alt,
    ...(caption === undefined ? {} : { caption }),
    provenance: provenance(),
  };
}

function synthesizePerfectPrediction(gt: A11yGroundTruth): PdfA11yDocument {
  const blocks: PdfA11yBlockNode[] = [];
  let tableIndex = 0;
  for (const block of gt.bodyBlocks) {
    if (block.kind === 'heading') {
      const heading = gt.headings.find((h) => h.text === block.text);
      blocks.push(headingBlock(block.text, heading?.level ?? 1));
    } else if (block.kind === 'list') {
      const item = gt.listItems.find((li) => li.text === block.text);
      blocks.push(listBlock([{ text: block.text, ordered: item?.ordered ?? false }]));
    } else if (block.kind === 'table') {
      const table = gt.tables[tableIndex++];
      if (table === undefined) {
        blocks.push(paragraphBlock(block.text));
        continue;
      }
      const maxRow = table.cells.reduce((m, c) => Math.max(m, c.row), 0);
      const rows: string[][] = [];
      for (let r = 0; r <= maxRow; r++) {
        const cells = table.cells.filter((c) => c.row === r).sort((a, b) => a.col - b.col);
        rows.push(cells.map((c) => c.text));
      }
      const headerRows = table.cells.some((c) => c.row === 0 && c.isHeader) ? 1 : 0;
      blocks.push(tableBlock(rows, headerRows));
    } else if (block.kind === 'code') {
      blocks.push(codeBlock(block.text));
    } else {
      blocks.push(paragraphBlock(block.text));
    }
  }
  const footnotes = gt.footnotes.map((text, i) => footnoteNode(text, `fn-${i}`));
  return predDoc(blocks, { footnotes });
}

function longProse(count = 100): string {
  return Array.from({ length: count }, (_, i) => `word${String(i).padStart(3, '0')}`).join(' ');
}

describe('extractGroundTruth', () => {
  it('extracts exact IEEE two-column paper headings, footnotes, tables, and footer templates', () => {
    const gt = extractGroundTruth(loadFlow('ieee-two-column-paper.docx'));

    expect(gt.headings.map((h) => h.text)).toEqual([
      'i. introduction',
      'ii. formal verification model',
      'iii. empirical evaluation',
      'iv. conclusion',
      'references',
    ]);
    expect(gt.headings.every((h) => h.level === 1)).toBe(true);

    expect(gt.footnotes.length).toBe(1);
    expect(gt.footnotes[0]).toContain('illustrative values chosen to exercise the layout engine');

    expect(gt.tables.length).toBeGreaterThanOrEqual(1);
    const table = gt.tables[0]!;
    const header = table.cells.filter((c) => c.isHeader).map((c) => c.text);
    expect(header).toEqual(['system', 'thesis', 'stem math', 'multilingual', 'mean']);
    expect(table.cells.some((c) => c.text === 'baseline')).toBe(true);
    expect(table.cells.some((c) => c.text === 'odv (this work)')).toBe(true);
    expect(table.adjacencies.some((p) => p.dir === 'east' && p.a === 'system' && p.b === 'thesis')).toBe(true);
    expect(table.adjacencies.some((p) => p.dir === 'south' && p.a === 'system' && p.b === 'baseline')).toBe(true);

    expect(gt.headerFooterTemplates.length).toBeGreaterThanOrEqual(1);
    const footerHits = gt.headerFooterTemplates.filter((re) =>
      re.test(normalizeA11yText('Odv verification report — IEEE two-column showcase Page 12')),
    );
    expect(footerHits.length).toBeGreaterThanOrEqual(1);
    expect(gt.bodyBlocks.some((b) => b.kind === 'heading' && b.text === 'i. introduction')).toBe(true);
    expect(gt.body4Grams.size).toBeGreaterThan(20);
  });

  it('extracts Hart thesis headings, 77 footnotes, tables, and header/footer regex templates', () => {
    const gt = extractGroundTruth(loadFlow('hart-natural-law-thesis.docx'));

    expect(gt.headings.map((h) => `${h.level}:${h.text}`)).toEqual([
      '2:background: kelsen in the face of naturalism',
      '2:2. justice and law: alternative readings',
      '1:thus, hart\'s argument for this presentation is based on a presupposition that is neither theoretical nor hypothetical, but a presupposition that he obtains from the verification of human interests for survival. such a presupposition makes possible the connection of these conscious purposes with the notion of a social organization endowed with a system of mutual abstentions. that this is so is seen in the following passage:',
      '1:the presupposition that the proper end of human activity is survival, and this rests on the simple contingent fact that most men for the greater part of the time wish to continue living. the actions that we call naturally good are those required to go on living; the notions of human need, of harm, and of the function of organs or bodily changes, rest on the same simple fact',
      '2:4. primary rules of obligation and minimum contents of natural law',
      '1:references',
    ]);

    expect(gt.footnotes.length).toBe(77);
    expect(gt.footnotes[0]).toBe('hereinafter referred to as cmdn.');
    expect(gt.footnotes[76]).toBe('h.l.a. hart, 2012, p.237');

    expect(gt.tables).toEqual([]);
    expect(gt.bodyBlocks.some((b) => b.kind === 'paragraph' && b.text === '0.introduction')).toBe(true);

    expect(gt.headerFooterTemplates.length).toBe(2);
    expect(gt.headerFooterTemplates.every((re) => re.source.includes('(?:\\d+|[ivxlcdm]+)'))).toBe(true);
    expect(
      gt.headerFooterTemplates.some((re) => re.test(normalizeA11yText('12'))),
    ).toBe(true);
    expect(
      gt.headerFooterTemplates.some((re) =>
        re.test(
          normalizeA11yText(
            '9 Relationship between the Rule of Recognition and the Thesis of the Minimum Contents of Natural Law in H.L.A. Hart',
          ),
        ),
      ),
    ).toBe(true);
    expect(gt.body4Grams.size).toBeGreaterThan(100);
  });

  it('tokenizes CJK characters individually while keeping Latin/numeric words intact', () => {
    expect(tokenizeA11yText('東京大学 2026')).toEqual(['東', '京', '大', '学', '2026']);
    expect(tokenizeA11yText('Hello world 123')).toEqual(['hello', 'world', '123']);
  });
});

describe('stripPdfAccessibilityTags', () => {
  it('wipes tagged, structRoles, mcid, markedTag, isArtifact, actualText, altText, tuLabel, contents, and image alt', () => {
    const input: PdfA11yDocumentInput = {
      title: 'Tagged',
      tagged: true,
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          structRoles: new Map([
            [0, 'H1'],
            [1, 'P'],
            [2, 'Artifact'],
          ]),
          spans: [
            {
              id: 's0',
              text: 'Heading',
              xPt: 72,
              yPt: 72,
              fontSizePt: 18,
              mcid: 0,
              markedTag: 'H1',
              isArtifact: false,
              actualText: 'Heading Actual',
              altText: 'Heading Alt',
            },
            {
              id: 's1',
              text: 'Header',
              xPt: 72,
              yPt: 20,
              fontSizePt: 9,
              mcid: 2,
              markedTag: 'Artifact',
              isArtifact: true,
            },
          ],
          widgets: [
            {
              id: 'w0',
              rect: { x0: 10, y0: 10, x1: 40, y1: 20 },
              fieldType: 'text',
              fieldName: 'name',
              tuLabel: 'Authoritative TU',
              contents: 'Contents fallback',
              value: 'kept',
            },
          ],
          images: [
            {
              id: 'img0',
              bbox: { x0: 0, y0: 0, x1: 20, y1: 20 },
              alt: 'Figure alt from tagged PDF',
            },
          ],
        },
      ],
    };

    const stripped = stripPdfAccessibilityTags(input);
    expect(stripped.tagged).toBe(false);
    expect(stripped.pages[0]?.structRoles).toBeUndefined();
    expect('structRoles' in (stripped.pages[0] ?? {})).toBe(false);

    for (const span of stripped.pages[0]!.spans) {
      expect('mcid' in span).toBe(false);
      expect('markedTag' in span).toBe(false);
      expect('isArtifact' in span).toBe(false);
      expect('actualText' in span).toBe(false);
      expect('altText' in span).toBe(false);
      expect(span.text).toBe(input.pages[0]!.spans.find((s) => s.id === span.id)!.text);
    }

    const widget = stripped.pages[0]!.widgets![0]!;
    expect('tuLabel' in widget).toBe(false);
    expect('contents' in widget).toBe(false);
    expect(widget.value).toBe('kept');
    expect(widget.fieldName).toBe('name');

    const image = stripped.pages[0]!.images![0]!;
    expect('alt' in image).toBe(false);
    expect(image.id).toBe('img0');
  });
});

describe('PDF outline plumbing', () => {
  const input: PdfA11yDocumentInput = {
    pages: [{ pageNumber: 1, widthPt: 612, heightPt: 792, spans: [] }],
    outline: [{ title: 'Introduction', level: 1, pageNumber: 1 }],
  };

  it('stripPdfAccessibilityTags drops bookmarks by default (LibreOffice builds them from the ground-truth heading styles)', () => {
    expect('outline' in stripPdfAccessibilityTags(input)).toBe(false);
  });

  it('stripPdfAccessibilityTags keeps bookmarks on request (real-world PDFs)', () => {
    expect(stripPdfAccessibilityTags(input, { keepOutline: true }).outline).toEqual(input.outline);
  });

  it('flattenPdfOutline walks the bookmark tree in document order with 1-based depth', () => {
    const flat = flattenPdfOutline([
      {
        title: ' 1  Intro ',
        targetPage: 2,
        children: [{ title: '1.1 Scope', targetPage: 3, children: [] }, { title: '', children: [] }],
      },
      { title: 'Methods', children: [] },
    ]);
    expect(flat).toEqual([
      { title: '1 Intro', level: 1, pageNumber: 2 },
      { title: '1.1 Scope', level: 2, pageNumber: 3 },
      { title: 'Methods', level: 1 },
    ]);
  });
});

describe('metrics', () => {
  it('scores a perfect prediction at 1.0', () => {
    const prose = longProse();
    const gt = emptyGt({
      bodyBlocks: [
        { kind: 'heading', text: 'introduction' },
        { kind: 'paragraph', text: prose },
        { kind: 'list', text: 'first unique list item alpha' },
        { kind: 'list', text: 'second unique list item beta' },
        { kind: 'table', text: 'name age city alice 30 paris bob 40 rome' },
        { kind: 'code', text: 'function hello world from code' },
      ],
      body4Grams: unionBodyGrams([
        'introduction',
        prose,
        'first unique list item alpha',
        'second unique list item beta',
        'name age city alice 30 paris bob 40 rome',
        'function hello world from code',
      ]),
      headings: [{ text: 'introduction', level: 1 }],
      listItems: [
        { text: 'first unique list item alpha', ordered: true, level: 0, listId: 'L1' },
        { text: 'second unique list item beta', ordered: true, level: 0, listId: 'L1' },
      ],
      tables: [
        {
          cells: [
            { row: 0, col: 0, text: 'name', isHeader: true },
            { row: 0, col: 1, text: 'age', isHeader: true },
            { row: 0, col: 2, text: 'city', isHeader: true },
            { row: 1, col: 0, text: 'alice', isHeader: false },
            { row: 1, col: 1, text: '30', isHeader: false },
            { row: 1, col: 2, text: 'paris', isHeader: false },
            { row: 2, col: 0, text: 'bob', isHeader: false },
            { row: 2, col: 1, text: '40', isHeader: false },
            { row: 2, col: 2, text: 'rome', isHeader: false },
          ],
          adjacencies: [
            { a: 'name', b: 'age', dir: 'east', isHeaderA: true },
            { a: 'age', b: 'city', dir: 'east', isHeaderA: true },
            { a: 'alice', b: '30', dir: 'east', isHeaderA: false },
            { a: '30', b: 'paris', dir: 'east', isHeaderA: false },
            { a: 'bob', b: '40', dir: 'east', isHeaderA: false },
            { a: '40', b: 'rome', dir: 'east', isHeaderA: false },
            { a: 'name', b: 'alice', dir: 'south', isHeaderA: true },
            { a: 'alice', b: 'bob', dir: 'south', isHeaderA: false },
            { a: 'age', b: '30', dir: 'south', isHeaderA: true },
            { a: '30', b: '40', dir: 'south', isHeaderA: false },
            { a: 'city', b: 'paris', dir: 'south', isHeaderA: true },
            { a: 'paris', b: 'rome', dir: 'south', isHeaderA: false },
          ],
        },
      ],
      footnotes: ['see the appendix for the full derivation of lemma two'],
      codeBlocks: ['function hello world from code'],
    });

    const pred = synthesizePerfectPrediction(gt);
    const scores: A11yMetrics = evaluateA11y(gt, pred);
    expect(scores.bodyPreservation).toBe(1);
    expect(scores.artifactFalsePositiveRate).toBe(0);
    expect(scores.readingOrderTau).toBe(1);
    expect(scores.headingF1).toBe(1);
    expect(scores.headingLevelAcc).toBe(1);
    expect(scores.hierarchyValidRate).toBe(1);
    expect(scores.listF1).toBe(1);
    expect(scores.tableF1).toBe(1);
    expect(scores.footnoteF1).toBe(1);
    expect(scores.codeF1).toBe(1);
    expect(scores.figurePuaClean).toBe(true);
    expect(scores.compositeScore).toBe(1);
  });

  it('clamps compositeScore to 0 after deleting 5% of body text', () => {
    const words = Array.from({ length: 100 }, (_, i) => `token${String(i).padStart(3, '0')}`);
    const full = words.join(' ');
    const gt = emptyGt({
      bodyBlocks: [{ kind: 'paragraph', text: normalizeA11yText(full) }],
      body4Grams: fourGramsFromText(full),
    });
    const dropped = words.slice(0, Math.floor(words.length * 0.95)).join(' ');
    const pred = predDoc([paragraphBlock(dropped)]);
    const scores = evaluateA11y(gt, pred);
    expect(scores.bodyPreservation).toBeLessThan(BODY_PRESERVATION_FLOOR);
    expect(scores.compositeScore).toBe(0);
  });

  it('drives tableF1 to 0 when a 2×3 table is bisected into 2 prose columns', () => {
    const cells = [
      { row: 0, col: 0, text: 'alpha', isHeader: true },
      { row: 0, col: 1, text: 'bravo', isHeader: true },
      { row: 0, col: 2, text: 'charlie', isHeader: true },
      { row: 1, col: 0, text: 'delta', isHeader: false },
      { row: 1, col: 1, text: 'echo', isHeader: false },
      { row: 1, col: 2, text: 'foxtrot', isHeader: false },
    ];
    const gt = emptyGt({
      bodyBlocks: [
        { kind: 'paragraph', text: normalizeA11yText(longProse()) },
        { kind: 'table', text: 'alpha bravo charlie delta echo foxtrot' },
      ],
      body4Grams: fourGramsFromText(longProse()),
      tables: [
        {
          cells,
          adjacencies: [
            { a: 'alpha', b: 'bravo', dir: 'east', isHeaderA: true },
            { a: 'bravo', b: 'charlie', dir: 'east', isHeaderA: true },
            { a: 'delta', b: 'echo', dir: 'east', isHeaderA: false },
            { a: 'echo', b: 'foxtrot', dir: 'east', isHeaderA: false },
            { a: 'alpha', b: 'delta', dir: 'south', isHeaderA: true },
            { a: 'bravo', b: 'echo', dir: 'south', isHeaderA: true },
            { a: 'charlie', b: 'foxtrot', dir: 'south', isHeaderA: true },
          ],
        },
      ],
    });
    const pred = predDoc([
      paragraphBlock(longProse()),
      paragraphBlock('alpha delta'),
      paragraphBlock('bravo echo charlie foxtrot'),
    ]);
    expect(tableF1(gt, pred)).toBe(0);
    expect(evaluateA11y(gt, pred).tableF1).toBe(0);
  });

  it('drops readingOrderTau when two columns are swapped', () => {
    const a = 'column one unique sentence about river stones';
    const b = 'column two unique sentence about cedar trees';
    const c = 'column one second unique sentence about granite';
    const d = 'column two second unique sentence about pine';
    const gt = emptyGt({
      bodyBlocks: [
        { kind: 'paragraph', text: a },
        { kind: 'paragraph', text: b },
        { kind: 'paragraph', text: c },
        { kind: 'paragraph', text: d },
      ],
      body4Grams: unionBodyGrams([a, b, c, d]),
    });
    const perfect = predDoc([paragraphBlock(a), paragraphBlock(b), paragraphBlock(c), paragraphBlock(d)]);
    const swapped = predDoc([paragraphBlock(b), paragraphBlock(a), paragraphBlock(d), paragraphBlock(c)]);
    const good = evaluateA11y(gt, perfect).readingOrderTau;
    const bad = evaluateA11y(gt, swapped).readingOrderTau;
    expect(good).toBe(1);
    expect(bad).toBeLessThan(good);
  });

  it('trips figurePuaClean and clamps compositeScore when a figure alt contains a PUA codepoint', () => {
    const prose = longProse();
    const gt = emptyGt({
      bodyBlocks: [{ kind: 'paragraph', text: normalizeA11yText(prose) }],
      body4Grams: fourGramsFromText(prose),
    });
    const fig = figureNode(`chart ${String.fromCodePoint(0xe021)} inferred`);
    const pred = predDoc([paragraphBlock(prose), fig], { figures: [fig] });
    const scores = evaluateA11y(gt, pred);
    expect(scores.figurePuaClean).toBe(false);
    expect(scores.bodyPreservation).toBeGreaterThanOrEqual(BODY_PRESERVATION_FLOOR);
    expect(scores.compositeScore).toBe(0);
  });

  it('matches auto-numbered headings after stripping section numbers', () => {
    const gt = emptyGt({
      headings: [{ text: 'introduction', level: 1 }],
    });
    expect(evaluateA11y(gt, predDoc([headingBlock('1. introduction', 1)])).headingF1).toBe(1);
    expect(evaluateA11y(gt, predDoc([headingBlock('i. introduction', 1)])).headingF1).toBe(1);
  });

  it('counts figure.caption in bodyPreservation but never figure.alt', () => {
    const caption = 'visible figure caption about river stones and cedar';
    const gt = emptyGt({
      bodyBlocks: [{ kind: 'paragraph', text: caption }],
      body4Grams: fourGramsFromText(caption),
    });

    const withCaption = figureNode('synthetic alt text about completely different widgets', caption);
    const captionScores = evaluateA11y(gt, predDoc([withCaption], { figures: [withCaption] }));
    expect(captionScores.bodyPreservation).toBe(1);

    const altOnly = figureNode(caption);
    const altScores = evaluateA11y(gt, predDoc([altOnly], { figures: [altOnly] }));
    expect(altScores.bodyPreservation).toBe(0);

    const puaFig = figureNode(`chart ${String.fromCodePoint(0xe021)} inferred`, caption);
    const puaScores = evaluateA11y(gt, predDoc([puaFig], { figures: [puaFig] }));
    expect(puaScores.figurePuaClean).toBe(false);
    expect(puaScores.bodyPreservation).toBe(1);
    expect(puaScores.compositeScore).toBe(0);
  });
});

describe('convertOdvPdfToA11yInput', () => {
  it('is a function that maps PdfDocumentIR pages onto pdf-a11y input pages', () => {
    expect(typeof convertOdvPdfToA11yInput).toBe('function');
  });

  it('converts page.paths SVG `d` strings into pdf-a11y graphics primitives', () => {
    const rule = { d: 'M 0 0 L 100 0', stroke: '#000000', strokeWidthPt: 0.5 };
    const box = { d: 'M 10 10 L 50 10 L 50 40 L 10 40 Z', fill: '#cccccc' };
    const pdf = {
      metadata: {},
      tagged: false,
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          textSpans: [],
          images: [],
          annotations: [],
          paths: [rule, box],
        },
        {
          pageNumber: 2,
          widthPt: 612,
          heightPt: 792,
          textSpans: [],
          images: [],
          annotations: [],
          paths: [],
        },
      ],
    } as unknown as PdfDocumentIR;

    const out = convertOdvPdfToA11yInput(pdf);
    const [withPaths, withoutPaths] = out.pages;

    const expected = [
      ...svgPathToPrimitives(rule.d, { filled: false, stroked: true, strokeWidthPt: 0.5, strokeColor: '#000000' }),
      ...svgPathToPrimitives(box.d, { filled: true, stroked: false, fillColor: '#cccccc', shaded: true }),
    ];
    expect(expected.length).toBeGreaterThan(0);
    expect(withPaths?.graphics).toEqual(expected);
    expect(withPaths?.graphics?.[0]?.kind).toBe('h-line');
    expect(withoutPaths && 'graphics' in withoutPaths).toBe(false);
  });

  it('passes widget tuLabel from ann.tuLabel, falling back to ann.contents', () => {
    const widget = (overrides: Record<string, unknown>) => ({
      kind: 'widget',
      rect: { x0: 0, y0: 0, x1: 10, y1: 10 },
      fieldType: 'text',
      fieldName: 'name',
      ...overrides,
    });
    const pdf = {
      metadata: {},
      tagged: false,
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          textSpans: [],
          images: [],
          paths: [],
          annotations: [
            widget({ tuLabel: 'Author label', contents: 'Tooltip' }),
            widget({ fieldName: 'fallback', contents: 'Only contents' }),
          ],
        },
      ],
    } as unknown as PdfDocumentIR;

    const widgets = convertOdvPdfToA11yInput(pdf).pages[0]?.widgets ?? [];
    expect(widgets[0]?.tuLabel).toBe('Author label');
    expect(widgets[1]?.tuLabel).toBe('Only contents');
  });
});

describe('pdfA11ySourceEntryUrl', () => {
  it('points validation benchmarks at TypeScript source instead of gitignored dist', () => {
    expect(pdfA11ySourceEntryUrl()).toContain('/packages/pdf-a11y/src/index.ts');
    expect(pdfA11ySourceEntryUrl()).not.toContain('/dist/');
  });
});
