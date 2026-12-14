import { describe, expect, it } from 'vitest';

import { runSpecCompliance } from '../src/spec/runSpecCompliance.js';

const report = await runSpecCompliance();

describe('ECMA-376 spec conformance suite, per clause', () => {
  it('covers at least 155 named conformance clauses', () => {
    expect(report.total).toBeGreaterThanOrEqual(155);
    expect(report.clauses).toHaveLength(report.total);
  });

  it('passes 100% of clauses', () => {
    const failing = report.clauses
      .filter((c) => !c.passed)
      .map((c) => `${c.id}: ${c.error ?? c.checks.filter((k) => !k.passed).map((k) => k.name).join('; ')}`);
    expect(failing).toEqual([]);
    expect(report.allPassed).toBe(true);
    expect(report.passedCount).toBe(report.total);
  });

  it.each(report.clauses.map((c) => [c.id, c] as const))('clause %s passes every sub-check', (_id, clause) => {
    expect(clause.error).toBeUndefined();
    expect(clause.checks.length).toBeGreaterThan(0);
    expect(clause.checks.filter((k) => !k.passed).map((k) => k.name)).toEqual([]);
  });
});
