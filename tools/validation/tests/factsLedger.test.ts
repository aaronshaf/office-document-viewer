import { describe, expect, it } from 'vitest';

import {
  FACT_ID_OVERRIDES,
  FACT_SET_COVERAGE,
  loadVendoredFactSets,
  resolveFactCoverage,
  verifyFactsLedger,
} from '../src/facts/factsLedger.js';

/** The 19 fact sets upgraded in Round 30 (#30); each has explicit per-fact overrides. */
const R30_FACT_SETS = [
  'dml-charts.json',
  'dml-shapes-transforms.json',
  'dml-theme-colors.json',
  'mce-compat.json',
  'odf-charts.json',
  'odf-colors-gradients.json',
  'odf-draw-shapes-tables.json',
  'odf-foreign-fallback.json',
  'odf-math.json',
  'odf-presentation-layout-text-hf.json',
  'odf-presentation-slides.json',
  'odf-security-encryption.json',
  'odf-settings-metadata.json',
  'omml-math.json',
  'opc-security-encryption.json',
  'pml-layout-text-hf.json',
  'pml-slides-placeholders.json',
  'units-measures.json',
  'wml-settings-metadata.json',
  'style-resolution.json',
] as const;

describe('facts compliance ledger', () => {
  const report = verifyFactsLedger();

  it('verifies cleanly against the vendored snapshot', () => {
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.totalFactSets).toBe(105);
    expect(report.totalFacts).toBeGreaterThanOrEqual(1417);
    expect(report.mappedFacts).toBe(report.totalFacts);
    expect(report.unmappedFactIds).toEqual([]);
    expect(report.staleFactIds).toEqual([]);
    expect(report.missingFiles).toEqual([]);
    expect(Object.values(report.byKind).reduce((a, b) => a + b, 0)).toBe(report.totalFacts);
  });

  it('has a default entry for every vendored fact set and no extras', () => {
    expect(Object.keys(FACT_SET_COVERAGE).sort()).toEqual([...loadVendoredFactSets().keys()]);
  });

  it('gives every Round 30 fact set explicit per-fact coverage backed by an existing Round 30 or Campaign 3 test', () => {
    const sets = loadVendoredFactSets();
    const r30Tests = /facts-r30-.*\.test\.ts$/;
    const r30OrC3Tests = /(?:facts-r30-|c3-r|embedded-fonts-).*\.test\.ts$/;
    for (const set of R30_FACT_SETS) {
      const ids = sets.get(set) ?? [];
      const overridden = ids.filter((id) => FACT_ID_OVERRIDES[id]);
      expect(overridden.length, `${set} has no #30 overrides`).toBeGreaterThan(0);
      expect(
        overridden.some((id) => resolveFactCoverage(set, id)!.verifiedBy.some((p) => r30Tests.test(p))),
        `${set} has no override pointing at a Round 30 test`,
      ).toBe(true);
      for (const id of overridden) {
        const entry = resolveFactCoverage(set, id)!;
        expect(
          entry.verifiedBy.some((p) => r30OrC3Tests.test(p)),
          `${id} should point at a Round 30 or Campaign 3 test`,
        ).toBe(true);
      }
    }
  });

  it('records the safe-ignore facts with a justification', () => {
    for (const id of [
      'mce.preserveElementsAndAttributes',
      'odf.meta.manifestRdf',
      'opc.security.xmlDigitalSignatures',
      'odf.security.digitalSignatures',
      'style.ooxml.latentStyles',
    ]) {
      const spec = FACT_ID_OVERRIDES[id];
      expect(spec?.verificationKind, id).toBe('safe-ignore');
      expect(spec?.notes?.length ?? 0, id).toBeGreaterThan(10);
    }
  });

  it('flags a fact with no ledger entry (ratchet self-check)', () => {
    expect(resolveFactCoverage('not-a-real-set.json', 'not.a.real.fact')).toBeUndefined();
  });
});
