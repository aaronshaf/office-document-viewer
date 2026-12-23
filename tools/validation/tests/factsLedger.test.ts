import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
import { REPO_ROOT, VENDOR_DIR, type UpstreamManifest } from '../src/facts/syncFacts.js';
import { ROLLUP_FACT_OVERRIDES, ROLLUP_REPLACED_SETS } from '../src/facts/factsLedgerRollupFacts.js';
import { TODO_TRIAGE } from '../src/facts/scaffoldLedger.js';

/** Counts read straight from the vendored snapshot (independent of the ledger code under test); never hardcode these. */
const manifest = JSON.parse(readFileSync(join(VENDOR_DIR, 'UPSTREAM.json'), 'utf8')) as UpstreamManifest;
const factFiles = readdirSync(join(VENDOR_DIR, 'facts'))
  .filter((f) => f.endsWith('.json') && f !== 'facts.schema.json')
  .sort();
const SNAPSHOT_FACT_SETS = factFiles.length;
const SNAPSHOT_FACTS = factFiles.reduce(
  (n, f) => n + (JSON.parse(readFileSync(join(VENDOR_DIR, 'facts', f), 'utf8')) as { facts?: unknown[] }).facts!.length,
  0,
);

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
    expect(report.totalFactSets).toBe(SNAPSHOT_FACT_SETS);
    expect(report.totalFactSets).toBe(manifest.factSets?.length);
    expect(report.totalFacts).toBe(SNAPSHOT_FACTS);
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
      'wml.modern.trackedFormattingPrecedence': 'implemented',
      'wml.modern.dataBindingXpathAndGuid': 'implemented',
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

  it('has no un-triaged scaffold stubs (syncFacts.ts --scaffold-ledger rows must be triaged before commit)', () => {
    const stubs = Object.entries({ ...FACT_SET_COVERAGE, ...FACT_ID_OVERRIDES })
      .filter(([, spec]) => spec.notes?.startsWith(TODO_TRIAGE))
      .map(([key]) => key);
    expect(stubs, 'triage these rows: replace the "TODO triage" note with a real status/owner/verifiedBy').toEqual([]);
  });

  it('replaces the Waves 27-47 set-level roll-ups with an explicit per-fact row for every fact of each in-scope set', () => {
    const sets = loadVendoredFactSets();
    let total = 0;
    for (const [set, rowIds] of Object.entries(ROLLUP_REPLACED_SETS)) {
      const ids = sets.get(set);
      expect(ids, `${set} missing from the vendored snapshot`).toBeDefined();
      expect([...rowIds].sort(), `${set}: per-fact rows must cover exactly the vendored facts`).toEqual([...ids!].sort());
      for (const id of ids!) {
        const spec = FACT_ID_OVERRIDES[id];
        expect(spec, `${id} has no explicit row`).toBe(ROLLUP_FACT_OVERRIDES[id]);
        expect(spec?.implementationStatus, id).toMatch(/^(implemented|partial|unimplemented)$/);
        expect(spec?.notes?.length ?? 0, `${id} needs a note saying what the code does or does not do`).toBeGreaterThan(20);
        expect(spec?.ownerFiles.length ?? 0, id).toBeGreaterThan(0);
        total++;
      }
    }
    expect(total).toBeGreaterThan(500);
  });

  it('keeps the remaining out-of-scope roll-ups explicitly set-level safe-ignore', () => {
    for (const set of ['ovba-project-storage-compression.json', 'ooxml-oe376-app-parts-formulas.json', 'dml-command-monikers-changes.json']) {
      expect(FACT_SET_COVERAGE[set]?.verificationKind, set).toBe('safe-ignore');
      expect(FACT_SET_COVERAGE[set]?.notes?.length ?? 0, set).toBeGreaterThan(20);
    }
  });

  it('never marks a per-fact row implemented unless it cites a real owner file and (for behavioural facts) a test', () => {
    for (const [id, spec] of Object.entries(ROLLUP_FACT_OVERRIDES)) {
      if (spec.implementationStatus !== 'implemented') continue;
      const code = spec.ownerFiles.filter((p) => p.startsWith('packages/') && !/\/tests?\/|\.test\./.test(p));
      expect(code.length, `${id} implemented without a packages/ code owner`).toBeGreaterThan(0);
      if (spec.verificationKind !== 'safe-ignore') {
        expect(
          spec.verifiedBy.some((p) => /\/tests?\/|\.test\./.test(p)),
          `${id} implemented without a cited test`,
        ).toBe(true);
      }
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
    /**
     * Ceilings; each only moves down. Post-#17 honest per-fact classification of the Waves 27-47 sets (was 125 unimplemented
     * under set-level roll-ups that over-claimed): 275 unimplemented, of which 122 are `safe-ignore` facts a viewer needn't act
     * on (pack: IRIs, ActiveX/InfoPath parts, out-of-scope macros/command monikers) and 153 are real gaps.
     * A sync that adds in-scope facts scaffolds them `unimplemented`, so triage them (or consciously bump with a reason).
     */
    const CURRENT_UNIMPLEMENTED_CEILING = 571; /* Wave-150: +19 real-gap dml-odrawxml-hidden-gvml-picture-effects */ /* Wave-137: +10 safe-ignore odf-number-attributes */ /* Wave-131: +11 real-gap odf-dr3d-attributes */ /* Wave-121: +25 safe-ignore odf-database-* */ /* Wave-119: +10 safe-ignore odf-database-schema-definition */ /* Wave-118: +9 safe-ignore odf-label-ranges-datapilot-field-reference */ /* Wave-117: +11 safe-ignore odf-advanced-table-cells */ /* Wave-115: +15 safe-ignore odf-index-marks */ /* Wave-114: +17 safe-ignore odf-text-database-fields */ /* Wave-108: +24 safe-ignore vml-oi29500-excel-client-data */ /* Wave-99: +17 safe-ignore spreadsheet-drawing */ /* Wave-92: +25 pml-oi29500-animation-behaviors */ /* Wave-86: +15 wml-oi29500-fonts */ /* Wave-85: +22 safe-ignore web-settings */ /* Wave-84: +24 safe-ignore mail-merge, +26 document-settings */ // 272 + 19 safe-ignore facts of the two Wave-74 pml-pptx-command-* sets (change-tracking metadata a viewer ignores); real gaps unchanged
    const CURRENT_UNIMPLEMENTED_REAL_GAP_CEILING = 246; /* Wave-150: +19 dml-odrawxml-hidden-gvml-picture-effects */ /* Wave-131: +11 odf-dr3d-attributes */ /* Wave-92: +25 animation behaviours */ /* Wave-86: +15 wml-oi29500-fonts */ /* Wave-84: +26 wml-oi29500-document-settings (viewer reads few settings) */
    const CURRENT_PARTIAL_CEILING = 2074; /* Wave-152: +12 ms-offcrypto-signatures-write-protection */ /* Wave-151: +18 dml-odrawxml-word-drawing-extensions */ /* Wave-149: +10 odf-style-properties-svg-table-text */ /* Wave-148: +14 odf-style-properties-print-text-layout */ /* Wave-147: +15 odf-style-properties-fonts-layout */ /* Wave-146: +29 odf-fo-style-properties-a/presentation-smil-style-properties */ /* Wave-145: +17 odf-draw-fo-style-properties-b */ /* Wave-144: +15 odf-dr3d-draw-style-properties-a */ /* Wave-143: +13 odf-xlink-xforms-xhtml-attributes */ /* Wave-142: +25 odf-text-attributes-a/b */ /* Wave-141: +24 odf-table-attributes-a/b */ /* Wave-140: +20 odf-style-attributes-b/svg-attributes */ /* Wave-139: +12 odf-style-attributes-a */ /* Wave-138: +20 odf-presentation-script-attributes/smil-attributes */ /* Wave-137: +10 odf-office-attributes */ /* Wave-136: +9 odf-form-attributes */ /* Wave-135: +19 odf-fo-attributes/meta-attributes */ /* Wave-134: +12 odf-draw-attributes-c */ /* Wave-133: +11 odf-draw-attributes-b */ /* Wave-132: +12 odf-draw-attributes-a */ /* Wave-130: +15 odf-form-model-properties/page-header-footer-regions */ /* Wave-129: +17 odf-chart-style-properties-1/2 */ /* Wave-126: +7 odf-chart-root-titles-legend */ /* Wave-124: +20 odf-text-lists-meta-notes/bookmarks-changemarks */ /* Wave-123: +19 odf-chart-* */ /* Wave-122: +21 odf-text-page-sequence-ruby/declarations-dde-connections */ /* Wave-120: +9 odf-style-families */ /* Wave-116: +13 odf-index-template-entries */ /* Wave-113: +18 odf-attribute-element-contexts-3 */ /* Wave-112: +18 odf-attribute-element-contexts-2 */ /* Wave-111: +14 odf-attribute-element-contexts */ /* Wave-107: +35 ooxml-oi29500-part-notes/shared-types-notes */ /* Wave-105: +40 dml-oi29500-diagram-layout-colors/text-paragraph-runs */ /* Wave-103: +51 dml-oi29500-simple-types/geometry-3d-media */ /* Wave-102: +26 dml-oi29500-fills-effects */ /* Wave-100: +48 dml-oi29500-chart-series-labels/trendlines-layout */ /* Wave-99: +8 wordprocessing-drawing */ /* Wave-96: +39 vml-oi29500-core-shapes/office-extensions */ /* Wave-94: +55 dml-oi29500-core-colors/text-body */ /* Wave-93: +44 dml-oi29500-chart-axes/types */ /* Wave-92: +28 pml-oi29500-timing-nodes */ /* Wave-91: +37 pml-oi29500-presentation/slides */ /* Wave-87: +32 omml-oi29500-math-* */ /* Wave-86: +39 wml-oi29500-simple-types */ /* Wave-85: +16 wml-oi29500-field-syntax */ // 1045 + 43 facts of Wave-83 wml-oi29500-comments-bookmarks/revisions (parsed, Word caps/semantics not enforced); 1003 + 42 facts of Wave-82 wml-oi29500-numbering/headers-footers-notes (core implemented, Word range/edge rules not enforced); 964 + 39 facts of Wave-81 wml-oi29500-style-definitions/table-styles (resolution implemented, Word caps/rejection rules not enforced); 946 + 18 facts of Wave-80 wml-oi29500-custom-xml-smart-tags/structured-document-tags (read leniently, Word validation/load-failure rules not enforced); 920 + 26 facts of Wave-79 wml-oi29500-section-properties/run-content (parsed, Word-specific limits not all enforced); 884 + 36 facts of Wave-78 wml-oi29500-paragraph/run-properties (parsed, Word-specific limits/defaults not all enforced); 851 + 33 facts of the two Wave-77 wml-oi29500-table-* sets (table.ts/styles.ts handle the core; floating/wBefore/limits not); 828 + 23 facts of the two Wave-76 odf-*-name-contexts sets (name resolution parsed, uniqueness/ordering rules not enforced)

    it('computes byStatus across every vendored fact using FACT_ID_OVERRIDES with FACT_SET_COVERAGE defaults', () => {
      const report = verifyFactsLedger();
      expect(report.totalFacts).toBe(SNAPSHOT_FACTS);
      const counts: Record<FactImplementationStatus, number> = { implemented: 0, partial: 0, unimplemented: 0 };
      for (const [set, ids] of loadVendoredFactSets()) {
        for (const id of ids) {
          const spec = FACT_ID_OVERRIDES[id] ?? FACT_SET_COVERAGE[set];
          counts[spec?.implementationStatus ?? 'implemented'] += 1;
        }
      }
      expect(report.byStatus).toEqual(counts);
      expect(report.byStatus.implemented + report.byStatus.partial + report.byStatus.unimplemented).toBe(SNAPSHOT_FACTS);
    });

    it('ratchets unimplemented facts to the current ceiling', () => {
      const report = verifyFactsLedger();
      expect(report.byStatus.unimplemented).toBeLessThanOrEqual(CURRENT_UNIMPLEMENTED_CEILING);
    });

    it('ratchets unimplemented facts that are real gaps (not safe-ignore) to the current ceiling', () => {
      let realGaps = 0;
      for (const [set, ids] of loadVendoredFactSets()) {
        for (const id of ids) {
          const spec = FACT_ID_OVERRIDES[id] ?? FACT_SET_COVERAGE[set];
          if (spec?.implementationStatus === 'unimplemented' && spec.verificationKind !== 'safe-ignore') realGaps++;
        }
      }
      expect(realGaps).toBeLessThanOrEqual(CURRENT_UNIMPLEMENTED_REAL_GAP_CEILING);
    });

    it('ratchets partial facts to the current ceiling (promote to implemented, never grow)', () => {
      const report = verifyFactsLedger();
      expect(report.byStatus.partial).toBeLessThanOrEqual(CURRENT_PARTIAL_CEILING);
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
