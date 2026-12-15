import { describe, expect, it } from 'vitest';
import { runSpecCompliance } from '../src/spec/runSpecCompliance.js';

describe('ECMA-376 WordprocessingML spec conformance suite', () => {
  it('passes all 175 executable ECMA-376 / ODF / ISO 32000 clauses', async () => {
    const report = await runSpecCompliance({ silent: true });
    const failed = report.clauses.filter((c) => !c.passed);
    expect(failed, failed.map((c) => `${c.id}: ${c.error ?? 'failed'}`).join('\n')).toEqual([]);
    expect(report.total).toBeGreaterThanOrEqual(175);
    expect(report.allPassed).toBe(true);
  });
});
