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
});