import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectIRViolations, computeDocumentIntegrity, parseDocument } from '@office-document-viewer/core';
import { describe, expect, it } from 'vitest';

import { checkVendoredFacts, VENDOR_DIR } from '../src/facts/syncFacts.js';
import {
  deepEqual,
  discoverSuiteFiles,
  loadConformanceSuites,
  odvViewerOracle,
  runFactsConformance,
  SUITE_FILES,
} from '../src/facts/viewerOracle.js';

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
    expect(suites.length).toBeGreaterThanOrEqual(43);
  });
});

describe('office-format-facts: Lean conformance suites via ODV ViewerOracle', () => {
  const suites = loadConformanceSuites();

  for (const suite of suites) {
    describe(`suite: ${suite.suite}`, () => {
      for (const testCase of suite.cases) {
        it(testCase.id, () => {
          const actual = odvViewerOracle.evaluate(suite.suite, testCase.input);
          expect(deepEqual(actual, testCase.expected)).toBe(true);
        });
      }
    });
  }

  it('passes all 451+ Lean conformance vectors in aggregate with zero failures', () => {
    const report = runFactsConformance(odvViewerOracle);
    expect(report.totalCases).toBeGreaterThanOrEqual(451);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(report.totalCases);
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
