#!/usr/bin/env bun
/**
 * Runs all vendored `office-format-facts` Lean conformance suites through
 * ODV's real `ViewerOracle` (`odvViewerOracle`) and verifies vendored checksums.
 */
import { checkVendoredFacts } from './syncFacts.js';
import { odvViewerOracle, runFactsConformance } from './viewerOracle.js';

export function main(): number {
  const integrity = checkVendoredFacts();
  if (!integrity.ok) {
    console.error('FAILED: vendored office-format-facts checksum check:');
    for (const err of integrity.errors) console.error(`  ${err}`);
    return 1;
  }

  const report = runFactsConformance(odvViewerOracle);

  console.log('=== office-format-facts Lean Conformance Scorecard (ODV ViewerOracle) ===');
  for (const s of report.suites) {
    const status = s.failed === 0 ? 'PASS' : 'FAIL';
    console.log(`  [${status}] ${s.suite.padEnd(20)} ${s.passed}/${s.passed + s.failed}`);
    for (const f of s.failures) {
      console.error(
        `         FAIL ${f.id}: expected ${JSON.stringify(f.expected)}, got ${JSON.stringify(f.actual)}${f.error ? ` (${f.error})` : ''}`,
      );
    }
  }
  console.log(`\nTotal: ${report.passed}/${report.totalCases} vectors passed (${report.suites.length} suites).`);
  return report.failed === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runFactsConformance.ts')) {
  process.exit(main());
}
