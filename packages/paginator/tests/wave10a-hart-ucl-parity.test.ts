/**
 * Wave 10 Track 10A — Hart / UCL visual & pagination parity.
 *
 * Spec anchors:
 * - ECMA-376 Part 1 §17.6.22 `w:sectPr/@w:type="oddPage"` verso pads (LibreOffice PDF omits them
 *   unless print/duplex `ExportPlaceholders` is on).
 * - §17.3.1.38 right-aligned TOC tabs wrap the title, not the page-number column.
 * - §17.3.2.35 `w:spacing` letter-spacing, §17.3.2.40 `w:caps` / `w:smallCaps`.
 * - §17.4.38 / §17.10.4 trailing empty paragraph after a header/footer table is 0pt flow.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type FlowDocumentIR,
  type InlineNode,
  type ParagraphBlock,
} from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '../src/index.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const PUBLIC_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');

function loadFlow(name: string): FlowDocumentIR | null {
  const path = resolve(PUBLIC_DOCS, name);
  if (!existsSync(path)) return null;
  const ir = parseDocument(new Uint8Array(readFileSync(path)));
  return ir.kind === 'flow' ? ir : null;
}

function paginatePublic(name: string) {
  const ir = loadFlow(name);
  if (ir === null) return null;
  return { ir, result: paginateDocument(ir, createHeuristicMeasureAdapter()) };
}

function inlineText(nodes: readonly InlineNode[]): string {
  return nodes
    .map((n) => {
      if (n.kind === 'text') return n.text;
      if (n.kind === 'hyperlink') return inlineText(n.children);
      if (n.kind === 'field') return n.fallbackText;
      return '';
    })
    .join('');
}

function paragraphText(p: ParagraphBlock): string {
  return inlineText(p.children).replace(/\s+/g, ' ').trim();
}

function firstParagraphText(blocks: readonly { kind: string }[]): string {
  const first = blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph');
  return first === undefined ? '' : paragraphText(first);
}

const para = (
  children: readonly InlineNode[],
  style: ParagraphBlock['style'] = {},
): ParagraphBlock => ({
  kind: 'paragraph',
  style,
  pagination: {},
  children,
});

const m = createHeuristicMeasureAdapter();

describe('Wave 10A flagship page-count guardrails', () => {
  it('holds Hart DOCX and ODT at 30 content pages with INTRODUCTION on page 2', () => {
    for (const name of ['hart-natural-law-thesis.docx', 'hart-natural-law-thesis.odt'] as const) {
      const loaded = paginatePublic(name);
      if (loaded === null) continue;
      expect(loaded.result.pages.length, name).toBe(30);
      expect(loaded.result.contentPageCount, name).toBe(30);
      expect(firstParagraphText(loaded.result.pages[1]?.blocks ?? [])).toMatch(/^0\.INTRODUCTION/);
      expect(loaded.result.pages[1]?.footnoteIds ?? []).toEqual(expect.arrayContaining(['fn1', 'fn2', 'fn3']));
    }
  });

  it('keeps UCL physical oddPage pads while counting 33 content pages (LO PDF is 38 without ExportPlaceholders)', () => {
    const loaded = paginatePublic('ucl-thesis-template.docx');
    if (loaded === null) return;
    const { ir, result } = loaded;
    expect(ir.sections.every((s) => s.pageSetup.sectionType === 'oddPage')).toBe(true);
    const blanks = result.pages.filter((p) => p.blocks.length === 0);
    expect(result.pages.length).toBe(47);
    expect(result.contentPageCount).toBe(33);
    expect(blanks.length).toBe(14);
    expect(firstParagraphText(result.pages[1]?.blocks ?? [])).toMatch(/^Preface/);
  });

  it('does not regress BME, Writer thesis, floating-wrap, or contextual-sections page counts', () => {
    const expected: Record<string, number> = {
      'bme-engineering-thesis.docx': 29,
      'libreoffice-thesis.odt': 28,
      'lo-odt-floating-wrap.odt': 1,
      'lo-odt-contextual-sections.odt': 2,
    };
    for (const [name, pages] of Object.entries(expected)) {
      const loaded = paginatePublic(name);
      if (loaded === null) continue;
      expect(loaded.result.pages.length, name).toBe(pages);
      expect(loaded.result.contentPageCount, name).toBe(pages);
    }
  });
});

describe('Wave 10A ODT header trailing empty paragraph (ODF master-page / §17.4.38)', () => {
  it('strips the schema carrier empty text:p after a header table so it does not inflate dynamic-spacing', () => {
    const ir = loadFlow('hart-natural-law-thesis.odt');
    if (ir === null) return;
    const header = ir.sections[0]?.header?.defaultBlocks ?? [];
    expect(header.length).toBeGreaterThan(0);
    expect(header[header.length - 1]?.kind).toBe('table');
    expect(header.some((b) => b.kind === 'paragraph')).toBe(false);
  });
});

describe('Wave 10A heuristic wrap: caps, letter-spacing, right tabs (§17.3.2.40 / §17.3.2.35 / §17.3.1.38)', () => {
  it('widens lowercase source that is displayed with w:caps, but not already-uppercase glyphs', () => {
    const width = 300;
    const sample = 'the minimum contents of natural law in this introduction heading';
    const lower = para([{ kind: 'text', text: sample, style: { fontSizePt: 12, fontFamily: 'Times New Roman' } }]);
    const caps = para([
      {
        kind: 'text',
        text: sample,
        style: { fontSizePt: 12, fontFamily: 'Times New Roman', textTransform: 'uppercase' },
      },
    ]);
    const storedUpper = para([
      {
        kind: 'text',
        text: sample.toUpperCase(),
        style: { fontSizePt: 12, fontFamily: 'Times New Roman', textTransform: 'uppercase' },
      },
    ]);
    expect(m.measureParagraphLineHeightsPt(lower, width)).toHaveLength(1);
    expect(m.measureParagraphLineHeightsPt(caps, width).length).toBeGreaterThan(1);
    expect(m.measureParagraphLineHeightsPt(storedUpper, width).length).toBe(
      m.measureParagraphLineHeightsPt(
        para([
          {
            kind: 'text',
            text: sample.toUpperCase(),
            style: { fontSizePt: 12, fontFamily: 'Times New Roman' },
          },
        ]),
        width,
      ).length,
    );
  });

  it('adds w:spacing letter-spacing into the run advance so tracked text wraps sooner', () => {
    const sample = 'tracked heading that should wrap with spacing';
    const plain = para([{ kind: 'text', text: sample, style: { fontSizePt: 12, fontFamily: 'Times New Roman' } }]);
    const tracked = para([
      {
        kind: 'text',
        text: sample,
        style: { fontSizePt: 12, fontFamily: 'Times New Roman', letterSpacingPt: 1.5 },
      },
    ]);
    expect(m.measureParagraphLineHeightsPt(plain, 280)).toHaveLength(1);
    expect(m.measureParagraphLineHeightsPt(tracked, 280).length).toBeGreaterThan(1);
  });

  it('does not wrap a Writer TOC line whose right tab sits on the content edge', () => {
    const p = para(
      [
        { kind: 'text', text: '1. Introduction', style: { fontSizePt: 12, fontFamily: 'Times New Roman' } },
        { kind: 'tab' },
        { kind: 'text', text: '1', style: { fontSizePt: 12, fontFamily: 'Times New Roman' } },
      ],
      { tabStops: [{ positionPt: 416.7, alignment: 'right', leader: 'dot' }] },
    );
    expect(m.measureParagraphLineHeightsPt(p, 416.7)).toHaveLength(1);
  });

  it('wraps a TOC title before an inset right-aligned page-number tab', () => {
    // ~70 Garamond 12pt letters ≈ 370pt: fits the 400pt content box, not a 360pt right-tab column.
    const title = '1.1 Header – titles should be short, but this one is long enough';
    const p = para(
      [
        { kind: 'text', text: title, style: { fontSizePt: 12, fontFamily: 'Garamond' } },
        { kind: 'tab' },
        { kind: 'text', text: '9', style: { fontSizePt: 12, fontFamily: 'Garamond' } },
      ],
      { tabStops: [{ positionPt: 280, alignment: 'right', leader: 'dot' }] },
    );
    const unconstrained = para([
      { kind: 'text', text: title, style: { fontSizePt: 12, fontFamily: 'Garamond' } },
    ]);
    expect(m.measureParagraphLineHeightsPt(unconstrained, 400)).toHaveLength(1);
    expect(m.measureParagraphLineHeightsPt(p, 400).length).toBeGreaterThan(1);
  });

  it('snaps a left tab to the next explicit stop instead of a 36pt default grid', () => {
    const withStop = para(
      [
        { kind: 'text', text: '1.1', style: { fontSizePt: 12, fontFamily: 'Times New Roman' } },
        { kind: 'tab' },
        { kind: 'text', text: 'Title', style: { fontSizePt: 12, fontFamily: 'Times New Roman' } },
      ],
      { tabStops: [{ positionPt: 20, alignment: 'left' }] },
    );
    const defaultTab = para([
      { kind: 'text', text: '1.1', style: { fontSizePt: 12, fontFamily: 'Times New Roman' } },
      { kind: 'tab' },
      { kind: 'text', text: 'Title', style: { fontSizePt: 12, fontFamily: 'Times New Roman' } },
    ]);
    // Stop at 20pt (just after "1.1") leaves room for "Title"; a 36pt default jump does not.
    expect(m.measureParagraphLineHeightsPt(withStop, 60)).toHaveLength(1);
    expect(m.measureParagraphLineHeightsPt(defaultTab, 60).length).toBeGreaterThan(1);
  });
});
