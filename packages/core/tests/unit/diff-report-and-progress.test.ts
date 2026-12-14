import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  diffFlowDocuments,
  exportDiffToHtmlReport,
  parseDocument,
  parseDocumentWithProgress,
  DocumentParseError,
  type BlockNode,
  type FlowDocumentIR,
  type ParagraphBlock,
  type ParseProgressEvent,
  type TableBlock,
} from '../../src/index.js';

const CORPUS_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus');

const pageSetup = {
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

const para = (text: string, extra: Partial<ParagraphBlock> = {}): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children: [{ kind: 'text', text, style: {} }],
  ...extra,
});

const table = (rows: readonly (readonly string[])[]): TableBlock => ({
  kind: 'table',
  columnWidthsPt: (rows[0] ?? []).map(() => 100),
  rows: rows.map((cells, ri) => ({
    isHeader: ri === 0,
    cantSplit: false,
    cells: cells.map((text) => ({ colSpan: 1, rowSpan: 1, blocks: [para(text)] })),
  })),
} as unknown as TableBlock);

const flow = (...sections: BlockNode[][]): FlowDocumentIR => ({
  kind: 'flow',
  format: 'docx',
  metadata: {},
  fonts: [],
  detectedScripts: [],
  assets: {},
  diagnostics: [],
  sections: sections.map((blocks, i) => ({ id: `s${i + 1}`, pageSetup, blocks })),
  footnotes: {},
});

describe('diffFlowDocuments — table awareness', () => {
  const base = flow([para('Intro paragraph'), table([['Name', 'Qty'], ['Apple', '3'], ['Pear', '4']]), para('Outro')]);
  const revision = flow([para('Intro paragraph'), table([['Name', 'Qty'], ['Apple', '5'], ['Plum', '7']]), para('Outro')]);

  it('annotates table-row blocks while keeping paragraph blocks backwards compatible', () => {
    const diff = diffFlowDocuments(base, revision);
    const rows = diff.blocks.filter((b) => b.blockKind === 'table');
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const b of rows) {
      expect(b.sectionIndex).toBe(0);
      expect(b.tableRows).toHaveLength(1);
    }
    const unchanged = rows.find((b) => b.beforeText === 'Name | Qty');
    expect(unchanged?.kind).toBe('unchanged');
    expect(unchanged?.tableRows?.[0]).toEqual({ status: 'unchanged', baseCells: ['Name', 'Qty'], revisionCells: ['Name', 'Qty'] });
    const modified = rows.find((b) => b.kind === 'modified');
    expect(modified?.tableRows?.[0]).toEqual({ status: 'modified', baseCells: ['Apple', '3'], revisionCells: ['Apple', '5'] });
    const paragraphs = diff.blocks.filter((b) => b.blockKind === 'paragraph');
    expect(paragraphs.map((b) => b.beforeText)).toEqual(['Intro paragraph', 'Outro']);
  });

  it('reports added and removed rows with one-sided cells and tracks the section index', () => {
    const a = flow([para('A')], [table([['x', 'y']])]);
    const b = flow([para('A')], [table([['x', 'y'], ['new', 'row']])]);
    const diff = diffFlowDocuments(a, b);
    const added = diff.blocks.find((blk) => blk.kind === 'added');
    expect(added).toMatchObject({ blockKind: 'table', sectionIndex: 1, tableRows: [{ status: 'added', revisionCells: ['new', 'row'] }] });
    expect(added?.tableRows?.[0]?.baseCells).toBeUndefined();
    const reverse = diffFlowDocuments(b, a).blocks.find((blk) => blk.kind === 'removed');
    expect(reverse).toMatchObject({ blockKind: 'table', sectionIndex: 1, tableRows: [{ status: 'removed', baseCells: ['new', 'row'] }] });
  });
});

describe('exportDiffToHtmlReport', () => {
  it('renders telemetry, redlines and table rows in a self-contained document', () => {
    const base = flow([para('Heading text', { headingLevel: 1 }), para('The quick brown fox'), table([['k', 'v'], ['one', '1']])]);
    const revision = flow([para('Heading text', { headingLevel: 1 }), para('The quick red fox jumps'), table([['k', 'v'], ['one', '2'], ['two', '3']])]);
    const html = exportDiffToHtmlReport(diffFlowDocuments(base, revision), { baseTitle: 'v1.docx', revisionTitle: 'v2.docx' });
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<title>Redline: v1.docx → v2.docx</title>');
    expect(html).toContain('class="telemetry"');
    expect(html).toContain('@media print');
    expect(html).toContain('<h1 class="block block-unchanged">Heading text</h1>');
    expect(html).toMatch(/<del>[^<]*brown[^<]*<\/del>/);
    expect(html).toMatch(/<ins>[^<]*red[^<]*<\/ins>/);
    expect(html).toContain('<table class="redline">');
    expect(html).toContain('class="row-added"');
    expect(html).toContain('class="row-modified"');
    expect(html).not.toMatch(/<script|<link|<img|src=|href=/i);
  });

  it('escapes every piece of user-controlled text', () => {
    const evil = '<img src=x onerror=alert(1)> & "quoted"';
    const html = exportDiffToHtmlReport(diffFlowDocuments(flow([para(`old ${evil}`)]), flow([para(`new ${evil}`), table([[evil]])])), {
      baseTitle: evil,
      revisionTitle: '</title><script>alert(2)</script>',
    });
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('</title><script>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quoted&quot;');
  });

  it('handles empty diffs and default titles', () => {
    const html = exportDiffToHtmlReport(diffFlowDocuments(flow([]), flow([])));
    expect(html).toContain('Both documents are empty.');
    expect(html).toContain('Base document → Revision');
  });

  it('works on real documents', () => {
    const doc = parseDocument(new Uint8Array(readFileSync(resolve(CORPUS_DIR, 'english-en.docx')))) as FlowDocumentIR;
    const html = exportDiffToHtmlReport(diffFlowDocuments(doc, doc));
    expect(html).toContain('Change density');
    expect(html).toContain('<span class="value">0%</span>');
  });
});

describe('parseDocumentWithProgress', () => {
  const bytes = new Uint8Array(readFileSync(resolve(CORPUS_DIR, 'english-en.docx')));

  it('emits ordered unzip → detect → parse → complete events with monotonic fractions and the same result as parseDocument', () => {
    const events: ParseProgressEvent[] = [];
    const doc = parseDocumentWithProgress(bytes, {}, (e) => events.push(e));
    expect(events.map((e) => e.phase)).toEqual(['unzip', 'unzip', 'detect', 'detect', 'parse', 'parse', 'complete']);
    expect(events[0]?.fraction).toBe(0);
    expect(events.at(-1)).toEqual({ phase: 'complete', fraction: 1 });
    for (let i = 1; i < events.length; i++) expect(events[i]!.fraction).toBeGreaterThanOrEqual(events[i - 1]!.fraction);
    expect(events.find((e) => e.phase === 'detect' && e.detail === 'docx')).toBeDefined();
    expect(doc).toEqual(parseDocument(bytes));
  });

  it('works without a callback and ignores a throwing callback', () => {
    expect(parseDocumentWithProgress(bytes).kind).toBe('flow');
    expect(parseDocumentWithProgress(bytes, {}, () => { throw new Error('observer bug'); }).kind).toBe('flow');
  });

  it('propagates parse errors without emitting complete', () => {
    const events: ParseProgressEvent[] = [];
    expect(() => parseDocumentWithProgress(new Uint8Array([1, 2, 3]), {}, (e) => events.push(e))).toThrow(DocumentParseError);
    expect(events.some((e) => e.phase === 'complete')).toBe(false);
  });
});
