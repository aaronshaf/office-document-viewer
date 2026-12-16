import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectIRViolations, computeDocumentIntegrity, parseDocument, parsePdf } from '@office-document-viewer/core';
import { describe, expect, it } from 'vitest';

import { checkVendoredFacts, VENDOR_DIR } from '../src/facts/syncFacts.js';
import {
  deepEqual,
  discoverSuiteFiles,
  loadConformanceSuites,
  odvViewerOracle,
  pdfFactProbeDocument,
  runFactsConformance,
  SUITE_FILES,
  UNIMPLEMENTED_PREFIX,
} from '../src/facts/viewerOracle.js';

/**
 * Upstream office-format-facts 33b4e00 (Waves 5-6) vectors whose behaviour has no implementation in packages/*.
 * Each probe throws `UNIMPLEMENTED: <reason>` instead of faking a result. Ratchet: a listed vector must keep
 * throwing, and nothing outside this set may throw UNIMPLEMENTED. Remove an entry only when its runtime lands.
 */
const KNOWN_UPSTREAM_GAPS_WAVE16 = new Set<string>([
  'odf-pdf-deep/odf-geom-if-pos',
  'odf-pdf-deep/odf-geom-if-zero-false',
  'odf-pdf-deep/odf-viewbox-nonpositive-default',
  'odf-pdf-deep/af-simple-sum',
  'odf-pdf-deep/af-simple-avg-floor',
  'odf-pdf-deep/af-simple-min-negative',
  'odf-pdf-deep/fieldmdp-include-miss',
  'odf-pdf-deep/xfa-dynamic-stub',
]);

describe('office-format-facts: vendored snapshot integrity', () => {
  it('matches all UPSTREAM.json SHA-256 checksums', () => {
    const result = checkVendoredFacts();
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('discovers all vendored Lean conformance suites with zero stale entries', () => {
    const onDisk = discoverSuiteFiles();
    expect(onDisk).toEqual([...SUITE_FILES].sort());
    const suites = loadConformanceSuites();
    expect(suites.length).toBe(49);
  });
});

describe('office-format-facts: Lean conformance suites via ODV ViewerOracle', () => {
  const suites = loadConformanceSuites();

  for (const suite of suites) {
    describe(`suite: ${suite.suite}`, () => {
      for (const testCase of suite.cases) {
        const gapId = `${suite.suite}/${testCase.id}`;
        if (KNOWN_UPSTREAM_GAPS_WAVE16.has(gapId)) {
          it(`${testCase.id} (known upstream gap: UNIMPLEMENTED probe)`, () => {
            expect(() => odvViewerOracle.evaluate(suite.suite, testCase.input)).toThrow(UNIMPLEMENTED_PREFIX);
          });
          continue;
        }
        it(testCase.id, () => {
          const actual = odvViewerOracle.evaluate(suite.suite, testCase.input);
          expect(deepEqual(actual, testCase.expected)).toBe(true);
        });
      }
    });
  }

  it('passes 565 of 573 Lean conformance vectors through real code; the 8 remaining are the listed upstream gaps', () => {
    const report = runFactsConformance(odvViewerOracle);
    expect(report.totalCases).toBe(573);
    expect(report.suites.length).toBe(49);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(565);
    expect(report.unimplemented).toBe(KNOWN_UPSTREAM_GAPS_WAVE16.size);
    expect([...report.unimplementedIds].sort()).toEqual([...KNOWN_UPSTREAM_GAPS_WAVE16].sort());
  });

  it('ratchet: every known upstream gap still throws UNIMPLEMENTED (a gap that starts passing must be delisted)', () => {
    const report = runFactsConformance(odvViewerOracle);
    const stillGaps = new Set(report.unimplementedIds);
    for (const gap of KNOWN_UPSTREAM_GAPS_WAVE16) {
      expect(stillGaps.has(gap), `${gap} no longer throws UNIMPLEMENTED`).toBe(true);
    }
  });
});

describe('office-format-facts: PDF facts without Lean vectors, probed through real parsePdf', () => {
  const HELVETICA_WIN_ANSI = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';

  it('pdf.layout.tjTrailingNumericAdjustment: a trailing TJ displacement does not widen the preceding span', () => {
    const trailing = parsePdf(pdfFactProbeDocument('BT /F1 12 Tf 0 0 Td [(Hello) -250] TJ ET', HELVETICA_WIN_ANSI)).pages[0]!
      .textSpans;
    const plain = parsePdf(pdfFactProbeDocument('BT /F1 12 Tf 0 0 Td (Hello) Tj ET', HELVETICA_WIN_ANSI)).pages[0]!.textSpans;
    expect(trailing.map((s) => s.text)).toEqual(['Hello']);
    expect(trailing[0]!.widthPt).toBeCloseTo(plain[0]!.widthPt!, 3);
  });

  it('pdf.encoding.implicitBuiltInAndFirstCodeWidth: omitted /Encoding uses the built-in (StandardEncoding) glyph', () => {
    const spans = parsePdf(
      pdfFactProbeDocument('BT /F1 12 Tf 0 0 Td (\\047) Tj ET', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    ).pages[0]!.textSpans;
    expect(spans.map((s) => s.text)).toEqual(['\u2019']);
  });

  it('pdf.encoding.implicitBuiltInAndFirstCodeWidth: the first code keeps its /Widths entry for a duplicate glyph name', () => {
    const font =
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 65 /LastChar 66 /Widths [500 700] ' +
      '/Encoding << /Type /Encoding /Differences [65 /a 66 /a] >> >>';
    const spans = parsePdf(pdfFactProbeDocument('BT /F1 12 Tf 0 0 Td (A) Tj ET', font)).pages[0]!.textSpans;
    expect(spans.map((s) => s.text)).toEqual(['a']);
    expect(spans[0]!.widthPt).toBeCloseTo((500 / 1000) * 12, 3);
  });
});

describe('office-format-facts: Alloy structural counterexample DOCX fixtures', () => {
  const alloyFixtures = ['alloy-dangling-abstractnum.docx', 'alloy-dangling-basedon.docx'];

  for (const filename of alloyFixtures) {
    it(`${filename} parses cleanly without throwing and passes IR soundness`, () => {
      const bytes = readFileSync(join(VENDOR_DIR, 'corpus/docx', filename));
      const doc = parseDocument(bytes);
      expect(doc.kind).toBe('flow');
      expect(collectIRViolations(doc)).toEqual([]);
      expect(computeDocumentIntegrity(doc).grade).not.toBe('degraded');
    });
  }
});
