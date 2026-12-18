import { describe, expect, it } from 'vitest';

import {
  computeLineFeatures,
  CTX_FEATURE_NAMES,
  DOCHIST_FEATURE_NAMES,
  staticLineFeatureNames,
} from '../src/model/lineFeatures.js';
import { LINE_ROLE_LABELS } from '../src/model/lineRoleLabels.js';
import type { DocumentLineRoleAnalysis } from '../src/model/lineRoleInference.js';
import type { PdfA11yPageInput } from '../src/types.js';

describe('lineFeatures', () => {
  it('includes heuristic one-hot names', () => {
    const names = staticLineFeatureNames();
    for (const label of LINE_ROLE_LABELS) {
      expect(names).toContain(`heur_${label}`);
    }
  });

  it('computes numeric features for a synthetic line', () => {
    const page: PdfA11yPageInput = {
      pageNumber: 1,
      widthPt: 612,
      heightPt: 792,
      spans: [
        {
          id: '1:0',
          text: 'Introduction',
          xPt: 72,
          yPt: 700,
          widthPt: 200,
          fontSizePt: 18,
          bold: true,
        },
      ],
    };
    const line = {
      y: 700,
      x0: 72,
      x1: 272,
      size: 18,
      spans: page.spans,
      text: 'Introduction',
      dir: 'ltr' as const,
      rotated: false,
      isMono: false,
      isArtifact: false,
    };
    const analysis: DocumentLineRoleAnalysis = {
      bodySizePt: 11,
      pageLines: [[line]],
      rolesByPage: [[{ label: 'h1', confidence: 0.9 }]],
      headingTiers: [{ size: 18, bold: true, level: 1 }],
      tableSpanIds: new Set(),
      pages: [page],
    };
    const feats = computeLineFeatures({
      analysis,
      pageIndex: 0,
      lineIndex: 0,
      role: { label: 'h1', confidence: 0.9 },
      textKeyCounts: new Map([['introduction', 1]]),
    });
    expect(feats.fontSizeRatioToBody).toBeGreaterThan(1);
    expect(feats.isBold).toBe(1);
    expect(feats.heur_h1).toBe(1);
    expect(feats.heur_body).toBe(0);
  });

  it('computes document-level tier features and ignores outlines unless present', () => {
    const mk = (id: string, text: string, y: number, size: number, bold: boolean) => ({
      id,
      text,
      xPt: 72,
      yPt: y,
      widthPt: 200,
      fontSizePt: size,
      bold,
    });
    const spans = [
      mk('a', 'Big Title', 60, 24, true),
      mk('b', 'Section One', 120, 16, true),
      mk('c', 'body line one with several words in it', 160, 11, false),
      mk('d', 'body line two with several words in it', 175, 11, false),
      mk('e', 'body line three with several words in it', 190, 11, false),
      mk('f', 'small print', 700, 8, false),
    ];
    const page: PdfA11yPageInput = { pageNumber: 1, widthPt: 612, heightPt: 792, spans };
    const lines = spans.map((s) => ({
      y: s.yPt,
      x0: 72,
      x1: 272,
      size: s.fontSizePt,
      spans: [s],
      text: s.text,
      dir: 'ltr' as const,
      rotated: false,
      isMono: false,
      isArtifact: false,
    }));
    const base: DocumentLineRoleAnalysis = {
      bodySizePt: 11,
      pageLines: [lines],
      rolesByPage: [lines.map(() => ({ label: 'body' as const, confidence: 0.5 }))],
      headingTiers: [],
      tableSpanIds: new Set(),
      pages: [page],
    };
    const f = (a: DocumentLineRoleAnalysis, i: number) =>
      computeLineFeatures({ analysis: a, pageIndex: 0, lineIndex: i, role: { label: 'body', confidence: 0.5 }, textKeyCounts: new Map() });

    const title = f(base, 0);
    const section = f(base, 1);
    const body = f(base, 2);
    expect(title.doc_pageCount).toBe(1);
    expect(title.doc_bodySizePt).toBe(11);
    expect(title.doc_minSizeRatio).toBeCloseTo(8 / 11);
    expect(title.doc_secondSizeRatio).toBeCloseTo(1);
    expect(title.doc_sizeTierCount).toBe(4);
    expect(title.doc_headingTierCount).toBe(2);
    expect(title.headingTierRank).toBe(1);
    expect(section.headingTierRank).toBe(2);
    expect(section.headingTierRankFromBottom).toBe(1);
    expect(body.headingTierRank).toBeNull();
    expect(title.sizeTierRank).toBe(1);
    expect(title.doc_page1AboveBodyFrac).toBeCloseTo(2 / 6);
    expect(title.outline_docHasOutline).toBe(0);
    expect(title.outline_matchesEntry).toBe(0);
    expect(title.outline_entryLevel).toBeNull();

    const withOutline = {
      ...base,
      outline: [{ title: 'Section  One', level: 2, pageNumber: 1 }],
    };
    const hit = f(withOutline, 1);
    expect(hit.outline_docHasOutline).toBe(1);
    expect(hit.outline_matchesEntry).toBe(1);
    expect(hit.outline_entryLevel).toBe(2);
    expect(f(withOutline, 0).outline_matchesEntry).toBe(0);
  });

  it('computes neighbour (ctx_) and document size-histogram (dh_) features', () => {
    const mk = (id: string, text: string, y: number, size: number, bold: boolean, x = 72, fontFamily = 'Times') => ({
      id,
      text,
      xPt: x,
      yPt: y,
      widthPt: 200,
      fontSizePt: size,
      bold,
      fontFamily,
    });
    // page 1: title, 3 body lines (14pt pitch, last one indented), then a bold heading; page 2: a single body line
    const spans1 = [
      mk('a', 'Big Title', 60, 24, true, 72, 'Arial'),
      mk('b', 'body line one with several words in it', 100, 11, false),
      mk('c', 'body line two with several words in it', 114, 11, false),
      mk('d', 'body line three with several words in it', 128, 11, false, 90),
      mk('e', 'Section', 170, 11, true, 72, 'Arial'),
    ];
    const spans2 = [mk('f', 'body line on page two words', 80, 11, false)];
    const toLines = (spans: typeof spans1) =>
      spans.map((s) => ({
        y: s.yPt,
        x0: s.xPt,
        x1: s.xPt + 200,
        size: s.fontSizePt,
        spans: [s],
        text: s.text,
        dir: 'ltr' as const,
        rotated: false,
        isMono: false,
        isArtifact: false,
      }));
    const pages: PdfA11yPageInput[] = [
      { pageNumber: 1, widthPt: 600, heightPt: 800, spans: spans1 },
      { pageNumber: 2, widthPt: 600, heightPt: 800, spans: spans2 },
    ];
    const analysis: DocumentLineRoleAnalysis = {
      bodySizePt: 11,
      pageLines: [toLines(spans1), toLines(spans2)],
      rolesByPage: [spans1.map(() => ({ label: 'body' as const, confidence: 0.5 })), [{ label: 'body' as const, confidence: 0.5 }]],
      headingTiers: [],
      tableSpanIds: new Set(),
      pages,
    };
    const f = (p: number, i: number) =>
      computeLineFeatures({ analysis, pageIndex: p, lineIndex: i, role: { label: 'body', confidence: 0.5 }, textKeyCounts: new Map() });

    const title = f(0, 0);
    expect(title.ctx_isFirstOnPage).toBe(1);
    expect(title.ctx_prevSizeRatio).toBeNull();
    expect(title.ctx_nextSizeRatio).toBeCloseTo(11 / 24);
    expect(title.ctx_nextBoldDelta).toBe(1);
    expect(title.ctx_nextSameFamily).toBe(0);
    expect(title.ctx_distFromFirstLine).toBe(0);
    // body line pitch is 14pt (3 consecutive body-size lines on page 1, none elsewhere)
    const second = f(0, 2);
    expect(second.ctx_gapAboveLH).toBeCloseTo(1);
    expect(second.ctx_gapBelowLH).toBeCloseTo(1);
    expect(second.ctx_prevSameFamily).toBe(1);
    expect(second.ctx_distFromFirstLine).toBeCloseTo((114 - 60) / 800);
    expect(f(0, 3).ctx_indentDeltaPrev).toBeCloseTo((90 - 72) / 600);
    const heading = f(0, 4);
    expect(heading.ctx_gapAboveLH).toBeCloseTo((170 - 128) / 14);
    expect(heading.ctx_gapBelowLH).toBeNull();
    expect(heading.ctx_isLastOnPage).toBe(1);
    expect(heading.ctx_prevBoldDelta).toBe(1);
    // page 2 starts fresh: no neighbour carried over from page 1
    expect(f(1, 0).ctx_isFirstOnPage).toBe(1);
    expect(f(1, 0).ctx_prevSizeRatio).toBeNull();
    // document histogram: sizes {24, 11}; 5 of 6 lines are 11pt; clusters (24,bold) (11,bold) (11,regular)
    expect(title.dh_sizeRank).toBe(1);
    expect(second.dh_sizeRank).toBe(2);
    expect(title.dh_distinctSizes).toBe(2);
    expect(title.dh_distinctSizesAboveBody).toBe(1);
    expect(second.dh_sizeLineFrac).toBeCloseTo(5 / 6);
    expect(title.dh_clusterRank).toBe(1);
    expect(heading.dh_clusterRank).toBe(2);
    expect(second.dh_clusterRank).toBe(3);
    expect(second.dh_clusterLineFrac).toBeCloseTo(4 / 6);
    for (const n of [...CTX_FEATURE_NAMES, ...DOCHIST_FEATURE_NAMES]) expect(staticLineFeatureNames()).toContain(n);
    expect(Object.keys(title)).toEqual(expect.arrayContaining([...CTX_FEATURE_NAMES, ...DOCHIST_FEATURE_NAMES]));
  });

  it('puts the code class last in the label order', () => {
    expect(LINE_ROLE_LABELS[LINE_ROLE_LABELS.length - 1]).toBe('code');
    expect(LINE_ROLE_LABELS[13]).toBe('other');
    expect(staticLineFeatureNames()).toContain('heur_code');
  });
});
