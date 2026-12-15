/**
 * Machine-checked Fact Compliance Ledger for the vendored `office-format-facts` snapshot.
 *
 * Every in-scope fact ID (all `vendor/office-format-facts/facts/*.json` sets) must resolve to a
 * {@link FactCoverageEntry}: the owner source files that implement it plus the tests / vectors /
 * spec clauses that verify it (or an explicit `safe-ignore` justification). `verifyFactsLedger()`
 * is the CI ratchet: a newly vendored fact with no ledger entry, a stale ledger key, or a path that
 * no longer exists on disk fails the gate.
 *
 * Resolution order for a fact: `FACT_ID_OVERRIDES[id]` → `FACT_SET_COVERAGE[factSet]`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { REPO_ROOT, UPSTREAM_MANIFEST_PATH, VENDOR_DIR, type UpstreamManifest } from './syncFacts.js';

export type FactVerificationKind = 'conformance-vector' | 'spec-clause' | 'unit-test' | 'safe-ignore';
export type FactImplementationStatus = 'implemented' | 'partial' | 'unimplemented';

export interface FactCoverageEntry {
  readonly factSet: string; // e.g. 'dml-charts.json'
  readonly ownerFiles: readonly string[]; // repo-relative paths that MUST exist on disk
  readonly verificationKind: FactVerificationKind;
  readonly verifiedBy: readonly string[]; // repo-relative test/spec/conformance paths that MUST exist on disk
  readonly implementationStatus?: FactImplementationStatus;
  readonly notes?: string;
}

export type FactCoverageSpec = Omit<FactCoverageEntry, 'factSet'>;

export interface VendoredFact {
  readonly factSet: string;
  readonly id: string;
}

export interface FactsLedgerReport {
  readonly totalFactSets: number;
  readonly totalFacts: number;
  readonly mappedFacts: number;
  readonly unmappedFactIds: readonly string[];
  readonly staleFactIds: readonly string[];
  readonly missingFiles: readonly string[];
  readonly byKind: Readonly<Record<FactVerificationKind, number>>;
  readonly errors: readonly string[];
  readonly ok: boolean;
}

// ---------------------------------------------------------------------------
// Path vocabulary
// ---------------------------------------------------------------------------

const CORE = 'packages/core/src';
const REND = 'packages/renderer/src';
const CONF = 'tools/validation/vendor/office-format-facts/conformance';

const T_CONFORMANCE = 'tools/validation/tests/factsConformance.test.ts';
const T_SPEC = 'tools/validation/src/spec/runSpecCompliance.ts';
const T_CORE_FLOW = 'packages/core/tests/round26-28-flow-controls.test.ts';
const T_CORE_PRES = 'packages/core/tests/round26-28-presentations.test.ts';
const T_REND_FACTS = 'packages/renderer/tests/facts-compliance-render.test.ts';
const T_R30_SECURITY = 'packages/core/tests/facts-r30-security-mce-units.test.ts';
const T_R30_DML = 'packages/core/tests/facts-r30-dml-pml-omml.test.ts';
const T_R30_ODF = 'packages/core/tests/facts-r30-odf-comprehensive.test.ts';
const T_R30_RENDER = 'packages/renderer/tests/facts-r30-render.test.ts';
const T_R31_OOXML = 'packages/core/tests/facts-r31-ooxml.test.ts';
const T_R31_ODF = 'packages/core/tests/facts-r31-odf.test.ts';

const DOCX = `${CORE}/formats/docx`;
const ODF = `${CORE}/formats/odf`;
const PPTX = `${CORE}/formats/pptx`;
const OOXML = `${CORE}/formats/ooxml`;
const PDF_OWNERS = [`${CORE}/formats/pdf/specHelpers.ts`, 'tools/validation/src/facts/viewerOracle.ts'] as const;

// ---------------------------------------------------------------------------
// Per-fact-set defaults (all 101 vendored sets)
// ---------------------------------------------------------------------------

/** Default coverage: Lean conformance vectors for `suite` (via ODV's ViewerOracle) + owner modules. */
function vectors(
  suite: string,
  owners: readonly string[],
  notes?: string,
  implementationStatus?: FactImplementationStatus,
): FactCoverageSpec {
  return {
    ownerFiles: owners,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/${suite}.json`, T_CONFORMANCE],
    ...(implementationStatus ? { implementationStatus } : {}),
    ...(notes ? { notes } : {}),
  };
}

export const FACT_SET_COVERAGE: Readonly<Record<string, FactCoverageSpec>> = {
  'dml-charts.json': vectors('charts', [`${DOCX}/chart.ts`, `${REND}/chart.ts`]),
  'dml-connectors-lines.json': vectors('connectors-lines', [`${OOXML}/connectorsLines.ts`]),
  'dml-shapes-transforms.json': vectors('drawing-transforms', [`${PPTX}/shapes.ts`]),
  'dml-theme-colors.json': vectors('theme-colors', [`${OOXML}/theme.ts`]),
  'mce-compat.json': vectors('markup-compat', [`${OOXML}/mce.ts`]),
  'odf-charts.json': vectors('charts', [`${ODF}/chart.ts`]),
  'odf-colors-gradients.json': vectors('theme-colors', [`${ODF}/styles.ts`]),
  'odf-columns-bidi-sections.json': vectors('columns-bidi-sdt', [`${ODF}/odt.ts`]),
  'odf-decorations-borders.json': vectors('decorations-borders', [`${ODF}/styles.ts`]),
  'odf-draw-connectors-lines.json': vectors('connectors-lines', [`${ODF}/odp.ts`]),
  'odf-draw-shapes-tables.json': vectors('drawing-transforms', [`${ODF}/odp.ts`]),
  'odf-fields.json': vectors('fields', [`${ODF}/odt.ts`]),
  'odf-fonts-scripts.json': vectors('fonts-scripts', [`${ODF}/styles.ts`]),
  'odf-foreign-fallback.json': vectors('markup-compat', [`${ODF}/odt.ts`]),
  'odf-forms-controls.json': vectors('form-controls', [`${ODF}/odt.ts`]),
  'odf-frames-images.json': vectors('drawings', [`${ODF}/odt.ts`]),
  'odf-links-notes.json': vectors('links-notes', [`${ODF}/odt.ts`]),
  'odf-math.json': vectors('math-equations', [`${ODF}/mathml.ts`]),
  'odf-numbering.json': vectors('numbering', [`${ODF}/odt.ts`]),
  'odf-page-layout.json': vectors('page-layout', [`${ODF}/styles.ts`]),
  'odf-paragraph-layout.json': vectors('paragraph-layout', [`${ODF}/styles.ts`]),
  'odf-presentation-comments-shows.json': vectors('presentation-comments-shows', [`${ODF}/odp.ts`]),
  'odf-presentation-layout-text-hf.json': vectors('presentation-text-layout', [`${ODF}/odp.ts`]),
  'odf-presentation-masters-anim-views.json': vectors(
    'presentation-masters-anim',
    [`${ODF}/odp.ts`, `${ODF}/styles.ts`, 'tools/validation/src/facts/viewerOracle.ts'],
    'Master bg/visibility flags & static cascade supported; SMIL motion/anim/sound/view-guides are skipped in the static read-only viewer.',
    'partial',
  ),
  'odf-presentation-media-tables-effects.json': vectors(
    'presentation-visuals-media',
    [`${ODF}/odp.ts`, `${ODF}/styles.ts`, 'tools/validation/src/facts/viewerOracle.ts'],
    'Basic shapes, fills, tables, and text layout supported; 3D scenes, Fontwork text-path, glue points, and media playback are partial/unimplemented.',
    'partial',
  ),
  'odf-presentation-slides.json': vectors('presentation-slides', [`${ODF}/odp.ts`]),
  'odf-presentation-transitions.json': vectors('presentation-transitions', [`${ODF}/odp.ts`]),
  'odf-revisions-comments.json': vectors('revisions-comments', [`${ODF}/odt.ts`]),
  'odf-security-encryption.json': vectors('security-packaging', [`${CORE}/archive/opc.ts`]),
  'odf-settings-metadata.json': vectors('settings-metadata', [`${ODF}/odt.ts`]),
  'odf-tables-advanced.json': vectors('tables-advanced', [`${ODF}/odt.ts`]),
  'odf-tables.json': vectors('tables', [`${ODF}/odt.ts`]),
  'odf-tabs-breaks.json': vectors('tabs-breaks', [`${ODF}/odt.ts`]),
  'odf-text-p-span.json': vectors('paragraph-layout', [`${ODF}/odt.ts`]),
  'omml-math.json': vectors('math-equations', [`${DOCX}/math.ts`]),
  'opc-packaging.json': vectors('opc', [`${CORE}/archive/opc.ts`]),
  'opc-security-encryption.json': vectors('security-packaging', [`${OOXML}/security.ts`]),
  'pdf-actions-transitions-measure.json': vectors('pdf-interactive-structure', PDF_OWNERS),
  'pdf-annotation-subtypes.json': vectors('pdf-crypto-filters', PDF_OWNERS),
  'pdf-annotations-navigation.json': vectors('pdf-interactive-structure', PDF_OWNERS),
  'pdf-archival-accessibility-profiles.json': vectors(
    'pdf-archival-and-forms',
    [`${CORE}/formats/pdf/interactive.ts`, `${CORE}/formats/pdf/metadata.ts`, ...PDF_OWNERS],
    'PDF/A-1 forbidden features, PDF/X TrimBox/ArtBox exclusivity, and StructTreeRoot tagging/Lang implemented; full XMP pdfaid/extension schema validation and ICC OutputIntent substitution partial.',
    'partial',
  ),
  'pdf-color-management-spaces.json': vectors(
    'pdf-color-producers',
    [`${CORE}/formats/pdf/colors.ts`, ...PDF_OWNERS],
    'Device*/Cal*/Indexed/Separation/DeviceN/ICCBased component approximations implemented in colors.ts; true ICC LUTs, CIE Lab transform, and PDF 2.0 BPC unimplemented.',
    'partial',
  ),
  'pdf-colors-transparency.json': vectors('pdf-graphics-ctm', PDF_OWNERS),
  'pdf-complex-scripts-cjk.json': vectors(
    'pdf-fonts-security',
    [`${CORE}/formats/pdf/fonts.ts`, `${CORE}/formats/pdf/textBlocks.ts`, ...PDF_OWNERS],
    'ToUnicode CMap & pre-shaped glyph extraction implemented; vertical CJK writing mode, tate-chu-yoko, bfrange carry edge cases, and COLR/CPAL emoji partial/unimplemented.',
    'partial',
  ),
  'pdf-compositing-blending-math.json': vectors(
    'pdf-shading-composition',
    [`${CORE}/formats/pdf/contentStream.ts`, ...PDF_OWNERS],
    'Blend mode validation & SMask helpers implemented in specHelpers.ts; full backdrop compositing, SMask rendering, knockout groups, and overprint simulation unimplemented.',
    'partial',
  ),
  'pdf-document-formatting-bridge.json': vectors('pdf-doc-formatting', PDF_OWNERS),
  'pdf-document-metadata-files.json': vectors('pdf-syntax-xref', PDF_OWNERS),
  'pdf-embedded-font-programs.json': vectors(
    'pdf-archival-and-forms',
    [`${CORE}/formats/pdf/fonts.ts`, ...PDF_OWNERS],
    'Subset 6-uppercase prefix validation, ToUnicode CMap, and symbolic encoding dispatch implemented; Type 1 eexec/seac transcoding and OTS sfnt table synthesis partial.',
    'partial',
  ),
  'pdf-encryption-cryptography.json': vectors('pdf-crypto-filters', PDF_OWNERS),
  'pdf-filespec-trees-incremental.json': vectors(
    'pdf-viewer-edge-cases',
    [`${CORE}/formats/pdf/xref.ts`, `${CORE}/formats/pdf/formSave.ts`, ...PDF_OWNERS],
    'File specification key priority (UF > F > Unix > DOS > Mac), xref generation cap (<= 65535), encryption exemption rules, and incremental save trailer handling implemented; EmbeddedFiles tree UI and Name/Number tree traversal partial.',
    'partial',
  ),
  'pdf-fonts-encoding.json': vectors('pdf-fonts-security', PDF_OWNERS),
  'pdf-forms-appearance-rendering.json': vectors(
    'pdf-archival-and-forms',
    [`${CORE}/formats/pdf/interactive.ts`, `${REND}/pdfHtml.ts`, ...PDF_OWNERS],
    'AcroForm /Q quadding, /MK colors, Comb /MaxLen, Multiline/Password flags, 0 Tf auto-size helper, checkbox /Off vs checkmark, and orphan widget detection implemented; dynamic /AP stream synthesis and XFA layout unimplemented.',
    'partial',
  ),
  'pdf-forms-fdf-calc.json': vectors('pdf-interactive-structure', PDF_OWNERS),
  'pdf-forms-security.json': vectors('pdf-fonts-security', PDF_OWNERS),
  'pdf-functions-shadings-ocg-deep.json': vectors(
    'pdf-image-and-functions',
    [`${CORE}/formats/pdf/specHelpers.ts`, ...PDF_OWNERS],
    'Type 3 stitching sub-function selection, Type 0 BitsPerSample validation, shading /Background (pattern paint only), and OCG /Usage Print/View visibility helpers implemented; full function sampling and shading rasterization partial.',
    'partial',
  ),
  'pdf-graphics-ctm.json': vectors('pdf-graphics-ctm', PDF_OWNERS),
  'pdf-image-masking-matte-decode.json': vectors(
    'pdf-image-and-functions',
    [`${CORE}/formats/pdf/specHelpers.ts`, ...PDF_OWNERS],
    'Colour-key /Mask range test, /Matte un-preblending, and JPX /SMaskInData mode helpers implemented; full image-mask compositing and Decode-array rendering partial.',
    'partial',
  ),
  'pdf-images-filters-deep.json': vectors('pdf-crypto-filters', PDF_OWNERS),
  'pdf-lexical-linearization.json': vectors('pdf-paths-extgstate', PDF_OWNERS),
  'pdf-multimedia-portfolios-profiles.json': vectors('pdf-interactive-structure', PDF_OWNERS),
  'pdf-page-geometry-viewport.json': vectors('pdf-doc-formatting', PDF_OWNERS),
  'pdf-pages-boxes.json': vectors('pdf-pages-boxes', PDF_OWNERS),
  'pdf-pagination-imposition.json': vectors(
    'pdf-shading-composition',
    [`${CORE}/formats/pdf/index.ts`, `${CORE}/formats/pdf/interactive.ts`, ...PDF_OWNERS],
    'Mixed page sizes/boxes and outlines implemented; PageLayout spread UI, ViewerPreferences, PageLabels number tree, and thumbnail streams partial/unimplemented.',
    'partial',
  ),
  'pdf-parser-recovery-resilience.json': vectors(
    'pdf-archival-and-forms',
    [`${CORE}/formats/pdf/xref.ts`, `${CORE}/formats/pdf/contentStream.ts`, ...PDF_OWNERS],
    '1024-byte %PDF- header scan, tail startxref scan, /Contents array whitespace boundary, q/Q stack unwinding, cycle guards, and EI delimiter check implemented; brute-force xref rebuild and unclosed BT recovery partial.',
    'partial',
  ),
  'pdf-paths-extgstate.json': vectors('pdf-paths-extgstate', PDF_OWNERS),
  'pdf-patterns-gradients-fills.json': vectors(
    'pdf-shading-composition',
    [`${CORE}/formats/pdf/contentStream.ts`, ...PDF_OWNERS],
    'Shading/function spec validation and graceful PDF_PATTERN_UNSUPPORTED / PDF_SHADING_UNSUPPORTED diagnostics implemented; gradient & tiling rendering unimplemented.',
    'partial',
  ),
  'pdf-patterns-shadings-ocg.json': vectors('pdf-patterns-ocg-sig', PDF_OWNERS),
  'pdf-prepress-outputintents.json': vectors('pdf-graphics-ctm', PDF_OWNERS),
  'pdf-producer-formatting-quirks.json': vectors(
    'pdf-color-producers',
    [`${CORE}/formats/pdf/contentStream.ts`, `${CORE}/formats/pdf/textBlocks.ts`, ...PDF_OWNERS],
    'TJ regime classification, Rotate/CTM orientation, and Symbolic font flags handled; double-strike fake bold dedup and header/footer XObject suppression partial.',
    'partial',
  ),
  'pdf-semantic-structure-reflow.json': vectors(
    'pdf-color-producers',
    [`${CORE}/formats/pdf/interactive.ts`, `${CORE}/formats/pdf/textBlocks.ts`, ...PDF_OWNERS],
    'StructTreeRoot heading detection implemented; PDF 2.0 RoleMapNS, FENote, Artifact types, and semantic table row groups partial/unimplemented.',
    'partial',
  ),
  'pdf-signatures-dss.json': vectors('pdf-patterns-ocg-sig', PDF_OWNERS),
  'pdf-streams-filters-images.json': vectors('pdf-graphics-ctm', PDF_OWNERS),
  'pdf-syntax-xref.json': vectors('pdf-syntax-xref', PDF_OWNERS),
  'pdf-tagged-attributes-layout.json': vectors('pdf-interactive-structure', PDF_OWNERS),
  'pdf-tagged-structure.json': vectors('pdf-interactive-structure', PDF_OWNERS),
  'pdf-text-layout-bidi.json': vectors('pdf-doc-formatting', PDF_OWNERS),
  'pdf-text-operators.json': vectors('pdf-fonts-security', PDF_OWNERS),
  'pdf-type3-encodings-cmaps.json': vectors('pdf-fonts-security', PDF_OWNERS),
  'pdf-typography-metrics.json': vectors('pdf-doc-formatting', PDF_OWNERS),
  'pdf-vector-precision-layout.json': vectors(
    'pdf-color-producers',
    [`${CORE}/formats/pdf/contentStream.ts`, ...PDF_OWNERS],
    'CTM composition, Bezier shorthands, fill/stroke paint order, and dash state implemented; flatness/smoothness tolerance and exact clip intersection partial.',
    'partial',
  ),
  'pdf-viewer-rendering-edge-cases.json': vectors(
    'pdf-viewer-edge-cases',
    [`${CORE}/formats/pdf/filters.ts`, `${REND}/pdfHtml.ts`, ...PDF_OWNERS],
    'Flate/LZW predictor validation & row/pixel sizing, Rec.601 SMask luminosity helper, and hairline 0 w clamping to 1 device pixel in SVG implemented; full knockout/isolated transparency group compositing partial.',
    'partial',
  ),
  'pml-comments-shows.json': vectors('presentation-comments-shows', [`${OOXML}/presentationShows.ts`]),
  'pml-layout-text-hf.json': vectors('presentation-text-layout', [`${PPTX}/text.ts`, `${PPTX}/masters.ts`]),
  'pml-masters-view-ink.json': vectors(
    'presentation-masters-anim',
    [`${PPTX}/index.ts`, `${PPTX}/masters.ts`, 'tools/validation/src/facts/viewerOracle.ts'],
    'Master/layout bg & showMasterSp cascade, notes, and safe action filtering implemented; InkML, viewProps guides, and runtime timeline animations unimplemented.',
    'partial',
  ),
  'pml-media-smartart-effects.json': vectors(
    'presentation-visuals-media',
    [`${PPTX}/shapes.ts`, `${PPTX}/table.ts`, `${PPTX}/text.ts`, `${PPTX}/index.ts`, 'tools/validation/src/facts/viewerOracle.ts'],
    'Crop, shape style refs, bodyPr insets/anchor, tables, and hanging bullets implemented; 3D scenes, WordArt warp, Morph transitions, and media playback partial/unimplemented.',
    'partial',
  ),
  'pml-slides-placeholders.json': vectors('presentation-slides', [`${PPTX}/index.ts`, `${PPTX}/masters.ts`]),
  'pml-transitions-timing.json': vectors('presentation-transitions', [`${PPTX}/index.ts`]),
  'style-resolution.json': vectors('style-resolution', [`${DOCX}/styles.ts`, `${ODF}/styles.ts`]),
  'units-measures.json': vectors('units', [`${OOXML}/units.ts`, `${ODF}/units.ts`]),
  'wml-columns-bidi-sdt.json': vectors('columns-bidi-sdt', [`${DOCX}/sections.ts`]),
  'wml-decorations-borders.json': vectors('decorations-borders', [`${DOCX}/paragraph.ts`]),
  'wml-drawings-images.json': vectors('drawings', [`${DOCX}/drawing.ts`]),
  'wml-fields.json': vectors('fields', [`${DOCX}/fields.ts`]),
  'wml-fonts-scripts.json': vectors('fonts-scripts', [`${OOXML}/fonts.ts`]),
  'wml-forms-controls.json': vectors('form-controls', [`${OOXML}/formControls.ts`]),
  'wml-links-notes.json': vectors('links-notes', [`${DOCX}/index.ts`]),
  'wml-numbering.json': vectors('numbering', [`${DOCX}/numbering.ts`]),
  'wml-paragraph-layout.json': vectors('paragraph-layout', [`${DOCX}/paragraph.ts`]),
  'wml-paragraph-run.json': vectors('paragraph-layout', [`${DOCX}/run.ts`, `${DOCX}/paragraph.ts`]),
  'wml-revisions-comments.json': vectors('revisions-comments', [`${DOCX}/index.ts`]),
  'wml-sections-pages.json': vectors('page-layout', [`${DOCX}/sections.ts`]),
  'wml-settings-metadata.json': vectors('settings-metadata', [`${DOCX}/index.ts`]),
  'wml-tables-advanced.json': vectors('tables-advanced', [`${DOCX}/table.ts`]),
  'wml-tables.json': vectors('tables', [`${DOCX}/table.ts`]),
  'wml-tabs-breaks.json': vectors('tabs-breaks', [`${DOCX}/run.ts`]),
};

// ---------------------------------------------------------------------------
// Round 30 (#30) per-fact overrides: specific module + specific Round 30 test file
// ---------------------------------------------------------------------------

function r30(
  ids: readonly string[],
  ownerFiles: readonly string[],
  verifiedBy: readonly string[],
  notes?: string,
): Record<string, FactCoverageSpec> {
  const spec: FactCoverageSpec = { ownerFiles, verificationKind: 'unit-test', verifiedBy, ...(notes ? { notes } : {}) };
  return Object.fromEntries(ids.map((id) => [id, spec]));
}

function safeIgnore(id: string, ownerFiles: readonly string[], verifiedBy: readonly string[], notes: string) {
  return { [id]: { ownerFiles, verificationKind: 'safe-ignore', verifiedBy, notes } as FactCoverageSpec };
}

export const FACT_ID_OVERRIDES: Readonly<Record<string, FactCoverageSpec>> = {
  // --- Campaign 2 (office-format-facts c7270fd): explicit overrides for facts with new Lean vectors ---
  'odf.page.headerFooterDynamicSpacing': {
    ownerFiles: [`${ODF}/styles.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/page-layout.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'headerFooterOffsetPt implements both static max(minH, C) + gap and dynamic max(minH, C) + max(0, gap - C) matching Lean vectors odf-header-dynamic-spacing-{true,false}.',
  },
  'wml.pPr.softOverflowEmptyAbsorption': {
    ownerFiles: ['packages/paginator/src/paginate.ts'],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/page-layout.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'Vector wml-soft-overflow-empty-absorbed checks the Lean predicate against an inline mirror of the private ' +
      'paginator predicate isOverflowAbsorbableEmptyParagraph; it does not call the paginator directly.',
  },
  // --- Campaign 4 (office-format-facts fb498ca, #67): explicit overrides for facts with new Lean vectors ---
  'pdf.fontprog.type1LenIVThresholdAndFontMatrix': {
    ownerFiles: ['packages/wasm-media/src/type1.rs', 'packages/wasm-media/src/index.ts'],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-fonts-security.json`, T_CONFORMANCE, 'packages/wasm-media/tests/type1.test.ts'],
    implementationStatus: 'implemented',
    notes:
      '/lenIV 0 charstrings are decrypted with no IV bytes skipped and /lenIV < 0 is read in the clear (type1.rs decrypt_charstring). ' +
      'Pure-scale FontMatrix arrays keep their native em (CFF FontMatrix); shears are baked into 1000-upm outlines (Xform). ' +
      'Vectors type1-leniv-0-encrypted, type1-leniv-neg1-unencrypted and fontmatrix-sheared-not-pure-scale probe the real wasm-media converter.',
  },
  'pdf.layout.trmAnisotropicHorizontalScale': {
    ownerFiles: [`${CORE}/formats/pdf/contentStream.ts`, `${REND}/pdfHtml.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [
      `${CONF}/pdf-fonts-security.json`,
      T_CONFORMANCE,
      'packages/core/tests/pdf-type1-and-scale.test.ts',
      'packages/renderer/tests/pdf-type1-and-scale-render.test.ts',
    ],
    implementationStatus: 'implemented',
    notes:
      'contentStream.ts sets PdfTextSpan.horizontalScale = (sx / sy) * Tz when |ratio - 1| > 0.005, from the text rendering matrix, and pdfHtml.ts applies it to the span. ' +
      'Vector trm-anisotropic-w9-096-applies parses a 7.68 0 0 8 Tm span through parsePdf.',
  },
  'wml.hdrFtr.floatingAndTrailingEmptyParaFlowHeight': {
    ownerFiles: [`${REND}/html.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/page-layout.json`, T_CONFORMANCE, 'packages/renderer/tests/round34-header-footer-reflow.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'headerFooterParagraphSimple gives floating anchored images (layout set) zero flow height, and estimateCompactHeaderFooterHeightPt drops the trailing empty paragraph after a header table, so neither pushes the body frame. ' +
      'Vectors hdr-floating-frame-zero-flow and hdr-trailing-empty-after-tbl-zero-flow render synthetic DOCX headers through renderDocumentToHtml and read the page padding.',
  },
  // --- DrawingML charts (OOXML chart parser + SVG renderer) ---
  ...r30(
    [
      'dml.chart.plotAreaFamilies',
      'dml.chart.groupingAndBarDir',
      'dml.chart.axesAndScaling',
      'dml.chart.dataLabelsAndLegendEntries',
      'dml.chart.blanksAndVisibility',
      'dml.chart.spPrAndTxPrStyling',
    ],
    [`${DOCX}/chart.ts`, `${REND}/chart.ts`],
    [T_R30_RENDER],
  ),
  // --- DrawingML shapes / transforms ---
  ...r30(
    [
      'dml.presetGeom.catalogAndGuides',
      'dml.custGeom.paths',
      'dml.bodyPr.layoutAndColumns',
      'dml.effectLst.primitives',
      'dml.group.nestedComposition',
      'dml.nvPr.visibilityAndLocks',
    ],
    [`${PPTX}/shapes.ts`],
    [T_R30_DML],
  ),
  // --- DrawingML theme colors / fills ---
  ...r30(
    [
      'dml.color.altColorSpaces',
      'dml.color.sysClrAndPhClr',
      'dml.color.modifierPipeline',
      'dml.fill.variants',
      'dml.fill.pathGradientAndTile',
      'dml.theme.fmtSchemeIndices',
    ],
    [`${OOXML}/theme.ts`],
    [T_R30_DML],
  ),
  // --- Markup Compatibility & Extensibility ---
  ...r30(
    [
      'mce.ignorable.scopingRules',
      'mce.mustUnderstand.abort',
      'mce.processContent.wildcardsAndAttrs',
      'mce.officeExtensionNamespaces',
      'mce.subsumptionAndChoiceStrategy',
    ],
    [`${OOXML}/mce.ts`],
    [T_R30_SECURITY],
  ),
  ...safeIgnore(
    'mce.preserveElementsAndAttributes',
    [`${OOXML}/mce.ts`],
    [T_R30_SECURITY],
    'Preserve* only matters to round-trip editors; a read-only viewer never re-serialises, and the Round 30 tests assert the input tree is not mutated.',
  ),
  // --- ODF charts ---
  ...r30(
    [
      'odf.chart.stackingAndOrientation',
      'odf.chart.axisBoundsAndLog',
      'odf.chart.legendPosition',
      'odf.chart.dataPointsAndLabels',
      'odf.chart.emptyCellsAndLocalTable',
    ],
    [`${ODF}/chart.ts`],
    [T_R30_ODF],
  ),
  // --- ODF colors / gradients ---
  ...r30(
    [
      'odf.color.drawFillEnum',
      'odf.color.hatchAndFillImage',
      'odf.color.opacityGradient',
      'odf.gradient.geometryAndIntensity',
      'odf.gradient.multiStop',
      'odf.color.loextTheme',
    ],
    [`${ODF}/styles.ts`],
    [T_R30_ODF],
  ),
  // --- ODF foreign content / fallback ---
  ...r30(
    [
      'odf.foreign.conformanceClasses',
      'odf.foreign.processContentDefaults',
      'odf.foreign.libreOfficeNamespaces',
      'odf.frame.representationCascade',
      'odf.foreign.annotationIsolation',
      'odf.foreign.unknownPreservationAndDrop',
    ],
    [`${ODF}/odt.ts`],
    [T_R30_ODF],
  ),
  // --- ODF math (MathML) ---
  ...r30(
    [
      'odf.math.rootsAndRows',
      'odf.math.underOverAndPrescripts',
      'odf.math.mtable',
      'odf.math.stretchyFenceEncoding',
      'odf.math.semanticsAndManifest',
    ],
    [`${ODF}/mathml.ts`],
    [T_R30_ODF],
  ),
  // --- ODF presentation slides ---
  ...r30(
    [
      'odf.impress.pageGeometry',
      'odf.impress.placeholders',
      'odf.impress.textBox',
      'odf.impress.zOrder',
      'odf.impress.notes',
    ],
    [`${ODF}/odp.ts`],
    [T_R30_ODF],
  ),
  // --- ODF presentation layout / text / header-footer ---
  ...r30(
    [
      'odf.impress.masterOutlineStyles',
      'odf.impress.listLevelStyles',
      'odf.impress.pageLayoutPlaceholders',
      'odf.impress.hfDeclResolution',
      'odf.draw.fitAndShrinkModes',
      'odf.impress.frameClassRoles',
    ],
    [`${ODF}/odp.ts`],
    [T_R30_ODF],
  ),
  // --- ODF draw shapes / tables ---
  ...r30(
    [
      'odf.draw.primitiveShapes',
      'odf.draw.transformOrderAndMatrix',
      'odf.draw.textAreaBoxProps',
      'odf.draw.shadowProps',
      'odf.draw.layersAndZIndex',
    ],
    [`${ODF}/odp.ts`, `${ODF}/styles.ts`],
    [T_R30_ODF],
  ),
  // --- ODF security / encryption ---
  ...r30(
    [
      'odf.security.cipherAlgorithms',
      'odf.security.keyDerivation',
      'odf.security.startKeyAndChecksum',
      'odf.security.unencryptedStreams',
      'odf.security.editProtectionHashes',
    ],
    [`${CORE}/archive/opc.ts`],
    [T_R30_SECURITY],
  ),
  ...safeIgnore(
    'odf.security.digitalSignatures',
    [`${CORE}/archive/opc.ts`],
    [T_R30_SECURITY],
    'Signatures (META-INF/documentsignatures.xml) are never verified or trusted by the viewer; they are safely ignored and no trust UI is shown.',
  ),
  // --- ODF settings / metadata ---
  ...r30(
    [
      'odf.meta.coreElements',
      'odf.meta.documentStatistic',
      'odf.meta.userDefined',
      'odf.settings.configItemSets',
      'odf.package.officeVersion',
    ],
    [`${ODF}/odt.ts`, `${CORE}/archive/opc.ts`],
    [T_R30_ODF, T_R30_SECURITY],
  ),
  ...safeIgnore(
    'odf.meta.manifestRdf',
    [`${CORE}/archive/opc.ts`],
    [T_R30_ODF],
    'manifest.rdf metadata graph carries no rendering semantics; ignored.',
  ),
  // --- OMML math ---
  ...r30(
    [
      'omml.paraAndJustification',
      'omml.radical',
      'omml.scriptVariantsAndPre',
      'omml.naryOperators',
      'omml.matrix',
      'omml.accentsFunctionsLimitsBoxes',
      'omml.runStyleAndNormalText',
    ],
    [`${DOCX}/math.ts`],
    [T_R30_DML],
  ),
  // --- OPC security / encryption ---
  ...r30(
    [
      'opc.security.cfbAgileVsStandard',
      'opc.security.wmlProtection',
      'opc.security.macroContentTypes',
      'opc.security.ddeAndFieldVectors',
      'opc.security.externalVectorsAndXmlSafety',
    ],
    [`${OOXML}/security.ts`, `${CORE}/detect.ts`],
    [T_R30_SECURITY],
  ),
  ...safeIgnore(
    'opc.security.xmlDigitalSignatures',
    [`${CORE}/archive/opc.ts`],
    [T_R30_SECURITY],
    'XML-DSig parts (_xmlsignatures) are surfaced as presence metadata only; the viewer neither validates nor trusts them.',
  ),
  // --- PML layout / text / header-footer ---
  ...r30(
    [
      'dml.lstStyle.nineLevelCascade',
      'dml.bullets.autoNumSchemes',
      'dml.bullets.appearance',
      'dml.bodyPr.autofitModes',
      'pml.ph.inheritanceChain',
    ],
    [`${PPTX}/text.ts`, `${PPTX}/masters.ts`],
    [T_R30_DML],
  ),
  // --- PML slides / placeholders ---
  ...r30(
    ['pml.slideList', 'pml.slideSize', 'pml.hierarchy', 'pml.placeholder', 'pml.shapeTree', 'pml.textBody', 'pml.notes'],
    [`${PPTX}/index.ts`, `${PPTX}/masters.ts`],
    [T_R30_DML],
  ),
  // --- Units & measures ---
  ...r30(
    [
      'units.dml-angle',
      'units.dml-fixed-percentage',
      'units.hundredth-point',
      'units.wml-tbl-width',
      'units.signed-twip',
      'units.odf-lengths',
      'units.odf-rel-star-percent',
    ],
    [`${OOXML}/units.ts`, `${ODF}/units.ts`],
    [T_R30_SECURITY],
  ),
  // --- WML settings / metadata ---
  ...r30(
    [
      'wml.docProps.coreDetails',
      'wml.docProps.appStats',
      'wml.docProps.customVt',
      'wml.settings.layoutFlags',
      'wml.compat.legacyFlags',
      'wml.settings.viewAndTemplate',
    ],
    [`${DOCX}/index.ts`],
    [T_R30_SECURITY],
  ),
  // --- Style resolution ---
  ...r30(
    [
      'style.ooxml.docDefaults',
      'style.ooxml.linkedStyles',
      'style.ooxml.uiAndNextMetadata',
      'style.odf.defaultStyle',
      'style.odf.autoVsCommon',
      'style.odf.familyScoping',
    ],
    [`${DOCX}/styles.ts`, `${ODF}/styles.ts`],
    [T_R30_SECURITY, T_R30_ODF],
  ),
  ...r30(
    [
      'opc.docProps.parts',
      'opc.rels.targetResolution',
      'opc.content-types.normalization',
      'opc.odf.mimetypeZipRules',
      'opc.odf.manifestEntries',
      'opc.odf.xmlStreamsSplit',
    ],
    [`${CORE}/archive/opc.ts`, `${DOCX}/index.ts`, `${ODF}/odt.ts`, `${ODF}/odp.ts`],
    [T_R30_SECURITY, T_R30_ODF],
  ),
  ...r30(['odf.chart.classes'], [`${ODF}/chart.ts`], [T_R30_ODF]),
  ...r30(['odf.draw.enhancedGeometry'], [`${ODF}/odp.ts`], [T_R30_ODF]),
  ...r30(['odf.math.tokens'], [`${ODF}/mathml.ts`], [T_R30_ODF]),
  ...r30(['pml.master.txStyles'], [`${CORE}/formats/pptx/masters.ts`, `${CORE}/formats/pptx/text.ts`], [T_R30_DML]),
  ...safeIgnore(
    'style.ooxml.latentStyles',
    [`${DOCX}/styles.ts`],
    [T_R30_SECURITY],
    'w:latentStyles only describes UI visibility of built-in styles not materialised in styles.xml; no rendering effect.',
  ),
  // --- Round 31 (#31) per-fact overrides ---
  ...r30(['opc.interleaving.pieces'], [`${CORE}/archive/opc.ts`], [T_R31_OOXML, T_SPEC]),
  ...r30(['mce.applicationDefinedExtensionElements'], [`${OOXML}/mce.ts`], [T_R31_OOXML, T_R30_SECURITY, T_SPEC]),
  ...r30(
    ['pml.slides.colorMapAndOverride', 'pml.slides.layoutTypesAndFlags', 'pml.slides.spTreeAndMasterZOrder'],
    [`${PPTX}/index.ts`, `${PPTX}/masters.ts`],
    [T_R31_OOXML, T_R30_DML, T_SPEC],
  ),
  ...r30(['dml.color.clrMapOverride'], [`${OOXML}/theme.ts`, `${PPTX}/index.ts`], [T_R31_OOXML, T_R30_DML, T_SPEC]),
  ...r30(
    ['dml.line.customDashStops', 'dml.line.lnRefSchemeCascade'],
    [`${PPTX}/shapes.ts`],
    [T_R31_OOXML, T_SPEC],
  ),
  ...r30(['pml.comments.modernThreaded'], [`${PPTX}/index.ts`, `${OOXML}/presentationShows.ts`], [T_R31_OOXML, T_SPEC]),
  ...r30(['wml.settings.clrSchemeAndDocVars'], [`${DOCX}/index.ts`, `${DOCX}/fields.ts`], [T_R31_OOXML, T_R30_SECURITY, T_SPEC]),
  ...r30(['wml.sdt.placeholderAndMeta'], [`${DOCX}/paragraph.ts`], [T_R31_OOXML, T_SPEC]),
  ...r30(['wml.control.activeXOcx'], [`${DOCX}/paragraph.ts`], [T_R31_OOXML, T_SPEC]),
  ...r30(['units.odf-angle'], [`${ODF}/units.ts`], [T_R31_ODF, T_R30_SECURITY, T_SPEC]),
  ...r30(['odf.package.singleXmlDocument'], [`${ODF}/index.ts`], [T_R31_ODF, T_R30_ODF, T_SPEC]),
  ...r30(['odf.security.pgpRecipientKeys'], [`${ODF}/odt.ts`, `${ODF}/odp.ts`], [T_R31_ODF, T_R30_SECURITY, T_SPEC]),
  ...r30(
    ['odf.list.numberedParagraph', 'odf.outlineStyle.chapterNumbering'],
    [`${ODF}/odt.ts`],
    [T_R31_ODF, T_SPEC],
  ),
  ...r30(['odf.p.autoTextIndent', 'odf.p.orphansAndWidows'], [`${ODF}/styles.ts`], [T_R31_ODF, T_SPEC]),
  'odf.p.contextualSpacingRules': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/odt.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_R31_ODF, T_SPEC, 'packages/core/tests/c3-r6-odf-pptx-parity.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Named-ancestor contextual-spacing matching and <text:section> content-area boundary enforced in odf/styles.ts + odf/odt.ts.',
  },
  ...r30(
    ['odf.annotation.metadataAndDisplay', 'odf.annotation.loextReplyThread'],
    [`${ODF}/odt.ts`],
    [T_R31_ODF, T_SPEC],
  ),
  ...r30(
    ['odf.field.pagination', 'odf.field.crossReferences', 'odf.field.variablesAndExpressions'],
    [`${ODF}/odt.ts`],
    [T_R31_ODF, T_SPEC],
  ),
  ...r30(
    ['odf.forms.radioAndComboValues', 'odf.forms.inlineTextInputAndContentControls'],
    [`${ODF}/odt.ts`],
    [T_R31_ODF, T_SPEC],
  ),
  ...r30(['odf.impress.backgroundAndMasterVisibility'], [`${ODF}/odp.ts`], [T_R31_ODF, T_R30_ODF, T_SPEC]),
  ...r30(['odf.draw.strokeJoinCapAndOpacity'], [`${ODF}/odp.ts`, `${ODF}/styles.ts`], [T_R31_ODF, T_SPEC]),
  // --- Round 34 (#34) font facts ---
  ...r30(
    [
      'odf.font.descriptors',
      'odf.font.metricsAndSpacing',
      'odf.font.loEmbeddedPackaging',
      'odf.font.calcImpressDefaults',
    ],
    [`${ODF}/styles.ts`, `${ODF}/odt.ts`, `${ODF}/odp.ts`],
    [T_CONFORMANCE, T_SPEC, T_R31_ODF],
  ),
  ...r30(
    ['dml.rPr.typefaceAndThemeTokens', 'pml.embeddedFontLst'],
    [`${PPTX}/text.ts`, `${PPTX}/index.ts`, `${OOXML}/theme.ts`],
    [T_R30_DML, T_CONFORMANCE, T_SPEC],
  ),
  ...r30(
    [
      'wml.font.odttfDeobfuscation',
      'wml.sym.element',
      'wml.rFonts.cascadeMerge',
      'wml.fonts.metricsAndSpacing',
      'wml.fonts.w14OpenType',
    ],
    [`${OOXML}/fonts.ts`, `${DOCX}/run.ts`, `${DOCX}/styles.ts`],
    [T_CONFORMANCE, T_SPEC, T_R31_OOXML],
  ),
  // --- Rounds #43–#49 empirical viewer findings ---
  'pdf.layout.tjAdjustmentRegimes': {
    ownerFiles: [`${CORE}/formats/pdf/specHelpers.ts`, `${CORE}/formats/pdf/contentStream.ts`, 'tools/validation/src/facts/viewerOracle.ts'],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-doc-formatting.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes: 'classifyTjAdjustment implemented in specHelpers.ts, used in contentStream.ts, and verified by 4 Lean tj-regime-* vectors.',
  },
  'wml.footnotes.leadingSpaceAlignment': {
    ownerFiles: [`${DOCX}/index.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/links-notes.json`, T_CONFORMANCE, T_SPEC],
    implementationStatus: 'implemented',
    notes: 'measurePreMarkerLeadingSpaces / stripPreMarkerInlines / applyPreMarkerAlignment implemented in docx/index.ts.',
  },
  // --- Rounds #50–#51 WML dropCap/defaults/outlineLvl & PDF archival/forms ---
  'wml.pPr.framePrDropCap': {
    ownerFiles: [`${DOCX}/styles.ts`, `${REND}/html/blocks.ts`, `${REND}/css.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'implemented',
    notes: 'w:framePr dropCap/lines parsed in docx/styles.ts and rendered as .odv-drop-cap-frame without CSS ::first-letter double scaling.',
  },
  'wml.default.size': {
    ownerFiles: [`${DOCX}/styles.ts`, `${REND}/css.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'implemented',
    notes: 'Omitted w:sz defaults to 20 half-points (10pt) on .odv-root[data-format="docx"] in renderer css.ts.',
  },
  'wml.pPr.outlineLvl': {
    ownerFiles: [`${DOCX}/styles.ts`, `${REND}/css.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/columns-bidi-sdt.json`, T_CONFORMANCE, T_SPEC],
    implementationStatus: 'implemented',
    notes: 'w:outlineLvl maps 0..8 to headings without implicit browser UA font-size or bold weight in css.ts.',
  },
  'pdf.forms.tuAccessibleLabel': {
    ownerFiles: [`${CORE}/formats/pdf/interactive.ts`, ...PDF_OWNERS],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes: 'extractWidgetTu in interactive.ts resolves /TU and inherited /Parent /TU with precedence over /Contents and /T; verified by Lean widget-label-* vectors.',
  },
  'pdf.forms.buttonTextChoiceSemantics': {
    ownerFiles: [`${CORE}/formats/pdf/interactive.ts`, `${REND}/pdfHtml.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'implemented',
    notes: 'Checkbox/radio /V /Off suppresses literal "Off" text and renders checkmark only when checked in pdfHtml.ts.',
  },
  'pdf.archival.pdfaForbiddenFeatures': {
    ownerFiles: PDF_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE, T_SPEC],
    implementationStatus: 'implemented',
    notes: 'isPdfA1Permitted implemented in specHelpers.ts and verified by Lean pdfa1-* vectors.',
  },
  'pdf.archival.pdfxBoxExclusivity': {
    ownerFiles: PDF_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE, T_SPEC],
    implementationStatus: 'implemented',
    notes: 'hasPdfXBoxConflict implemented in specHelpers.ts and verified by Lean pdfx-trim-and-art-conflict vector.',
  },
  'pdf.fontprog.subsetPrefixNormalization': {
    ownerFiles: PDF_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes: 'isValidSubsetPrefix implemented in specHelpers.ts and verified by Lean subset-prefix-* vectors.',
  },
  'pdf.formap.quaddingAlignment': {
    ownerFiles: [`${CORE}/formats/pdf/interactive.ts`, ...PDF_OWNERS],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE, T_SPEC],
    implementationStatus: 'implemented',
    notes: 'resolveFormQuadding implemented in specHelpers.ts, wired in interactive.ts, and verified by Lean form-quadding-1-center.',
  },
  'pdf.formap.txCombMaxLenAndFlags': {
    ownerFiles: [`${CORE}/formats/pdf/interactive.ts`, ...PDF_OWNERS],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE, T_SPEC],
    implementationStatus: 'implemented',
    notes: 'isCombField and computeCombCellPt implemented in specHelpers.ts, wired in interactive.ts, and verified by Lean comb-100pt-5-cells.',
  },
  'pdf.formap.daInheritanceAndAutoSize': {
    ownerFiles: PDF_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes: 'isAutoFontSizeDa implemented in specHelpers.ts and verified by Lean da-0-tf-auto-size.',
  },
  'pdf.parse.inlineImageEiDisambiguation': {
    ownerFiles: PDF_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes: 'isDelimitedInlineImageEi implemented in specHelpers.ts and verified by Lean inline-image-ei-delimited.',
  },
  'pdf.vec.clipAppliesToCompoundAndStrokedPaths': {
    ownerFiles: [`${CORE}/formats/pdf/contentStream.ts`, `${REND}/pdfHtml.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [
      `${CONF}/pdf-paths-extgstate.json`,
      T_CONFORMANCE,
      'packages/core/tests/round7-pdf-parity.test.ts',
      'packages/renderer/tests/round7-pdf-render.test.ts',
    ],
    implementationStatus: 'implemented',
    notes:
      'ContentInterpreter propagates clipRect onto compound fills and stroked/curve paths; pdfHtml.ts emits SVG <clipPath> per distinct clipRect.',
  },
  // --- Campaign 3 (office-format-facts PRs #58–#61 @ 085dd5a) ---
  'dml.chart.catNumFmtAndDate1904': {
    ownerFiles: [`${DOCX}/chartNumberFormat.ts`, `${DOCX}/chart.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/charts.json`, T_CONFORMANCE, 'packages/core/tests/c3-r4-docx-parity.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'chartNumberFormat.ts implements 1900/1904 serial conversion and m/mm minute vs month disambiguation; chart.ts applies sourceLinked=0 c:numFmt overrides.',
  },
  'dml.chart.stockChartHiLowLines': {
    ownerFiles: [`${DOCX}/chart.ts`, `${REND}/chart.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/c3-r4-docx-parity.test.ts', 'packages/paginator/tests/c3-r4-pagination-parity.test.ts'],
    implementationStatus: 'implemented',
    notes: 'c:stockChart series with a:ln/a:noFill and marker symbol none omit polylines/markers while preserving date categories and visible series.',
  },
  'dml.textRun.gradFillAndOutline': {
    ownerFiles: [`${PPTX}/shapes.ts`, `${PPTX}/text.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/c3-r6-odf-pptx-parity.test.ts'],
    implementationStatus: 'implemented',
    notes: 'a:rPr/a:gradFill resolves representative stop color when a:solidFill is absent and a:rPr/a:ln maps to textEffect outline.',
  },
  'odf.color.bitmapTilePhysicalDpiAndBackdrop': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/units.ts`, `${ODF}/odp.ts`, `${REND}/html/slides.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/c3-r6-odf-pptx-parity.test.ts', 'packages/renderer/tests/c3-r6-slides-render.test.ts'],
    implementationStatus: 'implemented',
    notes: 'Zero/omitted draw:fill-image-width/height derives physical tile size from JPEG JFIF DPI or PNG pHYs and emits repeat/backdrop CSS and SVG patterns.',
  },
  'odf.draw.wrapDefaultAndAnchorMapping': {
    ownerFiles: [`${ODF}/odt.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [
      'packages/core/tests/c3-r6-odf-pptx-parity.test.ts',
      'packages/core/tests/c3-r7-odp-pptx-odt-parity.test.ts',
      'packages/paginator/tests/c3-r7-odt-float-parity.test.ts',
    ],
    implementationStatus: 'implemented',
    notes: 'style:wrap=dynamic/parallel maps to square float layout for char/paragraph/page/frame anchors while as-char remains inline in the line box.',
  },
  'pdf.fontprog.sfntStyleMetadataFallback': {
    ownerFiles: [`${CORE}/formats/pdf/fonts.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-fonts-security.json`, T_CONFORMANCE, 'packages/core/tests/c3-r3-pdf-deep-parity.test.ts'],
    implementationStatus: 'implemented',
    notes: 'readTrueTypeStyle reads embedded FontFile2 head.macStyle and OS/2 usWeightClass/fsSelection when BaseFont and FontDescriptor omit style flags.',
  },
  'pdf.fontprog.symbolicTrueTypeEmptyToUnicode': {
    ownerFiles: [`${CORE}/formats/pdf/fonts.ts`, `${CORE}/formats/pdf/embeddedTtf.ts`, `${REND}/pdfHtml.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [
      `${CONF}/pdf-fonts-security.json`,
      T_CONFORMANCE,
      'packages/core/tests/c3-r8-pdf-charts-parity.test.ts',
      'packages/renderer/tests/c3-r8-pdf-charts-render.test.ts',
    ],
    implementationStatus: 'implemented',
    notes: 'Symbolic TrueType fonts with no /Encoding and empty /ToUnicode decode via embedded FontFile2 cmap and register OTS-compliant font/ttf @font-face assets.',
  },
  'pdf.imgmask.doInheritsBlendModeAndClip': {
    ownerFiles: [`${CORE}/formats/pdf/contentStream.ts`, `${CORE}/formats/pdf/images.ts`, `${REND}/pdfHtml.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [
      `${CONF}/pdf-paths-extgstate.json`,
      T_CONFORMANCE,
      'packages/core/tests/c3-r2-pdf-parity.test.ts',
      'packages/renderer/tests/c3-r2-pdf-render.test.ts',
    ],
    implementationStatus: 'implemented',
    notes: 'Image XObject Do inherits active ExtGState /BM and clipRect, emitted by pdfHtml.ts as mix-blend-mode and clip-path inset().',
  },
  'pdf.text.trStrokeAndSyntheticBold': {
    ownerFiles: [`${CORE}/formats/pdf/contentStream.ts`, `${REND}/pdfHtml.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/c3-r3-pdf-deep-parity.test.ts', 'packages/renderer/tests/c3-r3-pdf-deep-render.test.ts'],
    implementationStatus: 'implemented',
    notes: 'contentStream.ts handles Tr 1/5 outline strokes and Tr 2/6 synthetic bold; pdfHtml.ts renders -webkit-text-stroke and bold spans.',
  },
  'pdf.vec.paintersOrderInterleaving': {
    ownerFiles: [`${CORE}/formats/pdf/contentStream.ts`, `${REND}/pdfHtml.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [
      `${CONF}/pdf-paths-extgstate.json`,
      T_CONFORMANCE,
      'packages/core/tests/c3-r3-pdf-deep-parity.test.ts',
      'packages/renderer/tests/c3-r3-pdf-deep-render.test.ts',
    ],
    implementationStatus: 'implemented',
    notes: 'pdfHtml.ts renderGraphicsLayers interleaves SVG path runs and raster images in ISO 32000-1 §8.2 painter order using _z stream indices.',
  },
  'pdf.edge.urwAndComputerModernBaseFonts': {
    ownerFiles: [`${CORE}/formats/pdf/fonts.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/c3-r2-pdf-parity.test.ts', 'packages/core/tests/c3-r3-pdf-deep-parity.test.ts'],
    implementationStatus: 'implemented',
    notes: 'fonts.ts maps URW Base-35 (NimbusRomNo9L/NimbusSanL/NimbusMonL) and TeX Computer Modern (CMR/CMBX/CMTI/CMMI/CMSY/CMTT) prefixes and weights.',
  },
  'wml.drawing.inlineExtentOverflow': {
    ownerFiles: [`${DOCX}/drawing.ts`, `${REND}/chart.ts`, `${REND}/css.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/renderer/tests/c3-r5-docx-chart-render.test.ts'],
    implementationStatus: 'implemented',
    notes: 'Paginated and page-sheet CSS honor explicit wp:extent dimensions on inline charts/images with max-width: none.',
  },
  'wml.tbl.absoluteWidthOverflow': {
    ownerFiles: [`${DOCX}/table.ts`, `${REND}/html/tables.ts`, `${REND}/css.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC, 'packages/core/tests/unit/docx-math-tables-markup.test.ts'],
    implementationStatus: 'implemented',
    notes: 'Fixed-width w:tblW tables emit data-fixed-width="true" in tables.ts with max-width: none in paginated/page-sheet CSS.',
  },
  // --- office-format-facts #64–#65: PDF RTL extraction precedence, AGL .suffix fallback & Ita/Serif quirks ---
  'pdf.layout.rtlExtractionPrecedenceAndMirroring': {
    ownerFiles: ['packages/pdf-a11y/src/scripts.ts', `${CORE}/formats/pdf/contentStream.ts`, ...PDF_OWNERS],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE, 'packages/pdf-a11y/tests/layout-structure.test.ts'],
    implementationStatus: 'partial',
    notes: 'ActualText precedence (contentStream.ts) and visual-order RTL reversal with LTR-run preservation and bracket mirroring (pdf-a11y normalizeVisualRtlSpan) verified by 3 Lean rtl-* vectors; /ReversedChars marked-content reversal (§14.8.2.3.3) is not parsed by ODV core.',
  },
  'pdf.font.aglSuffixFallbackOnUfffd': {
    ownerFiles: [`${CORE}/formats/pdf/fonts.ts`, ...PDF_OWNERS],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/pdf-fonts-security.json`, T_CONFORMANCE, 'packages/core/tests/pdf.test.ts'],
    implementationStatus: 'implemented',
    notes: 'fonts.ts glyphNameToUnicode strips the .suffix before AGL resolution and decode() falls back from a U+FFFD /ToUnicode entry to /Differences; verified by 3 Lean agl-*/tounicode-fffd vectors and the pdf.test.ts InDesign <FFFD> case.',
  },
  'pdf.producer.itaSuffixAndOmittedSerifFlag': {
    ownerFiles: [`${CORE}/formats/pdf/fonts.ts`, ...PDF_OWNERS],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/pdf.test.ts'],
    implementationStatus: 'implemented',
    notes: 'fonts.ts family normalisation recognises trailing Ita/Italic suffixes (InDesign MiloSerifOT-TextIta) and classic serif family names without /Flags bit 2 (Book Antiqua, Garamond); covered by the -Ita italic detection test in pdf.test.ts.',
  },
  // --- Campaign 4 (office-format-facts af5a9eb, PR #66): EOT flags, ODF local-only font URIs, WML hanging-indent tab stop, footnote spacing ---
  'odf.font.embeddedUriLocalOnly': {
    ownerFiles: [`${ODF}/fonts.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/fonts-scripts.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'fonts.ts isExternalHref rejects http:/https:/file:/protocol-relative URIs (EXTERNAL_FONT, never fetched) and normalizeFontHref rejects traversal; vectors odf-font-uri-local-accepted and odf-font-uri-http-rejected drive the real extractOdfEmbeddedFonts through parseDocument on a synthetic ODT.',
  },
  'pml.embeddedFont.eotHeaderAndFlags': {
    ownerFiles: [`${PPTX}/index.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/fonts-scripts.json`, T_CONFORMANCE, 'packages/core/tests/embedded-fonts-odf-pptx.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'pptx/index.ts unwrapUncompressedEot reads Flags at offset 12 and the magic at 34; TTEMBED_SUBSET payloads pass through as SFNT, TTEMBED_XORENCRYPTDATA (0x10000000) payloads are XOR-0x50 decoded, and TTEMBED_TTCOMPRESSED (0x04) payloads are refused with a diagnostic (MTX decompression is not implemented, so they are never passed raw). Vectors eot-subset-0x01-raw-sfnt, eot-mtx-0x04-compressed and eot-xor-0x10000000 classify the real parser output on synthetic PPTX parts.',
  },
  'wml.tabs.hangingIndentImplicitStop': {
    ownerFiles: [`${REND}/html/inlines.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/tabs-breaks.json`, T_CONFORMANCE],
    implementationStatus: 'partial',
    notes:
      'inlines.ts resolveTabLeaderHangingLayout emits the implicit hanging slot (row start = w:left - w:hanging, slot width = w:hanging, first tab lands at w:left) only for paragraphs on the leader layout path (a dot/hyphen/underscore leader or a right/center-aligned tab). Plain-tab hanging paragraphs get no slot and fall back to browser default tabs. Vector tab-hanging-indent-hits-left-stop covers the leader-path case only.',
  },
  'wml.footnotes.interNoteSpacing': {
    ownerFiles: [`${REND}/css.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/renderer/tests/toc-and-footnote-layout.test.ts'],
    implementationStatus: 'partial',
    notes:
      'Paginated footnotes (.odv-page-footnotes li) use margin: 0, so the bottom footnote zone gets no synthetic inter-note gap (asserted by toc-and-footnote-layout.test.ts). Reflow-mode .odv-footnotes li still applies margin: 0 0 0.65rem between notes, which the fact classes as an implicit gap; it does not change paginated page breaks.',
  },
};

// ---------------------------------------------------------------------------
// Loading & verification
// ---------------------------------------------------------------------------

const FACTS_DIR = join(VENDOR_DIR, 'facts');

export function loadVendoredFactSets(factsDir: string = FACTS_DIR): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  const files = readdirSync(factsDir)
    .filter((f) => f.endsWith('.json') && f !== 'facts.schema.json')
    .sort();
  for (const file of files) {
    const doc = JSON.parse(readFileSync(join(factsDir, file), 'utf8')) as { facts?: { id: string }[] };
    out.set(
      file,
      (doc.facts ?? []).map((f) => f.id),
    );
  }
  return out;
}

/** Resolve the coverage entry for one vendored fact (override wins over the fact-set default). */
export function resolveFactCoverage(factSet: string, factId: string): FactCoverageEntry | undefined {
  const spec = FACT_ID_OVERRIDES[factId] ?? FACT_SET_COVERAGE[factSet];
  return spec ? { factSet, ...spec } : undefined;
}

export function verifyFactsLedger(root: string = REPO_ROOT): FactsLedgerReport {
  const errors: string[] = [];
  const sets = loadVendoredFactSets();

  // 1. Disk vs UPSTREAM.json factSets.
  const upstream = JSON.parse(readFileSync(UPSTREAM_MANIFEST_PATH, 'utf8')) as UpstreamManifest;
  const declared = [...(upstream.factSets ?? [])].sort();
  const onDisk = [...sets.keys()];
  for (const f of onDisk.filter((f) => !declared.includes(f))) errors.push(`fact set on disk but not in UPSTREAM.json: ${f}`);
  for (const f of declared.filter((f) => !onDisk.includes(f))) errors.push(`fact set in UPSTREAM.json but missing on disk: ${f}`);

  const allIds = new Map<string, string>();
  for (const [set, ids] of sets) {
    for (const id of ids) {
      if (allIds.has(id)) errors.push(`duplicate fact id ${id} in ${set} and ${allIds.get(id)}`);
      allIds.set(id, set);
    }
  }

  // 2. Every fact mapped.
  const unmapped: string[] = [];
  const byKind: Record<FactVerificationKind, number> = {
    'conformance-vector': 0,
    'spec-clause': 0,
    'unit-test': 0,
    'safe-ignore': 0,
  };
  let mapped = 0;
  const usedSpecs = new Set<FactCoverageSpec>();
  for (const [id, set] of allIds) {
    const entry = resolveFactCoverage(set, id);
    if (!entry) {
      unmapped.push(id);
      continue;
    }
    mapped++;
    byKind[entry.verificationKind]++;
    usedSpecs.add(FACT_ID_OVERRIDES[id] ?? FACT_SET_COVERAGE[set]!);
  }

  // 3. No stale ledger keys.
  const stale: string[] = [];
  for (const set of Object.keys(FACT_SET_COVERAGE)) if (!sets.has(set)) stale.push(set);
  for (const id of Object.keys(FACT_ID_OVERRIDES)) if (!allIds.has(id)) stale.push(id);

  // 4. Every referenced path exists (all ledger specs, not only those resolved).
  const missing = new Set<string>();
  const allSpecs = [...Object.values(FACT_SET_COVERAGE), ...Object.values(FACT_ID_OVERRIDES)];
  for (const spec of allSpecs) {
    if (spec.verifiedBy.length === 0) errors.push('ledger entry with empty verifiedBy');
    for (const p of [...spec.ownerFiles, ...spec.verifiedBy]) if (!existsSync(join(root, p))) missing.add(p);
  }

  const missingFiles = [...missing].sort();
  if (unmapped.length) errors.push(`${unmapped.length} unmapped fact id(s): ${unmapped.join(', ')}`);
  if (stale.length) errors.push(`${stale.length} stale ledger key(s): ${stale.join(', ')}`);
  if (missingFiles.length) errors.push(`${missingFiles.length} missing file(s): ${missingFiles.join(', ')}`);

  return {
    totalFactSets: sets.size,
    totalFacts: allIds.size,
    mappedFacts: mapped,
    unmappedFactIds: unmapped,
    staleFactIds: stale,
    missingFiles,
    byKind,
    errors,
    ok: errors.length === 0,
  };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('factsLedger.ts')) {
  const r = verifyFactsLedger();
  console.log(
    `facts ledger: ${r.mappedFacts}/${r.totalFacts} facts mapped across ${r.totalFactSets} sets ${JSON.stringify(r.byKind)}`,
  );
  for (const e of r.errors) console.error(`  ${e}`);
  process.exit(r.ok ? 0 : 1);
}
