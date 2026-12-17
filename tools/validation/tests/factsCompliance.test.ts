import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { verifyFactsLedger } from '../src/facts/factsLedger.js';
import { checkVendoredFacts, isExcludedSuite, VENDOR_DIR, type UpstreamManifest } from '../src/facts/syncFacts.js';
import { loadConformanceSuites, odvViewerOracle, runFactsConformance } from '../src/facts/viewerOracle.js';

const manifest = JSON.parse(readFileSync(join(VENDOR_DIR, 'UPSTREAM.json'), 'utf8')) as UpstreamManifest;

/** Cases in a vendored suite JSON, counted independently of the oracle runner. */
function vendoredCases(file: string): number {
  const doc = JSON.parse(readFileSync(join(VENDOR_DIR, 'conformance', file), 'utf8')) as { cases?: unknown[]; vectors?: unknown[] };
  return (doc.cases ?? doc.vectors ?? []).length;
}

/**
 * Combined facts compliance gate (ledger coverage + Lean conformance vectors + vendored checksums).
 * Run via: `pnpm exec vitest run tools/validation/tests/factsCompliance.test.ts`
 */
describe('facts compliance (ledger + conformance + vendor integrity)', () => {
  it(`passes the full gate for office-format-facts @ ${manifest.commit.slice(0, 7)}`, () => {
    const vendor = checkVendoredFacts();
    expect(vendor.ok).toBe(true);
    expect(vendor.errors).toEqual([]);

    const ledger = verifyFactsLedger();
    expect(ledger.ok).toBe(true);
    expect(ledger.errors).toEqual([]);
    expect(ledger.unmappedFactIds).toEqual([]);
    expect(ledger.staleFactIds).toEqual([]);
    expect(ledger.missingFiles).toEqual([]);
    expect(ledger.totalFactSets).toBe(manifest.factSets?.length);
    expect(ledger.mappedFacts).toBe(ledger.totalFacts);

    const suites = loadConformanceSuites();
    expect(suites.length).toBe(manifest.conformanceSuites.length);

    const conformance = runFactsConformance(odvViewerOracle);
    expect(conformance.failed).toBe(0);
    expect(conformance.unimplemented).toBe(0);
    expect(conformance.passed).toBe(conformance.totalCases);
    expect(conformance.totalCases).toBe(manifest.conformanceSuites.reduce((n, f) => n + vendoredCases(f), 0));
    expect(conformance.suites.length).toBe(manifest.conformanceSuites.length);
  });

  it('accounts for every upstream conformance suite: vendored in scope, or excluded as spreadsheet/formula with its case count recorded', () => {
    const excluded = manifest.excludedSuites ?? [];
    // Every excluded suite is genuinely out of scope (spreadsheet-* / formula-semantics) and has a recorded case count.
    for (const f of excluded) {
      expect(isExcludedSuite(f), `${f} is excluded but is not a spreadsheet/formula suite`).toBe(true);
      expect(manifest.excludedSuiteCases?.[f], `${f} has no recorded case count in UPSTREAM.json`).toBeGreaterThan(0);
    }
    // No in-scope suite is silently missing: nothing excluded is vendored, nothing vendored is out of scope.
    for (const f of manifest.conformanceSuites) {
      expect(isExcludedSuite(f), `${f} is vendored but is out of scope`).toBe(false);
      expect(existsSync(join(VENDOR_DIR, 'conformance', f)), `${f} missing from vendor dir`).toBe(true);
    }
    expect(Object.keys(manifest.excludedSuiteCases ?? {}).sort()).toEqual([...excluded].sort());
    // Upstream totals (when a sibling checkout at the vendored commit exists) == vendored + excluded.
    const upstreamDir = join(VENDOR_DIR, '../../../../../office-format-facts');
    const head = existsSync(join(upstreamDir, '.git'))
      ? spawnSync('git', ['-C', upstreamDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
      : '';
    const clean =
      head === manifest.commit &&
      spawnSync('git', ['-C', upstreamDir, 'status', '--porcelain', 'conformance'], { encoding: 'utf8' }).stdout.trim() === '';
    if (!clean) return; // no pristine checkout at the vendored commit (CI): vendored-only checks above are the gate
    const upstreamFiles = readdirSync(join(upstreamDir, 'conformance')).filter((f) => f.endsWith('.json'));
    expect(upstreamFiles.length).toBe(manifest.conformanceSuites.length + excluded.length);
    const upstreamCases = upstreamFiles.reduce((n, f) => {
      const doc = JSON.parse(readFileSync(join(upstreamDir, 'conformance', f), 'utf8')) as { cases?: unknown[]; vectors?: unknown[] };
      return n + (doc.cases ?? doc.vectors ?? []).length;
    }, 0);
    const excludedCases = Object.values(manifest.excludedSuiteCases ?? {}).reduce((a, b) => a + b, 0);
    expect(upstreamCases).toBe(manifest.conformanceSuites.reduce((n, f) => n + vendoredCases(f), 0) + excludedCases);
  });
});