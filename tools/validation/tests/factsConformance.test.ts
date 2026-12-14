import { describe, expect, it } from 'vitest';

import { checkVendoredFacts } from '../src/facts/syncFacts.js';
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
    expect(suites.length).toBeGreaterThanOrEqual(29);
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

  it('passes all 257+ Lean conformance vectors in aggregate with zero failures', () => {
    const report = runFactsConformance(odvViewerOracle);
    expect(report.totalCases).toBeGreaterThanOrEqual(257);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(report.totalCases);
  });
});
