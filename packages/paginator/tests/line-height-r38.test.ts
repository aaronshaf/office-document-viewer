import { describe, expect, it } from 'vitest';
import {
  naturalFontLineFactor,
  snapLineHeightToGridPt,
  type FlowDocumentIR,
  type InlineNode,
  type PageSetup,
  type ParagraphBlock,
} from '@office-document-viewer/core';
import {
  createHeuristicMeasureAdapter,
  paginateDocument,
  type LineHeightContext,
} from '../src/index.js';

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

const m = createHeuristicMeasureAdapter();

const para = (
  text: string,
  style: ParagraphBlock['style'] = {},
  children?: readonly InlineNode[],
): ParagraphBlock => ({
  kind: 'paragraph',
  style,
  pagination: {},
  children: children ?? [{ kind: 'text', text, style: {} }],
});

describe('line-height R38 paginator physics', () => {
  it('naturalFontLineFactor per font family and noLeading', () => {
    expect(naturalFontLineFactor('Calibri')).toBe(1.22);
    expect(naturalFontLineFactor('Times New Roman')).toBe(1.15);
    expect(naturalFontLineFactor('Times New Roman', true)).toBe(1);
  });

  it('exact clips tall inline image to lineHeightPt', () => {
    const p = para('x', { lineHeightRule: 'exact', lineHeightPt: 14 }, [
      { kind: 'text', text: 'x', style: { fontSizePt: 11 } },
      { kind: 'image', widthPt: 40, heightPt: 80 },
    ]);
    expect(m.measureParagraphLineHeightsPt(p, 400)).toEqual([14]);
  });

  it('exact clips tall font run strictly to lineHeightPt', () => {
    const p = para('x', { lineHeightRule: 'exact', lineHeightPt: 12 }, [
      { kind: 'text', text: 'x', style: { fontSizePt: 36 } },
    ]);
    expect(m.measureParagraphLineHeightsPt(p, 400)).toEqual([12]);
  });

  it('atLeast floors small text and expands for tall inline content', () => {
    const small = para('hi', { lineHeightRule: 'atLeast', lineHeightPt: 18 }, [
      { kind: 'text', text: 'hi', style: { fontSizePt: 8 } },
    ]);
    expect(m.measureParagraphLineHeightsPt(small, 400)[0]).toBe(18);

    const tall = para('x', { lineHeightRule: 'atLeast', lineHeightPt: 14 }, [
      { kind: 'image', widthPt: 20, heightPt: 50 },
    ]);
    expect(m.measureParagraphLineHeightsPt(tall, 400)[0]).toBeGreaterThanOrEqual(50);
  });

  it('snapLineHeightToGridPt with section lineGridPitchPt', () => {
    const ctx: LineHeightContext = { lineGridPitchPt: 18 };
    const p = para('one line', {}, [{ kind: 'text', text: 'one line', style: { fontSizePt: 11 } }]);
    const snapped = m.measureParagraphLineHeightsPt(p, 400, ctx)[0]!;
    expect(snapped).toBe(snapLineHeightToGridPt(11 * naturalFontLineFactor(), 18));

    const optedOut = para('one line', { snapToGrid: false });
    const raw = m.measureParagraphLineHeightsPt(optedOut, 400, ctx)[0]!;
    expect(raw).toBe(11 * naturalFontLineFactor());
  });

  it('lineSpacingExtraPt adds height per line', () => {
    const base = para('aa bb cc', {}, [{ kind: 'text', text: 'aa bb cc', style: { fontSizePt: 11 } }]);
    const extra = para('aa bb cc', { lineSpacingExtraPt: 4 });
    const baseHeights = m.measureParagraphLineHeightsPt(base, 80);
    const extraHeights = m.measureParagraphLineHeightsPt(extra, 80);
    expect(extraHeights.length).toBe(baseHeights.length);
    for (let i = 0; i < baseHeights.length; i++) {
      expect(extraHeights[i]! - baseHeights[i]!).toBeCloseTo(4, 4);
    }
  });

  it('compat.suppressTopSpacing trims auto multiplier leading on first line at page top', () => {
    const doc: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      compat: { suppressTopSpacing: true },
      sections: [
        {
          id: 's',
          pageSetup: setup(120),
          blocks: [para('only', { lineHeight: 2 })],
        },
      ],
      footnotes: {},
    };
    const normal = paginateDocument(
      { ...doc, compat: undefined },
      m,
    );
    const suppressed = paginateDocument(doc, m);
    const normalH = m.measureBlockHeightPt(doc.sections[0]!.blocks[0]!, 468);
    const topCtx: LineHeightContext = { suppressTopAutoLeading: true };
    const suppressedH = m.measureBlockHeightPt(doc.sections[0]!.blocks[0]!, 468, topCtx);
    expect(suppressedH).toBeLessThan(normalH);
    expect(suppressed.pages.length).toBeLessThanOrEqual(normal.pages.length);
  });
});