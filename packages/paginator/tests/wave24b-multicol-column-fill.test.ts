/**
 * Wave 24B — multi-column column-fill: non-keepLines paragraphs must split at a
 * line boundary when footnotes reserve the bottom of column 1, and a heading
 * that is not the first block of column 2 must keep its spaceBefore.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BlockNode, FlowDocumentIR, PageSetup, ParagraphBlock } from '@office-document-viewer/core';
import { parseDocument } from '@office-document-viewer/core';
import {
  createHeuristicMeasureAdapter,
  paginateDocument,
  paragraphPlainText,
  type MeasureAdapter,
} from '../src/index.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const PUBLIC_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');

const setup = (heightPt: number, extra: Partial<PageSetup> = {}): PageSetup => ({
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

function linesOf(p: ParagraphBlock): number[] {
  const t = paragraphPlainText(p);
  if (t.startsWith('longbody')) return Array.from({ length: 12 }, () => 10);
  if (t.startsWith('keepbody')) return Array.from({ length: 12 }, () => 10);
  if (t.startsWith('2.4')) return [16];
  return [20];
}

const measure: MeasureAdapter = {
  measureParagraphLineHeightsPt: (p) => linesOf(p),
  measureBlockHeightPt: (p) => {
    if (p.kind !== 'paragraph') return p.kind === 'table' ? p.rows.length * 20 : 0;
    return (p.style.spaceBeforePt ?? 0) + linesOf(p).reduce((a, h) => a + h, 0) + (p.style.spaceAfterPt ?? 0);
  },
  measureTableRowHeightPt: () => 20,
};

const para = (
  t: string,
  hints: ParagraphBlock['pagination'] = {},
  extra: Partial<ParagraphBlock> = {},
): ParagraphBlock => ({
  kind: 'paragraph',
  style: extra.style ?? {},
  pagination: hints,
  children: extra.children ?? [{ kind: 'text', text: t, style: {} }],
  ...extra,
});

function doc(
  blocks: BlockNode[],
  heightPt = 252,
  extra: { columns?: number; footnotes?: FlowDocumentIR['footnotes'] } = {},
): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [
      {
        id: 's',
        pageSetup: setup(heightPt, {
          columns: extra.columns ?? 2,
          columnGapPt: 18,
        }),
        blocks,
      },
    ],
    footnotes: extra.footnotes ?? {},
  };
}

function loadPaginated(name: string) {
  const path = resolve(PUBLIC_DOCS, name);
  if (!existsSync(path)) return null;
  const ir = parseDocument(new Uint8Array(readFileSync(path)));
  if (ir.kind !== 'flow') return null;
  return paginateDocument(ir, createHeuristicMeasureAdapter());
}

describe('Wave 24B multi-column footnote column-fill', () => {
  it('splits a non-keepLines multi-line paragraph across columns instead of leaving a void above footnotes', () => {
    const lead: ParagraphBlock = {
      ...para('lead-fn'),
      children: [
        { kind: 'text', text: 'lead-fn', style: {} },
        { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' },
      ],
    };
    const blocks: BlockNode[] = [
      lead,
      para('a'),
      para('b'),
      para('c'),
      para('longbody '.repeat(40).trim()),
      para('2.4 Heading', {}, { style: { spaceBeforePt: 24, spaceAfterPt: 0 } }),
      para('after-a'),
      para('after-b'),
    ];
    const r = paginateDocument(
      doc(blocks, 252, {
        columns: 2,
        footnotes: {
          n1: { id: 'n1', kind: 'footnote', blocks: [para('A long footnote occupying column 1.')] },
        },
      }),
      measure,
    );
    const page = r.pages[0]!;
    const slice = page.slices?.find((s) => s.columnFootnoteSplitIndex !== undefined);
    expect(slice).toBeDefined();
    const splitAt = slice!.columnFootnoteSplitIndex!;
    expect(splitAt).toBeGreaterThan(0);
    expect(splitAt).toBeLessThan(slice!.blocks.length);

    const col1 = slice!.blocks.slice(0, splitAt);
    const col2 = slice!.blocks.slice(splitAt);
    const longParts = slice!.blocks.filter(
      (b): b is ParagraphBlock => b.kind === 'paragraph' && paragraphPlainText(b).includes('longbody'),
    );
    expect(longParts.length).toBeGreaterThanOrEqual(2);
    expect(col1.some((b) => b.kind === 'paragraph' && paragraphPlainText(b).includes('longbody'))).toBe(true);
    expect(col2.some((b) => b.kind === 'paragraph' && paragraphPlainText(b).includes('longbody'))).toBe(true);

    const headingIdx = slice!.blocks.findIndex(
      (b) => b.kind === 'paragraph' && paragraphPlainText(b).startsWith('2.4'),
    );
    expect(headingIdx).toBeGreaterThan(splitAt);
    const heading = slice!.blocks[headingIdx];
    expect(heading?.kind).toBe('paragraph');
    if (heading?.kind === 'paragraph') {
      expect(heading.style.spaceBeforePt).toBe(24);
    }
  });

  it('does not split a keepLines paragraph at the column-1 footnote boundary', () => {
    const lead: ParagraphBlock = {
      ...para('lead-fn'),
      children: [
        { kind: 'text', text: 'lead-fn', style: {} },
        { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' },
      ],
    };
    const kept = para('keepbody '.repeat(40).trim(), { keepLines: true });
    const blocks: BlockNode[] = [lead, para('a'), para('b'), kept, para('tail')];
    const r = paginateDocument(
      doc(blocks, 252, {
        columns: 2,
        footnotes: {
          n1: { id: 'n1', kind: 'footnote', blocks: [para('Footnote occupying column 1.')] },
        },
      }),
      measure,
    );
    const page = r.pages[0]!;
    const slice = page.slices?.find((s) => s.columnFootnoteSplitIndex !== undefined);
    expect(slice).toBeDefined();
    const keepParts = slice!.blocks.filter(
      (b): b is ParagraphBlock => b.kind === 'paragraph' && paragraphPlainText(b).includes('keepbody'),
    );
    expect(keepParts).toHaveLength(1);
    expect(paragraphPlainText(keepParts[0]!)).toBe(paragraphPlainText(kept));
  });
});

describe('Wave 24B flagship page-count guardrails', () => {
  it('IEEE two-column stays at 6 pages', () => {
    const result = loadPaginated('ieee-transactions-two-column.docx');
    if (result === null) return;
    expect(result.pages.length).toBe(6);
  });

  it('Hart thesis DOCX stays at 30 pages', () => {
    const result = loadPaginated('hart-natural-law-thesis.docx');
    if (result === null) return;
    expect(result.pages.length).toBe(30);
  });

  it('BME engineering thesis stays at 29 pages', () => {
    const result = loadPaginated('bme-engineering-thesis.docx');
    if (result === null) return;
    expect(result.pages.length).toBe(29);
  });

  it('UCL thesis template stays at 47 physical / 33 content pages', () => {
    const result = loadPaginated('ucl-thesis-template.docx');
    if (result === null) return;
    expect(result.pages.length).toBe(47);
    expect(result.contentPageCount).toBe(33);
  });
});
