import { describe, expect, it } from 'vitest';

import { verifyFactsLedger } from '../src/facts/factsLedger.js';
import { checkVendoredFacts } from '../src/facts/syncFacts.js';
import { loadConformanceSuites, odvViewerOracle, runFactsConformance } from '../src/facts/viewerOracle.js';

/**
 * Combined facts compliance gate (ledger coverage + Lean conformance vectors + vendored checksums).
 * Run via: `pnpm exec vitest run tools/validation/tests/factsCompliance.test.ts`
 */
describe('facts compliance (ledger + conformance + vendor integrity)', () => {
  it('passes the full gate for office-format-facts @ 106b1e9', () => {
    const vendor = checkVendoredFacts();
    expect(vendor.ok).toBe(true);
    expect(vendor.errors).toEqual([]);

    const ledger = verifyFactsLedger();
    expect(ledger.ok).toBe(true);
    expect(ledger.errors).toEqual([]);
    expect(ledger.unmappedFactIds).toEqual([]);
    expect(ledger.staleFactIds).toEqual([]);
    expect(ledger.missingFiles).toEqual([]);
    expect(ledger.totalFactSets).toBe(188);
    expect(ledger.totalFacts).toBe(2858);
    expect(ledger.mappedFacts).toBe(2858);

    const suites = loadConformanceSuites();
    expect(suites.length).toBe(51);

    const conformance = runFactsConformance(odvViewerOracle);
    expect(conformance.failed).toBe(0);
    expect(conformance.unimplemented).toBe(0);
    expect(conformance.passed).toBe(conformance.totalCases);
    expect(conformance.totalCases).toBe(589);
    expect(conformance.suites.length).toBe(51);
  });
});