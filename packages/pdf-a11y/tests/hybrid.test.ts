import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { combineRoles, hybridThresholdsFromMeta, type HybridThresholds } from '../src/model/hybrid.js';
import { LINE_ROLE_LABELS, type LineRoleLabel } from '../src/model/lineRoleLabels.js';

function probs(top: LineRoleLabel, p: number): number[] {
  const rest = (1 - p) / (LINE_ROLE_LABELS.length - 1);
  return LINE_ROLE_LABELS.map((l) => (l === top ? p : rest));
}

const THR: HybridThresholds = {
  minProb: { body: 0.9, h1: 0.6, h2: 0.6, h3: 0.6, list_item: 0.5, artifact: 0.5, code: 0.5 },
  headingOverride: 0.95,
  headingDemote: 0.9,
};

describe('combineRoles', () => {
  it('keeps the heuristic when the model agrees or is under threshold', () => {
    expect(combineRoles('body', probs('body', 0.99), THR)).toBe('body');
    expect(combineRoles('body', probs('list_item', 0.4), THR)).toBe('body');
  });

  it('lets the model override a non-heading class above its threshold', () => {
    expect(combineRoles('body', probs('list_item', 0.6), THR)).toBe('list_item');
    expect(combineRoles('body', probs('code', 0.55), THR)).toBe('code');
  });

  it('requires high confidence to introduce a heading the heuristic did not see', () => {
    expect(combineRoles('body', probs('h2', 0.8), THR)).toBe('body');
    expect(combineRoles('body', probs('h2', 0.97), THR)).toBe('h2');
  });

  it('uses the per-class threshold when only the heading level disagrees', () => {
    expect(combineRoles('h3', probs('h2', 0.7), THR)).toBe('h2');
    expect(combineRoles('h3', probs('h2', 0.5), THR)).toBe('h3');
  });

  it('demotes a heuristic heading only at the headingDemote threshold (never when it is absent)', () => {
    expect(combineRoles('h2', probs('body', 0.8), THR)).toBe('h2');
    expect(combineRoles('h2', probs('body', 0.95), THR)).toBe('body');
    const { headingDemote: _omit, ...noDemote } = THR;
    expect(combineRoles('h2', probs('body', 0.99), noDemote)).toBe('h2');
  });

  it('never overrides to a class with no threshold', () => {
    expect(combineRoles('body', probs('formula', 0.99), THR)).toBe('body');
  });

  it('extracts thresholds from model meta', () => {
    expect(hybridThresholdsFromMeta({ hybrid: { version: 1, minProb: { h1: 0.5, junk: 2 }, headingOverride: 0.9 } })).toEqual({
      minProb: { h1: 0.5 },
      headingOverride: 0.9,
    });
    expect(
      hybridThresholdsFromMeta({ hybrid: { minProb: {}, headingOverride: 0.9, headingDemote: 0.8 } })?.headingDemote,
    ).toBe(0.8);
    expect(hybridThresholdsFromMeta(undefined)).toBeUndefined();
    expect(hybridThresholdsFromMeta({ hybrid: { minProb: {} } })).toBeUndefined();
  });
});

const FIXTURE = fileURLToPath(new URL('../../../tools/validation/ml/fixtures/hybrid-fixture.json', import.meta.url));

describe.skipIf(!existsSync(FIXTURE))('parity with the python hybrid policy', () => {
  it('reproduces every fixture case', () => {
    const fx = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
      thresholds: HybridThresholds;
      cases: { heuristic: LineRoleLabel; probs: number[]; expected: LineRoleLabel }[];
    };
    expect(fx.cases.length).toBeGreaterThan(0);
    for (const c of fx.cases) {
      expect(combineRoles(c.heuristic, c.probs, fx.thresholds)).toBe(c.expected);
    }
  });
});
