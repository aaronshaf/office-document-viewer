import { describe, expect, it } from 'vitest';

import type { PdfA11yDocument, PdfA11yDocumentInput } from '../../../packages/pdf-a11y/src/types.js';
import type { A11yGroundTruth } from '../src/a11y/extractGroundTruth.js';
import type { A11yMetrics } from '../src/a11y/metrics.js';
import {
  aggregateRealPdfDocs,
  aggregateRoundTripDocs,
  bytesContainStructTreeRoot,
  collectPredictedAccessibleText,
  meanOf,
  medianOf,
  metricsToRoundTripDoc,
  nonArtifactInputText,
  nonArtifactRetentionRatio,
  nullableCategoryF1,
  percentileOf,
  puaCleanInText,
  type ExternalA11yRoundTripDoc,
  type RealPdfA11yDoc,
  type RoundTripCandidate,
  visualPdfCacheKey,
} from '../src/a11y/runExternalPdfA11y.js';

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

function sampleMetrics(overrides: Partial<A11yMetrics> = {}): A11yMetrics {
  return {
    bodyPreservation: 0.99,
    artifactFalsePositiveRate: 0.01,
    readingOrderTau: 0.95,
    headingF1: 1,
    headingLevelAcc: 1,
    hierarchyValidRate: 1,
    listF1: 1,
    tableF1: 0.5,
    footnoteF1: 1,
    codeF1: 1,
    figurePuaClean: true,
    compositeScore: 0.9,
    ...overrides,
  };
}

const candidate = (overrides: Partial<RoundTripCandidate> = {}): RoundTripCandidate => ({
  id: 'doc-1',
  file: 'sample.docx',
  title: 'Sample',
  format: 'docx',
  sourcePath: '/tmp/sample.docx',
  ...overrides,
});

describe('visualPdfCacheKey', () => {
  it('matches sha256(bytes + newline + soffice version) truncated to 32 hex chars', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const key = visualPdfCacheKey(bytes, 'LibreOffice 24.2.7.2 420(Build:2)');
    expect(key).toHaveLength(32);
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(visualPdfCacheKey(bytes, 'LibreOffice 24.2.7.2 420(Build:2)')).toBe(key);
    expect(visualPdfCacheKey(bytes, 'other-version')).not.toBe(key);
  });
});

describe('nullableCategoryF1 and metricsToRoundTripDoc', () => {
  it('returns null F1 scores when ground truth category is empty', () => {
    expect(nullableCategoryF1(0, 1)).toBeNull();
    expect(nullableCategoryF1(2, 0.75)).toBe(0.75);
  });

  it('maps evaluate metrics to external round-trip doc with nullable structure F1', () => {
    const gt = emptyGt({
      headings: [{ text: 'intro', level: 1 }],
      tables: [{ cells: [], adjacencies: [] }],
    });
    const doc = metricsToRoundTripDoc(candidate(), 12, gt, sampleMetrics());
    expect(doc.headingF1).toBe(1);
    expect(doc.tableF1).toBe(0.5);
    expect(doc.listF1).toBeNull();
    expect(doc.footnoteF1).toBeNull();
    expect(doc.codeF1).toBeNull();
    expect(doc.pages).toBe(12);
  });
});

describe('aggregateRoundTripDocs', () => {
  const docs: ExternalA11yRoundTripDoc[] = [
    {
      id: 'a',
      file: 'a.docx',
      title: 'A',
      format: 'docx',
      pages: 1,
      bodyPreservation: 0.9,
      artifactFalsePositiveRate: 0.1,
      readingOrderTau: 0.8,
      headingF1: 1,
      listF1: null,
      tableF1: null,
      footnoteF1: null,
      codeF1: null,
      figurePuaClean: true,
      compositeScore: 0.85,
    },
    {
      id: 'b',
      file: 'b.odt',
      title: 'B',
      format: 'odt',
      pages: 2,
      bodyPreservation: 1,
      artifactFalsePositiveRate: 0.2,
      readingOrderTau: 1,
      headingF1: null,
      listF1: null,
      tableF1: 0.5,
      footnoteF1: null,
      codeF1: null,
      figurePuaClean: false,
      compositeScore: 0.4,
    },
  ];

  it('computes means, medians, p95 artifact FPR, and weakest docs', () => {
    const agg = aggregateRoundTripDocs(docs, { huge: 1, noCache: 2, other: 0 });
    expect(agg.measured).toBe(2);
    expect(agg.skippedHuge).toBe(1);
    expect(agg.skippedNoCache).toBe(2);
    expect(agg.meanBodyPreservation).toBeCloseTo(0.95);
    expect(agg.medianBodyPreservation).toBeCloseTo(0.95);
    expect(agg.p95ArtifactFpr).toBeCloseTo(0.2);
    expect(agg.puaCleanCount).toBe(1);
    expect(agg.meanHeadingF1).toBe(1);
    expect(agg.meanTableF1).toBe(0.5);
    expect(agg.weakest[0]?.id).toBe('b');
  });
});

describe('nonArtifactRetentionRatio', () => {
  it('returns 1 for empty input text and multiset recall otherwise', () => {
    expect(nonArtifactRetentionRatio('', 'anything')).toBe(1);
    expect(nonArtifactRetentionRatio('abc', 'xxabcyy')).toBe(1);
    expect(nonArtifactRetentionRatio('aab', 'ab')).toBeCloseTo(2 / 3);
  });
});

describe('nonArtifactInputText and PUA helpers', () => {
  it('skips artifact spans when building input text', () => {
    const input: PdfA11yDocumentInput = {
      pages: [
        {
          pageNumber: 1,
          widthPt: 100,
          heightPt: 100,
          spans: [
            { id: 'a', text: 'Body', xPt: 0, yPt: 0, fontSizePt: 12 },
            { id: 'b', text: 'Header', xPt: 0, yPt: 0, fontSizePt: 10, isArtifact: true },
          ],
        },
      ],
    };
    const { text, spanCount, hasTextLayer } = nonArtifactInputText(input);
    expect(spanCount).toBe(2);
    expect(text).toBe('body');
    expect(hasTextLayer).toBe(true);
  });

  it('detects PUA and replacement characters in inferred text', () => {
    expect(puaCleanInText('hello')).toBe(true);
    expect(puaCleanInText(`x${String.fromCodePoint(0xe001)}y`)).toBe(false);
    expect(puaCleanInText('bad\uFFFD')).toBe(false);
  });

  it('collects accessible text from inferred document blocks', () => {
    const pred: PdfA11yDocument = {
      pages: [
        {
          pageNumber: 1,
          widthPt: 100,
          heightPt: 100,
          multiColumn: false,
          blocks: [
            {
              kind: 'heading',
              level: 1,
              text: 'Title',
              inlines: [{ kind: 'text', text: 'Title' }],
              provenance: {
                source: 'inferred',
                confidence: 1,
                rule: 't',
                pageNumber: 1,
                bbox: { x0: 0, y0: 0, x1: 1, y1: 1 },
                spanIds: [],
              },
            },
          ],
          artifacts: [],
          widgets: [],
          figures: [],
          footnotes: [],
          spanOrder: [],
        },
      ],
      summary: {
        source: 'inferred',
        multiColumnPages: 0,
        artifactsFiltered: 0,
        headingsInferred: 1,
        listsInferred: 0,
        tablesInferred: 0,
        codeBlocksInferred: 0,
        footnotesInferred: 0,
        formLabelsInferred: 0,
        figuresInferred: 0,
      },
    };
    expect(collectPredictedAccessibleText(pred)).toContain('title');
  });
});

describe('aggregateRealPdfDocs', () => {
  it('rolls up corpus-level totals and means', () => {
    const docs: RealPdfA11yDoc[] = [
      {
        id: 'p1',
        file: 'one.pdf',
        parsedOk: true,
        inferredOk: true,
        pages: 2,
        originallyTagged: true,
        totalInputSpans: 10,
        hasTextLayer: true,
        nonArtifactRetention: 0.9,
        puaClean: true,
        headingsInferred: 1,
        tablesInferred: 0,
        listsInferred: 0,
        footnotesInferred: 0,
        codeBlocksInferred: 0,
        figuresInferred: 0,
        formLabelsInferred: 0,
        multiColumnPages: 0,
        artifactsFiltered: 1,
      },
      {
        id: 'p2',
        file: 'two.pdf',
        parsedOk: true,
        inferredOk: false,
        pages: 1,
        originallyTagged: false,
        totalInputSpans: 0,
        hasTextLayer: false,
        nonArtifactRetention: 1,
        puaClean: true,
        headingsInferred: 0,
        tablesInferred: 1,
        listsInferred: 2,
        footnotesInferred: 0,
        codeBlocksInferred: 0,
        figuresInferred: 0,
        formLabelsInferred: 0,
        multiColumnPages: 1,
        artifactsFiltered: 0,
      },
    ];
    const summary = aggregateRealPdfDocs(docs);
    expect(summary.totalPdfs).toBe(2);
    expect(summary.parsedOk).toBe(2);
    expect(summary.inferredOk).toBe(1);
    expect(summary.originallyTagged).toBe(1);
    expect(summary.meanTextRetention).toBeCloseTo(0.9);
    expect(summary.totals.tables).toBe(1);
    expect(summary.totals.lists).toBe(2);
  });
});

describe('stats helpers', () => {
  it('computes mean, median, and percentile', () => {
    expect(meanOf([])).toBeNull();
    expect(meanOf([1, 3])).toBe(2);
    expect(medianOf([1, 3, 9])).toBe(3);
    expect(percentileOf([0.1, 0.2, 0.3, 0.4], 95)).toBeCloseTo(0.4);
  });
});

describe('bytesContainStructTreeRoot', () => {
  it('detects tagged PDF marker in raw bytes', () => {
    const tagged = new TextEncoder().encode('%PDF-1.7\n/StructTreeRoot 1 0 R');
    const untagged = new TextEncoder().encode('%PDF-1.7\n/Foo 1 0 R');
    expect(bytesContainStructTreeRoot(tagged)).toBe(true);
    expect(bytesContainStructTreeRoot(untagged)).toBe(false);
  });
});