import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { combineRoles, harmonizeHeadingRoles, hybridThresholdsFromMeta, type HybridThresholds } from '../src/model/hybrid.js';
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

describe('harmonizeHeadingRoles', () => {
  const mk = (roles: LineRoleLabel[], keys: string[]) => roles.map((role, i) => ({ role, clusterKey: keys[i] as string }));

  it('maps each style cluster to its most frequent level, ties to the higher outline level', () => {
    const out = harmonizeHeadingRoles(
      mk(['h1', 'body', 'h2', 'h2', 'h3', 'h2', 'body', 'h3'], ['a', 'x', 'b', 'b', 'b', 'b', 'x', 'c']),
      { clusters: true },
    );
    expect(out).toEqual(['h1', 'body', 'h2', 'h2', 'h2', 'h2', 'body', 'h3']);
    expect(harmonizeHeadingRoles(mk(['h3', 'h2'], ['k', 'k']), { clusters: true })).toEqual(['h2', 'h2']);
  });

  it('removes skipped levels, keeping the top level', () => {
    expect(harmonizeHeadingRoles(mk(['h2', 'body', 'h4', 'h4'], ['a', 'z', 'b', 'b']), { compress: true })).toEqual([
      'h2',
      'body',
      'h3',
      'h3',
    ]);
  });

  it('never creates or removes a heading', () => {
    const roles: LineRoleLabel[] = ['body', 'h1', 'list_item', 'h5', 'code'];
    const out = harmonizeHeadingRoles(mk(roles, ['a', 'a', 'b', 'c', 'd']));
    expect(out.map((r) => /^h[1-6]$/.test(r))).toEqual(roles.map((r) => /^h[1-6]$/.test(r)));
  });
});

const CONSISTENCY_FIXTURE = fileURLToPath(
  new URL('../../../tools/validation/ml/fixtures/consistency-fixture.json', import.meta.url),
);

describe.skipIf(!existsSync(CONSISTENCY_FIXTURE))('parity with the python heading-consistency step', () => {
  it('reproduces every fixture case', () => {
    const fx = JSON.parse(readFileSync(CONSISTENCY_FIXTURE, 'utf8')) as {
      cases: { roles: LineRoleLabel[]; keys: string[]; clusters: boolean; compress: boolean; expected: LineRoleLabel[] }[];
    };
    expect(fx.cases.length).toBeGreaterThan(0);
    for (const c of fx.cases) {
      const lines = c.roles.map((role, i) => ({ role, clusterKey: c.keys[i] as string }));
      expect(harmonizeHeadingRoles(lines, { clusters: c.clusters, compress: c.compress })).toEqual(c.expected);
    }
  });
});
