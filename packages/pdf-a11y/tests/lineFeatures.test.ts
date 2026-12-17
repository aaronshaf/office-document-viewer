import { describe, expect, it } from 'vitest';

import { computeLineFeatures, staticLineFeatureNames } from '../src/model/lineFeatures.js';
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

  it('puts the code class last in the label order', () => {
    expect(LINE_ROLE_LABELS[LINE_ROLE_LABELS.length - 1]).toBe('code');
    expect(LINE_ROLE_LABELS[13]).toBe('other');
    expect(staticLineFeatureNames()).toContain('heur_code');
  });
});
