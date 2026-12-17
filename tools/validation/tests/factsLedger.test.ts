import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  FACT_ID_OVERRIDES,
  FACT_SET_COVERAGE,
  loadVendoredFactSets,
  resolveFactCoverage,
  verifyFactsLedger,
  type FactImplementationStatus,
} from '../src/facts/factsLedger.js';
import { REPO_ROOT, VENDOR_DIR } from '../src/facts/syncFacts.js';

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

/** Fact sets added in upstream 26d57b7 (Waves A-G) that are in ODV scope: 36 facts with explicit per-fact rows. */
const WAVE18_FACT_SETS = [
  'ole2-cfb-embedded-objects.json',
  'pdf-a4-ua2-x-profiles.json',
  'pml-odp-animations-timing.json',
] as const;

/** Fact sets added in upstream b5fccff that are in ODV scope and carry explicit per-fact rows. */
const B5FCCFF_FACT_SETS = [
  'dml-preset-guides-effects.json',
  'dml-smartart-diagrams.json',
  'wml-modern-extensions-subparts.json',
] as const;

/** Fact sets added in upstream 33b4e00 (Waves 5-6) that are in ODV scope: 55 facts with explicit per-fact rows. */
const WAVE16_FACT_SETS = [
  'odf-enhanced-geometry-3d.json',
  'odf-indexes-toc-bib.json',
  'pdf-acroform-calc-js.json',
  'pdf-pades-crypto-3d-richmedia.json',
] as const;

/** Fact sets added in upstream 6bc4cb8 (PRs #98 & #100) that are in ODV scope: 70 facts across 4 sets. */
const WAVE25_FACT_SETS = [
  'wml-modern-sdt-conflicts-settings.json',
  'wml-word-extensions-2015-2026.json',
  'dml-model3d-svg-sketchy-extensions.json',
  'dml-ink-extensions-and-actions.json',
] as const;

/** Fact sets added in upstream b7adcfd (PR #101) that are in ODV scope: 34 facts across 2 sets. */
const WAVE26_FACT_SETS = [
  'wml-drawing-shapes-groups-canvas.json',
  'dml-chart-2014-2017-extensions.json',
] as const;

/** Fact sets added in upstream 816f377 / 90e1f77 / c45ffa9 (@ c45ffa9 sync): metafile drawing state + MS-OI29500. */
const C45FFA9_FACT_SETS = [
  'metafile-wmf-emf-drawing-state.json',
  'metafile-emfplus-gdiplus-rendering.json',
  'ms-oi29500-word-excel-extensions.json',
  'ms-oi29500-office-metadata-signatures.json',
] as const;

describe('facts compliance ledger', () => {
  const report = verifyFactsLedger();

  it('verifies cleanly against the vendored snapshot', () => {
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.totalFactSets).toBe(186);
    expect(report.totalFacts).toBe(2818);
    expect(report.errors).toHaveLength(0);
    expect(report.unmappedFactIds).toHaveLength(0);
    expect(report.staleFactIds).toHaveLength(0);
    expect(report.missingFiles).toHaveLength(0);
    expect(report.mappedFacts).toBe(report.totalFacts);
    expect(report.unmappedFactIds).toEqual([]);
    expect(report.staleFactIds).toEqual([]);
    expect(report.missingFiles).toEqual([]);
    expect(Object.values(report.byKind).reduce((a, b) => a + b, 0)).toBe(report.totalFacts);
  });

  it('maps every fact added in upstream b5fccff with an explicit per-fact row (no set-default-only reliance)', () => {
    const sets = loadVendoredFactSets();
    for (const set of B5FCCFF_FACT_SETS) {
      const ids = sets.get(set) ?? [];
      expect(ids.length, `${set} is missing from the vendored snapshot`).toBeGreaterThan(0);
      for (const id of ids) {
        expect(FACT_ID_OVERRIDES[id], `${id} (${set}) has no explicit ledger row`).toBeDefined();
      }
    }
  });

  it('excludes the spreadsheet-domain formula-evaluator-semantics set from the vendored snapshot and the ledger', () => {
    expect(loadVendoredFactSets().has('formula-evaluator-semantics.json')).toBe(false);
    expect(FACT_SET_COVERAGE['formula-evaluator-semantics.json']).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(VENDOR_DIR, 'UPSTREAM.json'), 'utf8')) as {
      excludedFactSets?: readonly string[];
    };
    expect(manifest.excludedFactSets).toContain('formula-evaluator-semantics.json');
  });

  it('promotes the Wave 8-11 facts that now have real code and tests to their verified status', () => {
    const expected: Readonly<Record<string, 'implemented' | 'partial' | 'unimplemented'>> = {
      'metafile.emf.worldTransformModes': 'implemented',
      'metafile.emf.dcStackAndClipping': 'implemented',
      'vml.path.commands': 'implemented',
      'vml.formulas.adjustHandles': 'partial',
      'vml.shadow.andExtrusion': 'partial',
      'metafile.emfplus.drawingAndUnits': 'partial',
      'dgm.packaging.dspDrawingFallback': 'implemented',
      'dgm.dataModel.ptTypes': 'implemented',
      'dml.guide.arithmeticOperators': 'partial',
      'dml.guide.builtInBoxVars': 'partial',
      'dml.guide.builtInAngleVars': 'implemented',
      'dml.effect.blipAlphaAndLum': 'partial',
      'wml.modern.w14ParaIdAndTextId': 'partial',
      'wml.modern.trackedFormattingPrecedence': 'partial',
      'wml.modern.dataBindingXpathAndGuid': 'partial',
    };
    for (const [id, status] of Object.entries(expected)) {
      expect(FACT_ID_OVERRIDES[id]?.implementationStatus, id).toBe(status);
    }
  });

  it('cites only test and owner files that exist on disk for the promoted facts', () => {
    for (const id of ['metafile.emf.worldTransformModes', 'vml.path.commands', 'dgm.dataModel.ptTypes', 'wml.modern.trackedFormattingPrecedence']) {
      const spec = FACT_ID_OVERRIDES[id]!;
      for (const p of [...spec.ownerFiles, ...spec.verifiedBy]) {
        expect(existsSync(join(REPO_ROOT, p)), `${id} cites ${p}`).toBe(true);
      }
    }
  });

  it('gives every b5fccff fact an explicit implementationStatus', () => {
    const sets = loadVendoredFactSets();
    for (const set of B5FCCFF_FACT_SETS) {
      for (const id of sets.get(set) ?? []) {
        expect(FACT_ID_OVERRIDES[id]?.implementationStatus, `${id} needs implemented | partial | unimplemented`).toMatch(
          /^(implemented|partial|unimplemented)$/,
        );
      }
    }
  });

  it('maps every fact added in upstream 33b4e00 with an explicit per-fact row and a valid implementationStatus', () => {
    const sets = loadVendoredFactSets();
    let count = 0;
    for (const set of WAVE16_FACT_SETS) {
      const ids = sets.get(set) ?? [];
      expect(ids.length, `${set} is missing from the vendored snapshot`).toBeGreaterThan(0);
      for (const id of ids) {
        count++;
        const spec = FACT_ID_OVERRIDES[id];
        expect(spec, `${id} (${set}) has no explicit ledger row`).toBeDefined();
        expect(spec?.ownerFiles.length ?? 0, `${id} cites no owner files`).toBeGreaterThan(0);
        if (spec?.verificationKind !== 'safe-ignore') {
          expect(spec?.implementationStatus, `${id} needs implemented | partial | unimplemented`).toMatch(
            /^(implemented|partial|unimplemented)$/,
          );
        }
      }
    }
    expect(count).toBe(57);
  });

  it('maps every fact added in upstream 26d57b7 with an explicit per-fact row and a valid implementationStatus', () => {
    const sets = loadVendoredFactSets();
    let count = 0;
    for (const set of WAVE18_FACT_SETS) {
      const ids = sets.get(set) ?? [];
      expect(ids.length, `${set} is missing from the vendored snapshot`).toBeGreaterThan(0);
      for (const id of ids) {
        count++;
        const spec = FACT_ID_OVERRIDES[id];
        expect(spec, `${id} (${set}) has no explicit ledger row`).toBeDefined();
        expect(spec?.implementationStatus, `${id} needs implemented | partial | unimplemented`).toMatch(
          /^(implemented|partial|unimplemented)$/,
        );
      }
    }
    expect(count).toBe(36);
    expect(FACT_ID_OVERRIDES['wml.pPr.spacing.autospacing']?.implementationStatus).toBe('partial');
  });

  it('maps every fact added in upstream 6bc4cb8 (Wave 25) with valid implementationStatus and zero unimplemented', () => {
    const sets = loadVendoredFactSets();
    let count = 0;
    for (const set of WAVE25_FACT_SETS) {
      const ids = sets.get(set) ?? [];
      expect(ids.length, `${set} is missing from the vendored snapshot`).toBeGreaterThan(0);
      for (const id of ids) {
        count++;
        const entry = resolveFactCoverage(set, id);
        expect(entry, `${id} (${set}) has no ledger coverage`).toBeDefined();
        expect(entry?.implementationStatus, `${id} must be implemented or partial`).toMatch(/^(implemented|partial)$/);
      }
    }
    expect(count).toBe(70);
  });

  it('maps every fact added in upstream c45ffa9 (metafile + MS-OI29500) with explicit per-fact rows', () => {
    const sets = loadVendoredFactSets();
    let count = 0;
    for (const set of C45FFA9_FACT_SETS) {
      const ids = sets.get(set) ?? [];
      expect(ids.length, `${set} is missing from the vendored snapshot`).toBeGreaterThan(0);
      for (const id of ids) {
        count++;
        const spec = FACT_ID_OVERRIDES[id];
        expect(spec, `${id} (${set}) has no explicit ledger row`).toBeDefined();
        expect(spec?.implementationStatus, `${id} needs implemented | partial | unimplemented`).toMatch(
          /^(implemented|partial|unimplemented)$/,
        );
      }
    }
    expect(count).toBe(69);
  });

  it('maps every fact added in upstream b7adcfd (Wave 26B) with valid implementationStatus and zero unimplemented', () => {
    const sets = loadVendoredFactSets();
    let count = 0;
    for (const set of WAVE26_FACT_SETS) {
      const ids = sets.get(set) ?? [];
      expect(ids.length, `${set} is missing from the vendored snapshot`).toBeGreaterThan(0);
      for (const id of ids) {
        count++;
        const entry = resolveFactCoverage(set, id);
        expect(entry, `${id} (${set}) has no ledger coverage`).toBeDefined();
        expect(entry?.implementationStatus, `${id} must be implemented or partial`).toMatch(/^(implemented|partial)$/);
      }
    }
    expect(count).toBe(34);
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

  /**
   * CI status ratchet (Wave 19B). `unimplemented` is the ceiling: a fact that falls back to unimplemented, or a new fact
   * added without an explicit status, raises the count and fails here. Lower the ceiling only when a fact is promoted.
   */
  describe('implementation status ratchet', () => {
    /** Post-a02b60b sync count (65 + 60 out-of-scope editing/macro/app-part facts) of facts whose resolved status is `unimplemented`. */
    const CURRENT_UNIMPLEMENTED_CEILING = 125;

    it('computes byStatus across all 2,818 facts using FACT_ID_OVERRIDES with FACT_SET_COVERAGE defaults', () => {
      const report = verifyFactsLedger();
      expect(report.totalFacts).toBe(2818);
      const counts: Record<FactImplementationStatus, number> = { implemented: 0, partial: 0, unimplemented: 0 };
      for (const [set, ids] of loadVendoredFactSets()) {
        for (const id of ids) {
          const spec = FACT_ID_OVERRIDES[id] ?? FACT_SET_COVERAGE[set];
          counts[spec?.implementationStatus ?? 'implemented'] += 1;
        }
      }
      expect(report.byStatus).toEqual(counts);
      expect(report.byStatus.implemented + report.byStatus.partial + report.byStatus.unimplemented).toBe(2818);
    });

    it('ratchets unimplemented facts to the post-Wave-19B ceiling', () => {
      const report = verifyFactsLedger();
      expect(report.byStatus.unimplemented).toBeLessThanOrEqual(CURRENT_UNIMPLEMENTED_CEILING);
    });

    it('cites at least one existing non-test implementation file under packages/ or apps/ for every explicit implemented row', () => {
      const implementedIds = Object.entries(FACT_ID_OVERRIDES)
        .filter(([, spec]) => spec.implementationStatus === 'implemented')
        .map(([id]) => id);
      expect(implementedIds.length).toBeGreaterThan(0);
      for (const id of implementedIds) {
        const owners = FACT_ID_OVERRIDES[id]!.ownerFiles.filter(
          (p) => (p.startsWith('packages/') || p.startsWith('apps/')) && !/\/tests?\/|\.test\./.test(p),
        );
        expect(owners.length, `${id} is implemented but cites no non-test packages/ or apps/ file`).toBeGreaterThan(0);
        for (const p of owners) expect(existsSync(join(REPO_ROOT, p)), `${id} owner ${p}`).toBe(true);
      }
    });
  });
});
