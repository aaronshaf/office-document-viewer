import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { describe, expect, it } from 'vitest';
import {
  diffFlowDocuments,
  type DiffBlock,
  type DocumentDiff,
} from '../../src/diff/diffDocuments.js';
import { exportDocumentToMarkdown, exportGridToMarkdownTable } from '../../src/export/markdown.js';
import { parseDocument, type BlockNode, type FlowDocumentIR, type InlineNode, type ParagraphBlock, type TableBlock } from '../../src/index.js';

const CORPUS_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus');
const ACADEMIC_DIR = resolve(CORPUS_DIR, 'academic');

const WORD_RE = /[\p{L}\p{N}]+/gu;

// ---------------------------------------------------------------------------
// FlowDocumentIR generators
// ---------------------------------------------------------------------------

const emptyPageSetup = {
  widthPt: 612,
  heightPt: 792,
  orientation: 'portrait' as const,
  marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
  headerDistancePt: 36,
  footerDistancePt: 36,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
};

function para(text: string, extra: Partial<ParagraphBlock> = {}): ParagraphBlock {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children: [{ kind: 'text', text, style: {} }],
    ...extra,
  };
}

function flowFromBlocks(blocks: readonly BlockNode[], extra: Partial<FlowDocumentIR> = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [{ id: 's1', pageSetup: emptyPageSetup, blocks: [...blocks] }],
    footnotes: {},
    ...extra,
  };
}

const arbWord = fc
  .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'.split('')), { minLength: 2, maxLength: 12 })
  .map((chars) => chars.join(''));

const arbParagraphBlock: fc.Arbitrary<ParagraphBlock> = fc
  .record({
    words: fc.array(arbWord, { minLength: 1, maxLength: 8 }),
    headingLevel: fc.constantFrom(undefined, 1 as const, 2 as const, 3 as const),
    listLevel: fc.constantFrom(undefined, 0, 1, 2),
    ordered: fc.boolean(),
  })
  .map(({ words, headingLevel, listLevel, ordered }) => {
    const text = words.join(' ');
    return para(text, {
      ...(headingLevel !== undefined ? { headingLevel } : {}),
      ...(listLevel !== undefined
        ? { list: { listId: '1', level: listLevel, ordered, markerText: ordered ? '1.' : '•' } }
        : {}),
    });
  });

const arbTableBlock: fc.Arbitrary<TableBlock> = fc
  .record({
    rows: fc.integer({ min: 1, max: 4 }),
    cols: fc.integer({ min: 1, max: 4 }),
    cells: fc.array(arbWord, { minLength: 1, maxLength: 16 }),
  })
  .map(({ rows, cols, cells }) => {
    const grid: ParagraphBlock[][] = [];
    let ci = 0;
    for (let r = 0; r < rows; r++) {
      const row: ParagraphBlock[] = [];
      for (let c = 0; c < cols; c++) {
        const text = cells[ci++ % cells.length] ?? 'cell';
        row.push(para(text));
      }
      grid.push(row);
    }
    const tableRows = grid.map((rowCells, ri) => ({
      isHeader: ri === 0,
      cantSplit: false,
      cells: rowCells.map((p) => ({
        colSpan: 1,
        rowSpan: 1,
        blocks: [p],
      })),
    }));
    return {
      kind: 'table' as const,
      columnWidthsPt: Array.from({ length: cols }, () => 100),
      rows: tableRows,
    };
  });

const arbFlowDocument: fc.Arbitrary<FlowDocumentIR> = fc
  .array(fc.oneof(arbParagraphBlock, arbTableBlock), { minLength: 1, maxLength: 12 })
  .map((blocks) => flowFromBlocks(blocks));

const arbFlowPair: fc.Arbitrary<{ readonly a: FlowDocumentIR; readonly b: FlowDocumentIR }> = fc
  .tuple(arbFlowDocument, arbFlowDocument)
  .map(([a, b]) => ({ a, b }));

// ---------------------------------------------------------------------------
// Diff reconstruction helpers
// ---------------------------------------------------------------------------

function reconstructBefore(blocks: readonly DiffBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'unchanged' || b.kind === 'removed') parts.push(b.beforeText ?? '');
    else if (b.kind === 'modified' && b.tokens !== undefined) {
      parts.push(b.tokens.filter((t) => t.kind === 'same' || t.kind === 'del').map((t) => t.text).join(''));
    }
  }
  return parts.join('\n');
}

function reconstructAfter(blocks: readonly DiffBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'unchanged' || b.kind === 'added') parts.push(b.afterText ?? '');
    else if (b.kind === 'modified' && b.tokens !== undefined) {
      parts.push(b.tokens.filter((t) => t.kind === 'same' || t.kind === 'ins').map((t) => t.text).join(''));
    }
  }
  return parts.join('\n');
}

function diffParagraphLines(doc: FlowDocumentIR): string {
  const lines: string[] = [];
  for (const section of doc.sections) collectDiffLines(section.blocks, lines);
  return lines.join('\n');
}

function collectDiffLines(blocks: readonly BlockNode[], lines: string[]): void {
  for (const b of blocks) {
    if (b.kind === 'paragraph') {
      let t = '';
      for (const c of b.children) {
        if (c.kind === 'text' && c.revision?.kind !== 'del') t += c.text;
      }
      t = t.replace(/\s+/g, ' ').trim();
      if (t !== '') lines.push(t);
    } else if (b.kind === 'table') {
      for (const row of b.rows) {
        const line = row.cells
          .map((cell) => {
            let ct = '';
            for (const blk of cell.blocks) {
              if (blk.kind === 'paragraph') {
                for (const c of blk.children) {
                  if (c.kind === 'text' && c.revision?.kind !== 'del') ct += c.text;
                }
              }
            }
            return ct.replace(/\s+/g, ' ').trim();
          })
          .join(' | ');
        if (line.trim() !== '') lines.push(line);
      }
    }
  }
}

function documentWords(doc: FlowDocumentIR): string[] {
  const text = diffParagraphLines(doc);
  return text.match(WORD_RE) ?? [];
}

function markdownWords(md: string): Set<string> {
  return new Set(md.match(WORD_RE) ?? []);
}

// ---------------------------------------------------------------------------
// Oracles
// ---------------------------------------------------------------------------

oracleProperty({
  id: 'diff.identity-law',
  law: {
    statement: 'diffFlowDocuments(doc, doc) reports zero added/removed/modified paragraphs and zero added/removed words.',
    authority: 'packages/core/src/diff/diffDocuments.ts#diffFlowDocuments',
    limits: 'Synthetic flow documents with paragraphs and tables only.',
  },
  histories: { arbitrary: arbFlowDocument, runs: 60, fixedSeeds: [42, 9001] },
  model(doc) {
    return { paragraphCount: diffParagraphLines(doc).split('\n').filter(Boolean).length };
  },
  driver(doc, observe) {
    const diff = diffFlowDocuments(doc, doc);
    observe('stats', diff.stats);
    observe('blocks', diff.blocks.length);
  },
  check(_doc, observations: ReadonlyArray<Observation>): Verdict {
    const stats = observations.find((o) => o.checkpoint === 'stats')?.value as DocumentDiff['stats'];
    if (stats === undefined) return violation('stats', 'missing stats', 'DocumentDiffStats');
    const zero = {
      addedWords: 0,
      removedWords: 0,
      addedParagraphs: 0,
      removedParagraphs: 0,
      modifiedParagraphs: 0,
    };
    for (const [k, v] of Object.entries(zero)) {
      if ((stats as Record<string, number>)[k] !== v) {
        return violation('stats', `${k} expected 0, got ${(stats as Record<string, number>)[k]}`, 'identity diff', {
          actual: stats,
          expected: zero,
        });
      }
    }
    return pass;
  },
});

oracleProperty({
  id: 'diff.lossless-reconstruction-law',
  law: {
    statement:
      'Concatenating same+del tokens (or before paths) across diff blocks reproduces docA paragraph text; same+ins reproduces docB.',
    authority: 'packages/core/src/diff/diffDocuments.ts#diffFlowDocuments',
    limits: 'Independent random doc pairs; paragraph-level alignment via LCS.',
  },
  histories: { arbitrary: arbFlowPair, runs: 50, fixedSeeds: [7, 88] },
  model(pair) {
    return { a: diffParagraphLines(pair.a), b: diffParagraphLines(pair.b) };
  },
  driver(pair, observe) {
    const diff = diffFlowDocuments(pair.a, pair.b);
    observe('before', reconstructBefore(diff.blocks));
    observe('after', reconstructAfter(diff.blocks));
  },
  check(pair, observations: ReadonlyArray<Observation>): Verdict {
    const expectedA = diffParagraphLines(pair.a);
    const expectedB = diffParagraphLines(pair.b);
    const actualA = observations.find((o) => o.checkpoint === 'before')?.value as string;
    const actualB = observations.find((o) => o.checkpoint === 'after')?.value as string;
    if (actualA !== expectedA) {
      return violation('before', 'before reconstruction mismatch', 'exact docA text', {
        actual: actualA,
        expected: expectedA,
      });
    }
    if (actualB !== expectedB) {
      return violation('after', 'after reconstruction mismatch', 'exact docB text', {
        actual: actualB,
        expected: expectedB,
      });
    }
    return pass;
  },
});

oracleProperty({
  id: 'diff.symmetry-law',
  law: {
    statement: 'diff(A,B).addedWords === diff(B,A).removedWords and diff(A,B).removedWords === diff(B,A).addedWords.',
    authority: 'packages/core/src/diff/diffDocuments.ts#diffFlowDocuments',
    limits: 'Synthetic flow document pairs.',
  },
  histories: { arbitrary: arbFlowPair, runs: 50, fixedSeeds: [3, 99] },
  model(pair) {
    return pair;
  },
  driver(pair, observe) {
    const ab = diffFlowDocuments(pair.a, pair.b).stats;
    const ba = diffFlowDocuments(pair.b, pair.a).stats;
    observe('ab', ab);
    observe('ba', ba);
  },
  check(_pair, observations: ReadonlyArray<Observation>): Verdict {
    const ab = observations.find((o) => o.checkpoint === 'ab')?.value as DocumentDiff['stats'];
    const ba = observations.find((o) => o.checkpoint === 'ba')?.value as DocumentDiff['stats'];
    if (ab === undefined || ba === undefined) return violation('ab', 'missing stats', 'stats');
    const ref = {
      addedWords: ba.removedWords,
      removedWords: ba.addedWords,
    };
    if (differs({ actual: { addedWords: ab.addedWords, removedWords: ab.removedWords }, expected: ref })) {
      return violation('ab', 'word-count symmetry failed', 'symmetric stats', {
        actual: ab,
        expected: ref,
      });
    }
    return pass;
  },
});

oracleProperty({
  id: 'markdown.text-conservation-law',
  law: {
    statement:
      'Every non-empty alphanumeric word in a generated FlowDocumentIR (body paragraphs, tables, math fallbacks) appears in exportDocumentToMarkdown output.',
    authority: 'packages/core/src/export/markdown.ts#exportDocumentToMarkdown',
    limits: 'Generated docs without footnote bodies or deleted revisions.',
  },
  histories: { arbitrary: arbFlowDocument, runs: 50, fixedSeeds: [12, 34] },
  model(doc) {
    return { words: documentWords(doc) };
  },
  driver(doc, observe) {
    const md = exportDocumentToMarkdown(doc);
    observe('md', md);
  },
  check(doc, observations: ReadonlyArray<Observation>): Verdict {
    const md = observations.find((o) => o.checkpoint === 'md')?.value as string;
    if (md === undefined) return violation('md', 'missing markdown', 'string');
    const inMd = markdownWords(md);
    for (const w of documentWords(doc)) {
      if (!inMd.has(w)) {
        return violation('md', `word "${w}" missing from markdown`, 'text conservation', { word: w, md });
      }
    }
    return pass;
  },
});

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

describe('exportGridToMarkdownTable', () => {
  it('escapes pipes and renders GFM', () => {
    const out = exportGridToMarkdownTable([['a|b', 'c'], ['d', 'e\nf']]);
    expect(out).toContain('a\\|b');
    expect(out).toContain('<br>');
    expect(out).toMatch(/^\| .+ \|/m);
  });
});

describe('exportDocumentToMarkdown unit', () => {
  it('renders tracked changes when showMarkup is true', () => {
    const doc = flowFromBlocks([
      {
        kind: 'paragraph',
        style: {},
        pagination: {},
        children: [
          { kind: 'text', text: 'old', style: {}, revision: { kind: 'del' } },
          { kind: 'text', text: 'new', style: {}, revision: { kind: 'ins' } },
        ],
      },
    ]);
    expect(exportDocumentToMarkdown(doc)).toBe('new');
    const marked = exportDocumentToMarkdown(doc, { showMarkup: true });
    expect(marked).toContain('~~old~~');
    expect(marked).toContain('<ins>new</ins>');
  });

  it('supports 3-mode revisionMode: final, all-markup, and original', () => {
    const doc = flowFromBlocks(
      [
        {
          kind: 'paragraph',
          style: {},
          pagination: {},
          children: [
            { kind: 'text', text: 'Keep ', style: {} },
            { kind: 'text', text: 'removed', style: {}, revision: { kind: 'del', author: 'Alice' } },
            { kind: 'text', text: 'added', style: {}, revision: { kind: 'ins', author: 'Bob' } },
            { kind: 'text', text: ' end.', style: {} },
          ],
        },
        {
          kind: 'table',
          columnWidthsPt: [100, 100],
          rows: [
            {
              isHeader: true,
              cantSplit: false,
              cells: [
                { colSpan: 1, rowSpan: 1, blocks: [para('Col A')] },
                { colSpan: 1, rowSpan: 1, blocks: [para('Col B')] },
              ],
            },
            {
              isHeader: false,
              cantSplit: false,
              revision: { kind: 'del' },
              cells: [
                { colSpan: 1, rowSpan: 1, blocks: [para('DeletedRow')] },
                { colSpan: 1, rowSpan: 1, blocks: [para('OldVal')] },
              ],
            },
            {
              isHeader: false,
              cantSplit: false,
              revision: { kind: 'ins' },
              cells: [
                { colSpan: 1, rowSpan: 1, blocks: [para('InsertedRow')] },
                { colSpan: 1, rowSpan: 1, blocks: [para('NewVal')] },
              ],
            },
            {
              isHeader: false,
              cantSplit: false,
              cells: [
                {
                  colSpan: 1,
                  rowSpan: 1,
                  blocks: [
                    {
                      kind: 'paragraph',
                      style: {},
                      pagination: {},
                      children: [
                        { kind: 'text', text: 'CellOld', style: {}, revision: { kind: 'del' } },
                        { kind: 'text', text: 'CellNew', style: {}, revision: { kind: 'ins' } },
                      ],
                    },
                  ],
                },
                { colSpan: 1, rowSpan: 1, blocks: [para('PlainCell')] },
              ],
            },
          ],
        },
      ],
      {
        comments: {
          c1: { id: 'c1', author: 'Reviewer', text: 'Check phrasing' },
        },
      },
    );

    const finalMd = exportDocumentToMarkdown(doc, { revisionMode: 'final' });
    expect(finalMd).toContain('Keep added end.');
    expect(finalMd).not.toContain('removed');
    expect(finalMd).not.toContain('~~');
    expect(finalMd).not.toContain('<ins>');
    expect(finalMd).not.toContain('## Comments');
    expect(finalMd).not.toContain('Check phrasing');
    expect(finalMd).not.toContain('DeletedRow');
    expect(finalMd).toContain('InsertedRow');
    expect(finalMd).toContain('CellNew');
    expect(finalMd).not.toContain('CellOld');

    const markupMd = exportDocumentToMarkdown(doc, { revisionMode: 'all-markup' });
    expect(markupMd).toContain('Keep ~~removed~~<ins>added</ins> end.');
    expect(markupMd).toContain('## Comments');
    expect(markupMd).toContain('Check phrasing');
    expect(markupMd).toContain('DeletedRow');
    expect(markupMd).toContain('InsertedRow');
    expect(markupMd).toContain('~~CellOld~~<ins>CellNew</ins>');

    const originalMd = exportDocumentToMarkdown(doc, { revisionMode: 'original' });
    expect(originalMd).toContain('Keep removed end.');
    expect(originalMd).not.toContain('added');
    expect(originalMd).not.toContain('~~');
    expect(originalMd).not.toContain('<ins>');
    expect(originalMd).not.toContain('## Comments');
    expect(originalMd).not.toContain('Check phrasing');
    expect(originalMd).toContain('DeletedRow');
    expect(originalMd).not.toContain('InsertedRow');
    expect(originalMd).toContain('CellOld');
    expect(originalMd).not.toContain('CellNew');

    // Explicit revisionMode takes precedence over showMarkup.
    expect(exportDocumentToMarkdown(doc, { showMarkup: true, revisionMode: 'original' })).toBe(originalMd);
    expect(exportDocumentToMarkdown(doc, { showMarkup: true, revisionMode: 'final' })).toBe(finalMd);
    expect(exportDocumentToMarkdown(doc, { showMarkup: false, revisionMode: 'all-markup' })).toBe(markupMd);
  });
});

describe('corpus smoke — export & diff', () => {
  it('ucl-thesis-template.docx exports long markdown with headings and tables', () => {
    const bytes = new Uint8Array(readFileSync(resolve(ACADEMIC_DIR, 'ucl-thesis-template.docx')));
    const doc = parseDocument(bytes);
    expect(doc.kind).toBe('flow');
    if (doc.kind !== 'flow') return;

    const md = exportDocumentToMarkdown(doc);
    const words = md.match(WORD_RE) ?? [];
    expect(words.length).toBeGreaterThan(2500);
    expect(md).toMatch(/^#+ /m);
    expect(md).toMatch(/\| --- \|/);
  });

  it('diffFlowDocuments detects inserted and deleted words on a modified english-en.docx', () => {
    const bytes = new Uint8Array(readFileSync(resolve(CORPUS_DIR, 'english-en.docx')));
    const before = parseDocument(bytes) as FlowDocumentIR;
    const after = structuredClone(before);

    const section = after.sections[0]!;
    const firstPara = section.blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph');
    expect(firstPara).toBeDefined();
    const run = firstPara!.children.find((c): c is Extract<InlineNode, { kind: 'text' }> => c.kind === 'text');
    expect(run).toBeDefined();
    const original = run!.text;
    run!.text = `${original} INSERTEDWORD`;

    const beforeWithExtra = structuredClone(before);
    const sectionB = beforeWithExtra.sections[0]!;
    sectionB.blocks.push(para('DELETEDPARAGRAPHONLY'));

    const diff = diffFlowDocuments(beforeWithExtra, after);
    expect(diff.stats.addedWords).toBeGreaterThanOrEqual(1);
    expect(diff.stats.removedWords).toBeGreaterThanOrEqual(1);

    const allTokenText = diff.blocks
      .flatMap((b) => b.tokens ?? [])
      .map((t) => t.text)
      .join(' ');
    const mdRemoved = diff.blocks.filter((b) => b.kind === 'removed').map((b) => b.beforeText ?? '').join(' ');
    const haystack = `${allTokenText} ${mdRemoved} ${diff.blocks.map((b) => b.afterText ?? '').join(' ')}`;
    expect(haystack).toMatch(/INSERTEDWORD/);
    expect(haystack).toMatch(/DELETEDPARAGRAPHONLY/);
  });

  it('preserves punctuation and table-cell separators losslessly in modified diffs', () => {
    const a = flowFromBlocks([para('8u | 8u — Hello, world! (2025)')]);
    const b = flowFromBlocks([para('8u | 9v — Hello, world! (2026)')]);
    const diff = diffFlowDocuments(a, b);
    expect(diff.blocks).toHaveLength(1);
    expect(diff.blocks[0]?.kind).toBe('modified');
    expect(reconstructBefore(diff.blocks)).toBe('8u | 8u — Hello, world! (2025)');
    expect(reconstructAfter(diff.blocks)).toBe('8u | 9v — Hello, world! (2026)');
  });
});