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

import { ROLLUP_FACT_OVERRIDES } from './factsLedgerRollupFacts.js';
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
  /** Implementation status across every vendored fact. A fact with no explicit status counts as `unimplemented`. */
  readonly byStatus: Readonly<Record<FactImplementationStatus, number>>;
  /** Facts whose resolved ledger entry carries no `implementationStatus` (counted in `byStatus.unimplemented`). */
  readonly unannotatedFacts: number;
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
const T_WAVE4C = 'packages/renderer/tests/wave4c-docx-layout.test.ts';
const T_FOOTNOTE_LAYOUT = 'packages/renderer/tests/toc-and-footnote-layout.test.ts';
const T_CHART_RENDER_R5 = 'packages/renderer/tests/c3-r5-docx-chart-render.test.ts';
const T_METAFILE_TS = 'packages/core/tests/unit/metafile-to-svg.test.ts';
const T_WASM_MEDIA = 'packages/wasm-media/tests/wasm-media.test.ts';
const T_WASM_WMF = 'packages/wasm-media/tests/wmf.test.ts';
const T_VML_WATERMARK = 'packages/core/tests/oxpt-complicated-layout.test.ts';
const T_VML_HOSTS = 'packages/core/tests/oracle-recall-fixes.test.ts';
const T_VML_SHAPES = 'packages/core/tests/unit/docx-charts-textboxes-wave28.test.ts';
const T_VML_PICTURES = 'packages/core/tests/unit/docx-charts-groups-smartart.test.ts';

const DOCX = `${CORE}/formats/docx`;
const ODF = `${CORE}/formats/odf`;
const PPTX = `${CORE}/formats/pptx`;
const OOXML = `${CORE}/formats/ooxml`;
const PDF_OWNERS = [`${CORE}/formats/pdf/specHelpers.ts`, 'tools/validation/src/facts/viewerOracle.ts'] as const;
const METAFILE_OWNERS = [
  `${CORE}/formats/ooxml/metafileToSvg.ts`,
  `${CORE}/formats/media/wasmMedia.ts`,
  'packages/wasm-media/src/index.ts',
  'packages/wasm-media/src/wmf.rs',
  'packages/wasm-media/src/emfplus.rs',
] as const;
const VML_OWNERS = [`${DOCX}/drawing.ts`, `${DOCX}/textbox.ts`] as const;

// Upstream b5fccff (Wave 2 DrawingML preset guides/effects & SmartArt, Wave 4 Modern Word extensions).
const CONF_DML_GUIDES = `${CONF}/dml-guides-effects.json`;
const CONF_WML_MODERN = `${CONF}/wml-modern.json`;
const T_SMARTART = 'packages/core/tests/unit/docx-charts-groups-smartart.test.ts';
const T_SMARTART_GUIDES = 'packages/core/tests/smartart-and-guides.test.ts';
const T_WAVE10B = 'packages/core/tests/wave10b-emf-vml-facts.test.ts';
const T_WML_MODERN = 'packages/core/tests/wml-modern.test.ts';
const T_COMMENTS_EXTENDED = 'packages/core/tests/unit/docx-comments-extended.test.ts';
const DML_PRESET_OWNERS = [`${PPTX}/shapes.ts`, `${OOXML}/dmlGuides.ts`] as const;
const T_WAVE15E_LIVE_HELPERS = 'packages/core/tests/wave15e-radial-and-live-helpers.test.ts';
const DML_GUIDE_VERIFIERS = [CONF_DML_GUIDES, T_CONFORMANCE, T_SMARTART_GUIDES, T_WAVE15E_LIVE_HELPERS] as const;
const SMARTART_OWNERS = [`${DOCX}/smartart.ts`, `${DOCX}/drawing.ts`, `${OOXML}/smartArt.ts`] as const;
const WML_MODERN_VERIFIERS = [CONF_WML_MODERN, T_CONFORMANCE, T_WML_MODERN] as const;

// Upstream 33b4e00 (Wave 5: ODF geometry/3D/indexes, PDF AcroJS/XFA/PAdES/3D; Wave 6 export mappings).
const CONF_ODF_PDF_DEEP = `${CONF}/odf-pdf-deep.json`;
const ODP_FILE = `${ODF}/odp.ts`;
const ODT_FILE = `${ODF}/odt.ts`;
const PDF_SIGNATURES = `${CORE}/formats/pdf/signatures.ts`;
const PDF_INTERACTIVE = `${CORE}/formats/pdf/interactive.ts`;
const PDF_FORM_SAVE = `${CORE}/formats/pdf/formSave.ts`;
const PDF_XREF = `${CORE}/formats/pdf/xref.ts`;
const CMS_RS = 'packages/wasm-crypto/src/cms.rs';
const T_PDF_FORM_SAVE = 'packages/core/tests/pdf-form-save.test.ts';
const T_PDF_CMS = 'packages/core/tests/pdf-cms-signatures.test.ts';
const T_PDF_CORE = 'packages/core/tests/pdf.test.ts';
const T_CMS_WASM = 'packages/wasm-crypto/tests/cms.test.ts';
const T_ODF_INDEX = 'packages/core/tests/facts-r31-odf.test.ts';
const T_ODF_SHAPES = 'packages/core/tests/facts-r30-odf-comprehensive.test.ts';
const WAVE16_ODF_VERIFIERS = [CONF_ODF_PDF_DEEP, T_CONFORMANCE] as const;
const WAVE16_PDF_VERIFIERS = [CONF_ODF_PDF_DEEP, T_CONFORMANCE, T_PDF_CMS] as const;

// Upstream 26d57b7 (Waves A-G): OLE2 CFB embedded objects, PDF/A-4 / PDF/UA-2 / PDF/X-4 & X-6 profiles, PML/ODP animation timing.
const CONF_ANIMATIONS = `${CONF}/animations-timing.json`;
const CONF_DRAWINGS = `${CONF}/drawings.json`;
const CFB_ARCHIVE = `${CORE}/archive/cfb.ts`;
const CFB_DECRYPT = `${CORE}/formats/ooxml/decrypt.ts`;
const PML_INDEX = `${PPTX}/index.ts`;
const PDF_PROFILE_INDEX = `${CORE}/formats/pdf/index.ts`;
const PDF_METADATA = `${CORE}/formats/pdf/metadata.ts`;
const PDF_A11Y_LAYOUT = 'packages/pdf-a11y/src/layout.ts';
const PDF_A11Y_MATH = 'packages/pdf-a11y/src/math.ts';
const T_WAVE18F_CFB = 'packages/core/tests/wave18f-ole2-cfb.test.ts';
const T_WAVE18C_PDF = 'packages/core/tests/wave18c-pdf-deep-facts.test.ts';
const T_WAVE18E_ANIM = 'packages/core/tests/wave18e-dml-effects-smartart-anim.test.ts';
const T_WAVE18B_DOCX = 'packages/core/tests/wave18b-docx-modern-autospacing.test.ts';
const T_WAVE18D_ODF = 'packages/core/tests/wave18d-odf-geom-equations-index.test.ts';
const T_DECRYPT_PLAYBACK = 'packages/core/tests/decryption-and-playback.test.ts';
const T_ROUND51 = 'packages/core/tests/round51-facts-hardening.test.ts';
const T_PDF_A11Y_SPEC = 'packages/core/tests/pdf-a11y-spec.test.ts';
const T_FACTS_CORPUS_PARITY = 'tools/validation/tests/factsCorpusParity.test.ts';
const T_DOCX_ECMA_R2 = 'packages/core/tests/unit/docx-ecma376-round2.test.ts';

// Upstream a83dbde (Wave 31 / office-format-facts #59): Apple iWork IWA container, TSD/TSS, Pages TSWP, Keynote KN, legacy '09 XML.
const IWORK = `${CORE}/formats/iwork`;
const IWORK_CONTAINER = `${IWORK}/container.ts`;
const IWORK_SNAPPY = `${IWORK}/snappy.ts`;
const IWORK_PROTO = `${IWORK}/protobuf.ts`;
const IWORK_TSD = `${IWORK}/tsd.ts`;
const IWORK_TSWP = `${IWORK}/tswp.ts`;
const IWORK_PAGES = `${IWORK}/pages.ts`;
const IWORK_KEYNOTE = `${IWORK}/keynote.ts`;
const CONF_IWORK_IWA = `${CONF}/iwork-iwa.json`;
const T_IWORK_IWA = 'packages/core/tests/iwork-iwa-foundation.test.ts';
const T_IWORK_PAGES = 'packages/core/tests/iwork-pages.test.ts';
const T_IWORK_KEYNOTE = 'packages/core/tests/iwork-keynote.test.ts';
const IWORK_IWA_VERIFIERS = [CONF_IWORK_IWA, T_CONFORMANCE, T_IWORK_IWA] as const;
const IWORK_APP_VERIFIERS = [T_IWORK_IWA, T_IWORK_PAGES, T_IWORK_KEYNOTE, T_CONFORMANCE] as const;

// ---------------------------------------------------------------------------
// Per-fact-set defaults (all vendored in-scope fact sets)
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
  'metafile-wmf-emf.json': {
    ownerFiles: METAFILE_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_MEDIA, T_WASM_WMF, T_WAVE10B, 'packages/wasm-media/src/emfplus.rs'],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. Per-fact rows in FACT_ID_OVERRIDES: WMF placeable, DIB replay, EMF header, EMF world transforms (SETWORLDTRANSFORM and MODIFYWORLDTRANSFORM), the EMF DC stack and clipping, stock handles, EMF+ comment and dual-mode framing, and the EMF+ clip, save/restore and page-transform records are implemented. EMF+ continuation reassembly, DrawImage and DrawImagePoints, and the EMF raster records (BITBLT, ALPHABLEND) are not.',
  },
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
  'pdf-images-filters-deep.json': vectors(
    'pdf-crypto-filters',
    [...PDF_OWNERS, `${CORE}/formats/pdf/images.ts`, 'packages/wasm-media/src/ccitt.rs'],
    'CCITTFaxDecode streams are routed from pdf/images.ts through the wasmMedia.ts bridge to packages/wasm-media/src/ccitt.rs, which decodes G3 1D, G3 2D and G4 (7 in-source ccitt tests pass under cargo test). The individual /DecodeParms keys are not audited against the vectors here.',
  ),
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
  'pdf-signatures-dss.json': vectors(
    'pdf-patterns-ocg-sig',
    [...PDF_OWNERS, `${CORE}/formats/pdf/signatures.ts`, 'packages/wasm-crypto/src/cms.rs'],
    'CMS signature checks: signatures.ts collectPdfSignatures reads AcroForm signature fields, signature annotations and Perms/DocMDP, and verifies each through verifySignatureDict and the wasm-crypto CMS verifier (cms.rs verify_pdf_cms_signature, statuses intact, modified, unverified, unsupported; 5 in-source cms tests pass under cargo test). There is no DSS or VRI reading in signatures.ts.',
  ),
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
  'vml-shapes-drawings.json': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_VML_WATERMARK, T_VML_HOSTS, T_VML_SHAPES, T_VML_PICTURES],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. Per-fact rows in FACT_ID_OVERRIDES: watermark text paths, VML hosts and fill opacity are implemented; coordsize projection, custom v:path geometry, adjust handles and shadow/extrusion are not.',
  },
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
  // --- Upstream b5fccff (Wave 2 / Wave 4). Set defaults; every fact also has an explicit row in UPSTREAM_B5FCCFF_FACT_OVERRIDES. ---
  'dml-preset-guides-effects.json': {
    ownerFiles: DML_PRESET_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: DML_GUIDE_VERIFIERS,
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. The guide operator evaluator (evalDmlGuide), the built-in guide table (dmlBuiltinGuides) and the alphaModFix clamp (dmlGuides.ts) are live: a:custGeom/a:gdLst formulas are evaluated by buildCustGeomGuideEnv in pptx/shapes.ts (used by pptx shapes and docx/drawing.ts), and a:alphaModFix is applied by blipAlphaModFixOpacity in docx/drawing.ts and pptx/shapes.ts. Preset geometry still applies only literal val overrides, and a:lum and a:grayscl are not read. ' +
      'arcTo, outer/inner shadow, glow and softEdge are approximated (shapes.ts); effectDag, reflection, path fill modes and blip a:lum and duotone effects are unimplemented.',
  },
  'dml-smartart-diagrams.json': {
    ownerFiles: SMARTART_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_SMARTART, T_SMARTART_GUIDES],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. docx/drawing.ts and pptx/shapes.ts render SmartArt through parseSmartArtDiagram in smartArt.ts, which prefers the cached dsp drawing and otherwise lays out semantic dgm:pt text. ' +
      'layoutDef, colorsDef and styleDef, cxn ordering and algorithm execution are unimplemented (Wave 9B).',
  },
  'wml-modern-extensions-subparts.json': {
    ownerFiles: [`${DOCX}/index.ts`, `${DOCX}/paragraph.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: WML_MODERN_VERIFIERS,
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. commentsExtended threading, mc:AlternateContent, customXml dataBinding, tracked original view (revisionView), and validated w14:paraId are implemented. People, glossary, mail merge, tracked table revisions, w14:textId, and w14 text/OpenType effects remain unimplemented (Waves 9-10).',
  },
  // --- Upstream 26d57b7 (Waves A-G). Set defaults; every fact also has an explicit row in UPSTREAM_26D57B7_FACT_OVERRIDES. ---
  'ole2-cfb-embedded-objects.json': {
    ownerFiles: [CFB_ARCHIVE, CFB_DECRYPT, `${DOCX}/drawing.ts`, ODT_FILE],
    verificationKind: 'unit-test',
    verifiedBy: [T_WAVE18F_CFB, T_DECRYPT_PLAYBACK, T_SMARTART, T_R30_SECURITY],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. archive/cfb.ts is wired into DOCX/PPTX OLE embed parts (Ole10Native metadata and preview images). MTEF decode and decrypt.ts DIFAT spillover remain partial. ODF object frames paint their replacement image only.',
  },
  'pdf-a4-ua2-x-profiles.json': {
    ownerFiles: [PDF_PROFILE_INDEX, PDF_METADATA, PDF_INTERACTIVE, PDF_A11Y_LAYOUT, PDF_A11Y_MATH, `${CORE}/formats/pdf/specHelpers.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_WAVE18C_PDF, T_ROUND51, T_PDF_A11Y_SPEC, T_FACTS_CORPUS_PARITY],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. readPdfProfiles reports pdfaid part/conformance, pdfuaid part and the first catalog GTS_PDFX output intent. StructTreeRoot/RoleMap, title and Lang, widget appearance painting and MathML emission exist. Page-level OutputIntents, UseBlackPtComp, ICC use, /NS and /RoleMapNS, DisplayDocTitle, /AF and pdfaid:rev checks are not implemented.',
  },
  'pml-odp-animations-timing.json': {
    ownerFiles: [PML_INDEX, ODP_FILE],
    verificationKind: 'conformance-vector',
    verifiedBy: [CONF_ANIMATIONS, T_CONFORMANCE, T_DECRYPT_PLAYBACK, T_WAVE18E_ANIM],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. PPTX p:timing click, with and after nodes and ODP anim:par on-click steps yield click-step metadata (animationSteps). Build lists, p:set visibility, motion and interpolated behaviours, repeatCount/autoRev timing and SMIL leaf effects are unimplemented. The animations-timing suite runs the click probe and ratchets the duration and visibility gaps.',
  },
  // --- Upstream 33b4e00 (Wave 5 / Wave 6). Set defaults; every fact also has an explicit row in UPSTREAM_33B4E00_FACT_OVERRIDES. ---
  'odf-enhanced-geometry-3d.json': {
    ownerFiles: [ODP_FILE],
    verificationKind: 'conformance-vector',
    verifiedBy: [CONF_ODF_PDF_DEEP, T_CONFORMANCE, T_ODF_SHAPES],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. odp.ts paints a 2D custom-shape from enhanced-path and svg:viewBox, scaled to the frame. Equations, handles and modifiers, mirror attributes, text areas, glue points, 3D scenes, lighting, materials, extrusion geometry and 3D chart plot areas are not implemented.',
  },
  'odf-indexes-toc-bib.json': {
    ownerFiles: [ODT_FILE],
    verificationKind: 'conformance-vector',
    verifiedBy: [CONF_ODF_PDF_DEEP, T_CONFORMANCE, T_ODF_INDEX],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. odt.ts displays cached text:index-body content of every index container and silences text:*-source regeneration metadata (vectors odf-index-body-rendered and odf-index-empty-no-regenerate pass). Entries are never regenerated, so template tokens, marks, bibliography configuration and tracked spreadsheet table changes are not interpreted.',
  },
  'pdf-acroform-calc-js.json': {
    ownerFiles: [PDF_INTERACTIVE, PDF_FORM_SAVE],
    verificationKind: 'conformance-vector',
    verifiedBy: [CONF_ODF_PDF_DEEP, T_CONFORMANCE, T_PDF_FORM_SAVE],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. Form fields are read from /AcroForm, /Parent inheritance is applied, and formSave.ts writes /NeedAppearances with refreshed /AP /N. No JavaScript (AcroJS) runtime, calculation order, AFSimple/AFNumber/AFDate/AFRange helpers, document-level scripts, or XFA handling exists, so PDF forms are displayed from their stored values.',
  },
  'pdf-pades-crypto-3d-richmedia.json': {
    ownerFiles: [PDF_SIGNATURES, PDF_INTERACTIVE, `${CORE}/formats/pdf/specHelpers.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: WAVE16_PDF_VERIFIERS,
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. ByteRange gap and offset framing (isValidByteRange), DocMDP P-level permissions (docMdpAllows) and CMS digest verification over ByteRange (wasm-crypto cms.rs) are implemented. FieldMDP locks, /DSS and /VRI, DocTimeStamp (ETSI.RFC3161), ESSCertIDv2 binding, signature appearance layers, and every 3D, RichMedia and Screen annotation behaviour are not.',
  },
  // --- Upstream 7c06e42 (Coverage Waves 1-14, +28 in-scope fact sets / +423 facts) ---
  'oxps-packaging-document-tree.json': {
    ownerFiles: [
      `${CORE}/detect.ts`,
      `${CORE}/formats/oxps/index.ts`,
      `${CORE}/formats/oxps/parts.ts`,
      `${CORE}/formats/oxps/structure.ts`,
    ],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/oxps.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Full ECMA-388 OpenXPS 1.0 & Microsoft XPS 1.0 package traversal (FixedDocumentSequence -> FixedDocument -> FixedPage), interleaved part reassembly, 96 DPI -> pt coordinate boxes, DocumentStructure/StoryFragments, DocumentOutline bookmarks, and docProps/core.xml.',
  },
  'oxps-graphics-glyphs-brushes.json': {
    ownerFiles: [
      `${CORE}/formats/oxps/index.ts`,
      `${CORE}/formats/oxps/odttf.ts`,
      `${CORE}/formats/oxps/pathData.ts`,
      `${CORE}/formats/oxps/brushes.ts`,
      `${CORE}/formats/oxps/glyphs.ts`,
    ],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/oxps.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Painter-order Canvas/Path/Glyphs walk, RenderTransform/Clip/Opacity, Path mini-language & PathGeometry, Solid/Linear/Radial/Image/Visual brushes, #AARRGGBB/sc#/ContextColor, .odttf GUID-XOR font deobfuscation, Glyphs Indices/StyleSimulations, and FixedPage.NavigateUri links.',
  },
  'wml-compat-flags.json': {
    ownerFiles: [`${DOCX}/styles.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21b-wml-shared-facts.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseSettings exposes compatibilityMode and core Word compatibility flags (useSingleBorderforContiguousCells, balanceSingleByteDoubleByteWidth, spaceForUL, ulTrailSpace, doNotExpandShiftReturn, suppressTopSpacing, suppressSpBfAfterPgBrk, autoSpaceLikeWord95).',
  },
  'wml-east-asian-ruby.json': {
    ownerFiles: [`${DOCX}/body.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21b-wml-shared-facts.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'parseRuby / parseRubyPr extract rubyAlign, hps, hpsRaise, hpsBaseText, lid, base and annotation runs into RubyNode.',
  },
  'wml-frames-dropcaps-textboxes.json': {
    ownerFiles: [`${DOCX}/body.ts`, `${DOCX}/textbox.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21b-wml-shared-facts.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseFramePr extracts dropCap (drop/margin), lines (default 3), w/h, hSpace/vSpace, wrap, and hAnchor/vAnchor alongside textbox frame parsing.',
  },
  'shared-bibliography.json': {
    ownerFiles: [`${DOCX}/bibliography.ts`, `${DOCX}/index.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21b-wml-shared-facts.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'parseBibliographySources scans customXml/item*.xml for ECMA-376 §22.6 b:Sources (tag, sourceType, title, authors, year) into metadata.bibliographySources.',
  },
  'shared-customxml-characteristics.json': {
    ownerFiles: [`${DOCX}/bibliography.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21b-wml-shared-facts.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'parseCustomXmlItemProps (ECMA-376 §22.5 ds:datastoreItem/schemaRefs) and parseAdditionalCharacteristics (§22.7 ac:characteristic) implemented and unit-tested.',
  },
  'pdf-xmp-metadata-schemas.json': {
    ownerFiles: [`${CORE}/formats/pdf/xmpAndGeo.ts`, PDF_PROFILE_INDEX],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'parseXmpProperties extracts bounded flat XMP properties across dc:, xmp:, pdf:, pdfaid:, pdfuaid:, photoshop:, and xmpRights: in both element and rdf:Description attribute forms into metadata.xmpProperties.',
  },
  'pdf-geospatial-measure-viewports.json': {
    ownerFiles: [`${CORE}/formats/pdf/xmpAndGeo.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parsePdfViewportsAndMeasure extracts /VP /BBox and /Measure (/RL and /GEO, /GCS, /LPTS, /GPTS, /Bounds); full geodetic map projection coordinate transforms are not executed.',
  },
  'pdf-collections-threads-webcapture.json': {
    ownerFiles: [`${CORE}/formats/pdf/xmpAndGeo.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parsePdfCollectionAndThreads inspects /Collection (/View, /Schema, /D) and /Threads article beads; WebCapture spider/HTML regeneration is intentionally out of scope.',
  },
  'pdf-halftones-transfer-overprint.json': {
    ownerFiles: [`${CORE}/formats/pdf/xmpAndGeo.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts'],
    implementationStatus: 'partial',
    notes:
      'inspectExtGStatePrintControls reads /OP, /op, /OPM, /HT, /TR, /TR2, /BG, and /UCR; browser sRGB canvas does not execute prepress CMYK plate overprint simulation.',
  },
  'pdf-arlington-version-predicates.json': {
    ownerFiles: [PDF_PROFILE_INDEX, `${CORE}/formats/pdf/xmpAndGeo.ts`, `${CORE}/formats/pdf/specHelpers.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', T_PDF_CORE],
    implementationStatus: 'partial',
    notes:
      'Version-aware PDF 1.x/2.0 catalog, metadata, profile, and dictionary parsing tolerates Arlington version predicates without rejecting valid newer constructs.',
  },
  'opentype-sfnt-shaping-metrics.json': {
    ownerFiles: ['packages/wasm-shaper/src/index.ts', `${CORE}/formats/pdf/embeddedTtf.ts`, `${OOXML}/fonts.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/wasm-shaper/tests/wasm-shaper.test.ts', T_PDF_CORE],
    implementationStatus: 'partial',
    notes:
      'HarfBuzz WASM shaping (wasm-shaper) and SFNT cmap/OS/2/hhea/name metric tables implemented; variable font axis synthesis and COLR/CPAL color glyph painting are partial.',
  },
  'opc-digital-signature-markup.json': {
    ownerFiles: [`${OOXML}/opcSecurity.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseOpcDigitalSignatures reads _xmlsignatures/origin.sigs, ds:Signature, ds:Reference URIs/digest methods, X509Certificate presence, and mdssi:SignatureTime; cryptographic XML-DSig C14N verification is partial.',
  },
  'opc-relationships-transform-validation.json': {
    ownerFiles: [`${OOXML}/opcSecurity.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'validateOpcRelationshipsTransform implements ECMA-376 Part 2 §13.2.4.24 SourceId/SourceType filtering and canonical sorting by Id.',
  },
  'ms-offcrypto-agile-standard.json': {
    ownerFiles: [`${OOXML}/opcSecurity.ts`, CFB_DECRYPT],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', T_DECRYPT_PLAYBACK],
    implementationStatus: 'implemented',
    notes:
      'inspectOffcryptoEncryptionInfo parses Agile (v4.4 XML) and Standard (v2.2/3.2/4.2 binary) EncryptionInfo headers, paired with local WASM Agile decryption in ooxml/decrypt.ts.',
  },
  'ms-offcrypto-dataspaces-irm-labels.json': {
    ownerFiles: [`${OOXML}/opcSecurity.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseMsipSensitivityLabels extracts MSIP_Label_<guid>_* custom properties; RMS/IRM server license acquisition is intentionally unsupported in a zero-server viewer.',
  },
  'odf-14-normative-delta.json': {
    ownerFiles: [`${ODF}/odf14Metadata.ts`, ODT_FILE],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseOdf14PackageAudit detects ODF 1.4 manifest/content versions and AES-GCM/Argon2id encryption metadata; odt.ts preserves metadata.officeVersion 1.4.',
  },
  'odf-master-docs-linked-sections.json': {
    ownerFiles: [`${ODF}/odf14Metadata.ts`, ODT_FILE],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseOdf14PackageAudit detects .odm master documents and text:section-source linked section targets without performing network fetches.',
  },
  'odf-rdf-metadata-xmldsig.json': {
    ownerFiles: [`${ODF}/odf14Metadata.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseOdf14PackageAudit summarizes manifest.rdf pkg:Document/pkg:MetadataFile/pkg:hasPart graphs and META-INF/documentsignatures.xml XML-DSig entries.',
  },
  'odf-database-xforms.json': {
    ownerFiles: [`${ODF}/odf14Metadata.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseOdf14PackageAudit detects <xforms:model> presence in ODF documents; live XForms submission and embedded HSQLDB/Firebird database queries are intentionally unexecuted.',
  },
  'pml-masters-handouts-modern-ext.json': {
    ownerFiles: [`${PPTX}/masters.ts`, `${PPTX}/modern.ts`, PML_INDEX],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts', T_CORE_PRES],
    implementationStatus: 'partial',
    notes:
      'Slide master/layout inheritance and notes rendering are implemented; handout master print layouts and modern p14/p16 extensions are partially parsed.',
  },
  'pml-modern-comments-tasks-reactions.json': {
    ownerFiles: [`${PPTX}/modern.ts`, PML_INDEX],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'parsePmlModernComments parses MS-PPTX §2.16 p188:cmLst comments, authors, active/resolved/closed status, replies, emoji reactions, and t:task assignments, wired into slide.comments.',
  },
  'pml-zoom-tracks-revisions.json': {
    ownerFiles: [`${PPTX}/modern.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parsePmlZoomAndTracks extracts p16 section/slide/summary zoom references and p188 comment relationships/revision tracks.',
  },
  'dml-chartex-and-picture-3d-effects.json': {
    ownerFiles: [`${DOCX}/chart.ts`, `${OOXML}/dmlEffects.ts`, `${PPTX}/shapes.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts', T_WAVE18E_ANIM],
    implementationStatus: 'partial',
    notes:
      'ChartEx native parsing/rendering and 2D picture SVG effects (shadow/glow/softEdge/lum/duotone/clrChange) implemented; 3D bevel/camera/material projection is partial.',
  },
  'dml-chart-drawings.json': {
    ownerFiles: [`${DOCX}/chart.ts`, `${PPTX}/shapes.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts', T_R30_DML],
    implementationStatus: 'partial',
    notes:
      'Chart shape/callout anchoring (cdr:relSizeAnchor/absSizeAnchor) and core DrawingML chart overlays partially supported.',
  },
  'dml-chart-styles-colors.json': {
    ownerFiles: [`${PPTX}/modern.ts`, `${DOCX}/chart.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseChartStyleAndColorStyle reads MS-ODRAWXML cs:chartStyle slots and cs:colorStyle palette methods (cycle/withinLinear/acrossLinear).',
  },
  'dml-chart-2012-extensions.json': {
    ownerFiles: [`${PPTX}/modern.ts`, `${DOCX}/chart.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave21d-odf14-pml-modern.test.ts'],
    implementationStatus: 'partial',
    notes:
      'parseChartStyleAndColorStyle extracts c15:datalabelsRange, c15:filteredSeriesTitle, and c15:showLeaderLines 2012 chart extensions.',
  },
  // --- Wave 25 (office-format-facts PRs #98 & #100 @ 6bc4cb8) ---
  'wml-modern-sdt-conflicts-settings.json': {
    ownerFiles: [
      `${DOCX}/wordExtensions.ts`,
      `${DOCX}/body.ts`,
      `${DOCX}/sections.ts`,
      `${DOCX}/index.ts`,
      `${REND}/html.ts`,
    ],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave25a-ms-docx-extensions.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Wave 25A implements MS-DOCX w14:conflictIns/conflictDel, customXml conflict ranges, w15:footnoteColumns (core + renderer), settings extensions (w14/w15 docId, conflictMode, defaultImageDpi, discardImageEditingData, chartTrackingRefBased), anchorId/noSpellErr, stylesWithEffects tolerance, and modern SDT extensions (checkbox, entityPicker, repeatingSection, appearance, w15:dataBinding rich text, webExtensionCreated vs Linked, storeItemChecksum CRC-32, formattingAllowed).',
  },
  'wml-word-extensions-2015-2026.json': {
    ownerFiles: [
      `${DOCX}/wordExtensions.ts`,
      `${DOCX}/run.ts`,
      `${DOCX}/numbering.ts`,
      `${DOCX}/comments.ts`,
      `${DOCX}/index.ts`,
    ],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave25a-ms-docx-extensions.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Wave 25A implements MS-DOCX 2015–2026 extensions: umalqura/hijri calendar resolution, w15:restartNumberingAfterBreak, modern compatSetting switches, extended numFmt zero-padding & 29-symbol modular sequences, w16se:symEx, w16cid:durableId on numbering/comments, w14 text effects (glow/shadow/reflection/textFill/textOutline/scene3d/props3d), w16:extLst, commentsExtensible (intelligentPlaceholder + reactions), w16du:dateUtc, and w16cei:commentEntityInfo.',
  },
  'dml-model3d-svg-sketchy-extensions.json': {
    ownerFiles: [`${OOXML}/model3dAndSketchy.ts`, `${DOCX}/drawing.ts`, `${PPTX}/shapes.ts`, PML_INDEX],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Wave 25B implements MS-ODRAWXML SVG blips (asvg:svgBlip preferred over PNG fallback in DOCX + PPTX), am3d:model3d full schema parsing + pre-rasterized raster/a:blip 2D fallback rendering in DOCX + PPTX, animPr/posterFrame/embedAnim timing grammar, and deterministic sketchy line perturbation (lineSketchStyleProps) across DOCX + PPTX.',
  },
  'dml-ink-extensions-and-actions.json': {
    ownerFiles: [`${OOXML}/inkExtensions.ts`, `${PPTX}/shapes.ts`, PML_INDEX],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Wave 25B implements MS-ODRAWXML msink:context hierarchy parsing (23 known node types + GUID, type-gated attrs, Himetric units, source/dest links, 11 semantic types), iact:actions replay schema/sorting/validation, ink2016 extended brush properties (10 inkEffects + anchorX/Y + scaleFactor), and PPTX mc:AlternateContent mc:Fallback p:pic snapshot rendering.',
  },
  // --- Wave 26B (office-format-facts PR #101 @ b7adcfd) ---
  'wml-drawing-shapes-groups-canvas.json': {
    ownerFiles: [`${DOCX}/drawingCanvas.ts`, `${DOCX}/drawing.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave26b-wml-drawing-chart16-ext.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Wave 26B implements MS-ODRAWXML §2.13 wps:wsp, §2.16 wpg:wgp, §2.17 wpc:wpc drawing canvas SVG flattening, linked text-box chains, and §2.18 wp14 percentage offsets, relative sizing (sizeRelH/sizeRelV), and ST_EditId.',
  },
  'dml-chart-2014-2017-extensions.json': {
    ownerFiles: [`${DOCX}/chartExtensions.ts`, `${DOCX}/chart.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave26b-wml-drawing-chart16-ext.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Wave 26B implements MS-ODRAWXML §2.22 c16 categoryFilterExceptions/uniqueId/datalist/pivotOptions16, §2.23 c16ac multiLvlStrLit fallback labels, §2.44 c16r2 formatCode2, and §2.33 c16r3 dataDisplayOptions16/dispNaAsBlank.',
  },
  // --- Wave 19 (office-format-facts PR #102 @ c225771) ---
  'dml-smartart-diagram-extensions.json': {
    ownerFiles: [`${OOXML}/smartArtExtensions.ts`, `${OOXML}/smartArt.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave19-dml-smartart-core-ext.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Wave 19 implements MS-ODRAWXML §2.9 dgm14 cNvPr/recolorImg (CT_Boolean absent=false), §2.10 dsp (2008/diagram) dataModelExt/drawing/spTree/sp/grpSp/modelId/txXfrm, §2.28 dgm1611 autoBuNodeInfoLst, and §2.32 dgm1612 lstStyle (levels 0-8 precedence) & spPr.',
  },
  'dml-2010-2022-drawing-theme-extensions.json': {
    ownerFiles: [`${OOXML}/drawingExtensions.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave19-dml-smartart-core-ext.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Wave 19 implements MS-ODRAWXML §2.4 thm15 themeFamily, §2.5 cdr14 & §2.20 xdr14 contentPart, §2.7 c14 pivotOptions/pivotSource/invertSolidFillFmt/style (+100 offset), §2.12 a15 backgroundPr/signatureLine/objectPr/nonVisualGroupProps, §2.14 pic14, §2.25 a16 stable IDs, §2.27 a1611 picAttrSrcUrl, §2.34 adec decorative, §2.35 ahyp hlinkClr, §2.39 aclsh classification, and §2.40-§2.43 aoe/asl/alf/aif embeds.',
  },
  // --- Wave 20 (office-format-facts PR #104 @ 5203f65) ---
  'dml-locked-canvases-and-contentparts.json': {
    ownerFiles: [`${OOXML}/lockedCanvasAndContentParts.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/wave20-dml-locked-canvas-w14-contentpart.test.ts'],
    implementationStatus: 'implemented',
    notes:
      'Wave 20 implements ECMA-376 §20.3 dlckcnv:lockedCanvas (CT_GvmlGroupShape read-only artwork contract, nvGrpSpPr, 6 gvml child kinds, graphicData uri gate distinct from editable a:grpSp) and MS-ODRAWXML §2.15 w14:contentPart (CT_WordContentPart r:id/bwMode/xfrm/nvContentPartPr across graphicData, wpg:wgp, and wpc:wpc hosts).',
  },
  // --- Wave 31 (office-format-facts #59 @ a83dbde): iWork IWA, shared TSD/TSS, Pages, Keynote, legacy XML ---
  'iwork-container-iwa-framing.json': {
    ownerFiles: [IWORK_CONTAINER, IWORK_SNAPPY, IWORK_PROTO],
    verificationKind: 'conformance-vector',
    verifiedBy: IWORK_IWA_VERIFIERS,
    implementationStatus: 'implemented',
    notes:
      'Set-level roll-up. container.ts inspects ZIP/bundle layout, flat vs nested Index.zip, era and encryption markers; snappy.ts decodes 4-byte IWA chunk headers and raw Snappy blocks; protobuf.ts parses ArchiveInfo/MessageInfo varint framing and the TSP object graph. Password unlock of encrypted packages is not implemented.',
  },
  'iwork-shared-tsd-tss-styles.json': {
    ownerFiles: [IWORK_TSD, IWORK_PROTO, IWORK_CONTAINER],
    verificationKind: 'unit-test',
    verifiedBy: IWORK_APP_VERIFIERS,
    implementationStatus: 'implemented',
    notes:
      'Set-level roll-up. tsd.ts maps 72 dpi geometry, fills, strokes, images, TSS style hierarchy, paths, wraps, and connection anchors from TSD/TSP archives (iwork-iwa-foundation.test.ts). Shadow, reflection, and rich comment/annotation chrome are partial.',
  },
  'iwork-pages-tswp-document.json': {
    ownerFiles: [IWORK_PAGES, IWORK_TSWP, IWORK_CONTAINER, IWORK_TSD],
    verificationKind: 'unit-test',
    verifiedBy: [T_IWORK_PAGES, T_IWORK_IWA, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'Set-level roll-up. TSWP storage strings, control characters, paragraph/character/list styles, sections, columns, attachments, smart fields, and change tracking are parsed into FlowDocumentIR by tswp.ts and pages.ts. Drop caps and East Asian ruby are partial.',
  },
  'iwork-keynote-kn-slides.json': {
    ownerFiles: [IWORK_KEYNOTE, IWORK_CONTAINER, IWORK_TSD],
    verificationKind: 'unit-test',
    verifiedBy: [T_IWORK_KEYNOTE, T_IWORK_IWA, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'Set-level roll-up. KN slide trees, masters, placeholders, notes, backgrounds, hyperlinks, and static visibility rules are parsed into PresentationIR by keynote.ts; slide transitions, Magic Move, build-chunk timelines, and soundtrack playback are partial in the read-only viewer.',
  },
  'iwork-legacy-09-xml.json': {
    ownerFiles: [IWORK_CONTAINER, IWORK_PAGES, IWORK_KEYNOTE],
    verificationKind: 'unit-test',
    verifiedBy: IWORK_APP_VERIFIERS,
    implementationStatus: 'implemented',
    notes:
      "Set-level roll-up. Legacy index.xml / index.apxl (gzip) indexes, namespace prefixes, id/idref graphs, text storage, sections, masters, stylesheets, and media refs are parsed by pages.ts and keynote.ts when era is iwork-09-xml. Legacy sf:encrypted password unlock is not implemented.",
  },
  // --- Coverage Wave 24 (office-format-facts @ 518c7f3): ISO/IEC 14496-22 OpenType MATH/BASE/JSTF & Variations/Color ---
  'opentype-math-base-layout.json': {
    ownerFiles: ['packages/wasm-shaper/src/index.ts', `${REND}/fonts.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/wasm-shaper/tests/wasm-shaper.test.ts', 'packages/renderer/tests/open-fonts.test.ts'],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. HarfBuzz/Rustybuzz WASM shaping in wasm-shaper handles GSUB/GPOS/GDEF lookups, mark sets, anchors, and script/language resolution; OpenType MATH table assembly, BASE MinMax, and JSTF justification rely on browser native MathML/OpenType shaping.',
  },
  'opentype-variations-color-tables.json': {
    ownerFiles: ['packages/wasm-shaper/src/index.ts', `${CORE}/formats/pdf/embeddedTtf.ts`, `${REND}/fonts.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/wasm-shaper/tests/wasm-shaper.test.ts', T_PDF_CORE, 'packages/renderer/tests/open-fonts.test.ts'],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. Embedded SFNT name/post tables are inspected in embeddedTtf.ts and browser @font-face handles variable font axes (fvar/avar/gvar/HVAR/MVAR/STAT) and color fonts (CPAL/COLR/SVG/CBDT/sbix); custom JS variation-store delta evaluation is not implemented.',
  },
  // --- Coverage Wave 25 (office-format-facts @ 816f377): MS-WMF/EMF drawing state & MS-EMFPLUS GDI+ rendering ---
  'metafile-wmf-emf-drawing-state.json': {
    ownerFiles: METAFILE_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. Per-fact rows in FACT_ID_OVERRIDES: WMF poly/rect/ellipse/roundrect/polypolygon, GDI object creation, core state modes, and TEXTOUT/EXTTEXTOUT/DIB replay are implemented; WMF arc/chord/pie, clip/palette, and ROP escapes are not. EMF poly/path/extended pens, DC clip stack, and STRETCHDIBITS are implemented; EMR arc/chord/pie, region combine, gradient/mask blits, ICM, comments, and palette records are not.',
  },
  'metafile-emfplus-gdiplus-rendering.json': {
    ownerFiles: METAFILE_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. Per-fact rows in FACT_ID_OVERRIDES: EMF+ record/header framing, object table slots, path/brush/pen replay, transforms, clip rect/path, save/restore, DrawString, and core draw primitives are implemented or partial; region node trees, DrawImage/DrawImagePoints, image attributes, and compositing quality records are not.',
  },
  // --- Coverage Wave 26 (office-format-facts @ 90e1f77): MS-OI29500 Word/Excel extensions & Office metadata/signatures ---
  'ms-oi29500-word-excel-extensions.json': {
    ownerFiles: [
      `${DOCX}/wordExtensions.ts`,
      `${DOCX}/body.ts`,
      `${DOCX}/run.ts`,
      `${DOCX}/math.ts`,
      `${OOXML}/drawingExtensions.ts`,
      `${PPTX}/index.ts`,
    ],
    verificationKind: 'unit-test',
    verifiedBy: [
      'packages/core/tests/wave25a-ms-docx-extensions.test.ts',
      'packages/core/tests/wave21d-odf14-pml-modern.test.ts',
      T_WML_MODERN,
      T_CONFORMANCE,
    ],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. WordprocessingML 2015+ extensions, ruby, OMML math, and DrawingML persistence hosts are partially implemented; legacy toolbar/keymap/mail-merge recipient parts, Excel worksheet extensions, and equationXml fallback are out of scope or unimplemented in the read-only viewer.',
  },
  'ms-oi29500-office-metadata-signatures.json': {
    ownerFiles: [
      `${OOXML}/opcSecurity.ts`,
      `${OOXML}/drawingExtensions.ts`,
      CFB_ARCHIVE,
      `${DOCX}/body.ts`,
      `${CORE}/detect.ts`,
    ],
    verificationKind: 'unit-test',
    verifiedBy: [
      'packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts',
      'packages/core/tests/wave18f-ole2-cfb.test.ts',
      T_DECRYPT_PLAYBACK,
    ],
    implementationStatus: 'partial',
    notes:
      'Set-level roll-up. OPC content types, a15 signatureLine parsing, and OLE embedded packages are partially inspected; InfoPath customXsn/DIP, ActiveX persistence, macro fraction types, and enforcement of digital signatures are not implemented.',
  },
  // --- Upstream a02b60b (Waves 27–38). Set-level roll-ups. ---
  'pml-pptx-sections-structure-example.json': {
    ownerFiles: [`${PPTX}/index.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'pml-pptx-slideshow-structure-example.json': {
    ownerFiles: [`${PPTX}/index.ts`, `${OOXML}/presentationShows.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'pml-pptx-media-structure-example.json': {
    ownerFiles: [`${PPTX}/index.ts`, `${OOXML}/presentationShows.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ecma-customxml-schema-library.json': {
    ownerFiles: [`${DOCX}/bibliography.ts`, `${DOCX}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ecma-pml-slide-synchronization.json': {
    ownerFiles: [`${PPTX}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ooxml-oe376-normative-variations-part1.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`, `${DOCX}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'wml-docx-glow-stylistic-structure-examples.json': {
    ownerFiles: [`${DOCX}/run.ts`, `${DOCX}/wordExtensions.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'pml-pptx-slide-transition-structure-example.json': {
    ownerFiles: [`${PPTX}/index.ts`, `${OOXML}/presentationShows.ts`, `${OOXML}/mce.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ecma-wml-paragraphs-rich-formatting.json': {
    ownerFiles: [`${DOCX}/paragraph.ts`, `${DOCX}/run.ts`, `${DOCX}/body.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ecma-wml-main-story-structure.json': {
    ownerFiles: [`${DOCX}/body.ts`, `${DOCX}/sections.ts`, `${DOCX}/index.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ecma-wml-document-background.json': {
    ownerFiles: [`${DOCX}/body.ts`, `${DOCX}/index.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ecma-conformance-document-strict.json': {
    ownerFiles: [`${OOXML}/mce.ts`, `${CORE}/archive/opc.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ecma-conformance-application-descriptions.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'implemented',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ecma-supporting-ml-drawing.json': {
    ownerFiles: [`${OOXML}/theme.ts`, `${OOXML}/smartArt.ts`, `${DOCX}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ecma-supporting-ml-shared-services.json': {
    ownerFiles: [`${DOCX}/bibliography.ts`, `${DOCX}/math.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'shared-extended-custom-properties.json': {
    ownerFiles: [`${DOCX}/index.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'shared-variant-types-relationships.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'opc-abstract-package-vocabulary.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'implemented',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'opc-physical-package-vocabulary.json': {
    ownerFiles: [`${CORE}/archive/zip.ts`, `${CORE}/archive/opc.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'implemented',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'opc-pack-iri-scheme.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'implemented',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'opc-pack-iri-resolution.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ole2-cfb-binary-layout.json': {
    ownerFiles: [CFB_ARCHIVE],
    verificationKind: 'unit-test',
    verifiedBy: [T_WAVE18F_CFB],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'ovba-project-storage-compression.json': {
    ownerFiles: [CFB_ARCHIVE],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_WAVE18F_CFB],
    implementationStatus: 'unimplemented',
    notes:
      'VBA project parsing is out of scope; macros are never executed or decompressed, which is the safe static-viewer posture.',
  },
  'ooxml-oe376-app-parts-formulas.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'Application-specific extra parts (toolbars, keymaps, mail merge, sort maps, formula grammar) are not rendered by a viewer; parts are skipped safely.',
  },
  'ooxml-oe376-customxml-signatures-math.json': {
    ownerFiles: [`${DOCX}/bibliography.ts`, `${DOCX}/math.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'dml-command-monikers-changes.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'DrawingML command monikers and change bits describe editing/undo metadata with no rendering effect; ignored safely.',
  },
  'dml-odrawxml-part-structures-security.json': {
    ownerFiles: [`${OOXML}/drawingExtensions.ts`, `${OOXML}/lockedCanvasAndContentParts.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'pml-pptx-transitions-media-extensions.json': {
    ownerFiles: [`${PPTX}/index.ts`, `${OOXML}/presentationShows.ts`, `${OOXML}/animations.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'pml-pptx-part-extensions-registry.json': {
    ownerFiles: [`${PPTX}/index.ts`, `${OOXML}/mce.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'Set default only: every fact of this set has an explicit per-fact row in factsLedgerRollupFacts.ts (enforced by factsLedger.test.ts), so this row is never consulted for status.',
  },
  'pml-pptx-command-change-bits.json': {
    ownerFiles: [`${PPTX}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'PowerPoint 2013 co-authoring change-tracking metadata (chgInfo, monikers, ChangeBit tokens): editing/undo bookkeeping with no rendering effect, ignored safely (same class as dml-command-monikers-changes.json).',
  },
  'pml-pptx-command-changes-monikers.json': {
    ownerFiles: [`${PPTX}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'PowerPoint 2013 co-authoring change-tracking metadata (chgInfo, monikers, ChangeBit tokens): editing/undo bookkeeping with no rendering effect, ignored safely (same class as dml-command-monikers-changes.json).',
  },
  'odf-draw-name-contexts.json': {
    ownerFiles: [`${ODF}/odp.ts`, `${ODF}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC, T_R30_ODF],
    implementationStatus: 'partial',
    notes:
      'draw:name is read for pages, layers, fill/hatch/marker/dash style names and enhanced-geometry equations; uniqueness of page names, shape/frame/group name indexing and draw:param key semantics are not enforced or exposed.',
  },
  'odf-text-name-contexts.json': {
    ownerFiles: [`${ODF}/odt.ts`, `${ODF}/indexes.ts`, `${ODF}/sections.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC, T_R30_ODF],
    implementationStatus: 'partial',
    notes:
      'text:name is read for bookmarks, indexes, sections and variable declarations; bookmark/reference-mark point-range pairing, section/index uniqueness and declare-before-use ordering of variable/user-field names are not enforced.',
  },
  'wml-oi29500-table-borders-grid-shading.json': {
    ownerFiles: [`${DOCX}/table.ts`, `${DOCX}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 table implementer notes (15 facts); table.ts/styles.ts handle gridSpan/gridBefore/gridAfter, cantSplit, tblInd, tblLook, tcBorders/tblBorders, trHeight, cell spacing; floating tblpPr, wBefore, and Word-specific fallbacks/limits not enforced.',
  },
  'wml-oi29500-table-layout-widths-cells.json': {
    ownerFiles: [`${DOCX}/table.ts`, `${DOCX}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 table implementer notes (18 facts); table.ts/styles.ts handle gridSpan/gridBefore/gridAfter, cantSplit, tblInd, tblLook, tcBorders/tblBorders, trHeight, cell spacing; floating tblpPr, wBefore, and Word-specific fallbacks/limits not enforced.',
  },
  'wml-oi29500-paragraph-properties.json': {
    ownerFiles: [`${DOCX}/paragraph.ts`, `${DOCX}/run.ts`, `${DOCX}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (18 facts); styles.ts/paragraph.ts parse pBdr, framePr, tabs, outlineLvl, keepLines/widowControl; frame limits/defaults, tab range clamps, textDirection-in-frames and in-table keep rules not enforced.',
  },
  'wml-oi29500-run-properties.json': {
    ownerFiles: [`${DOCX}/paragraph.ts`, `${DOCX}/run.ts`, `${DOCX}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (18 facts); styles.ts/run.ts parse rFonts, themeTint/Shade, kern, spacing, emboss/imprint, specVanish/webHidden; cs/rtl slot routing, HSL tint math, fitText, eastAsianLayout and range clamps not fully enforced.',
  },
  'wml-oi29500-run-content.json': {
    ownerFiles: [`${DOCX}/run.ts`, `${DOCX}/body.ts`, `${DOCX}/paragraph.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (11 facts); run.ts/body.ts handle ruby, sym, hpsRaise, lastRenderedPageBreak, object; contentPart/control/phonetic lid and movie-drop rules not all enforced.',
  },
  'wml-oi29500-section-properties.json': {
    ownerFiles: [`${DOCX}/sections.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (15 facts); sections.ts parses pgSz/pgMar/cols/pgBorders/lnNumType/pgNumType; twip range clamps, border corner/image attributes and printerSettings discard not all enforced.',
  },
  'wml-oi29500-custom-xml-smart-tags.json': {
    ownerFiles: [`${DOCX}/body.ts`, `${DOCX}/paragraph.ts`, `${DOCX}/blocks.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (6 facts); customXml/smartTag content is read through leniently; NCName/length validation and Word load-failure rules (attachedSchema, revision wrappers) not enforced by the viewer.',
  },
  'wml-oi29500-structured-document-tags.json': {
    ownerFiles: [`${DOCX}/body.ts`, `${DOCX}/paragraph.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (12 facts); body.ts/paragraph.ts read sdt content, placeholder and dataBinding; duplicate-id unwrapping, dataBinding type conversion, range-marker placement and ignored label/tabIndex rules not all enforced.',
  },
  'wml-oi29500-style-definitions.json': {
    ownerFiles: [`${DOCX}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (22 facts); styles.ts resolves basedOn chains, docDefaults and toggle properties; latentStyles/uiPriority ranges, name/alias length caps, reserved-name binding and the 4079-style load cap not enforced.',
  },
  'wml-oi29500-table-styles.json': {
    ownerFiles: [`${DOCX}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (17 facts); styles.ts applies tblStylePr conditional formatting and row/col band sizes; rejected-children rules, precedence edge cases and row-wide conditional tcPr rules not all enforced.',
  },
  'wml-oi29500-headers-footers-notes.json': {
    ownerFiles: [`${DOCX}/sections.ts`, `${DOCX}/context.ts`, `${DOCX}/index.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (20 facts); sections.ts handles titlePg, evenAndOddHeaders, footnotePr/endnotePr; pgNumType-based parity, previous-section inheritance edge cases and Word relationship-type quirks not all enforced.',
  },
  'wml-oi29500-numbering.json': {
    ownerFiles: [`${DOCX}/numbering.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (22 facts); numbering.ts handles isLgl, lvlRestart, lvlText, numStyleLink; abstractNumId/ilvl range bounds and some numFmt/start edge rules not enforced.',
  },
  'wml-oi29500-comments-bookmarks.json': {
    ownerFiles: [`${DOCX}/blocks.ts`, `${DOCX}/paragraph.ts`, `${DOCX}/textbox.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (20 facts); comment/bookmark/permission ranges are parsed; initials/author/name length caps, local-time dates, header/footer range dropping, duplicate-name and clamp rules not enforced.',
  },
  'wml-oi29500-revisions.json': {
    ownerFiles: [`${DOCX}/run.ts`, `${DOCX}/table.ts`, `${DOCX}/wordExtensions.ts`, `${DOCX}/paragraph.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes: 'MS-OI29500 implementer notes (23 facts); ins/del/moveFrom/moveTo and sectPrChange are parsed; paragraph-mark ins split semantics, nested/overlap rules, range-count caps, trPrChange/cellDel handling not enforced.',
  },
  'wml-oi29500-document-settings.json': {
    ownerFiles: [`${DOCX}/index.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'settings.xml notes (book-fold printing, drawing grid, documentProtection hashing, locale field punctuation, kinsoku sets, updateFields, attachedTemplate rel): the viewer reads only clrSchemeMapping/docVars-style settings; layout-relevant ones (kinsoku, punctuation) are genuine gaps, editing/print ones are inert. (26 facts)',
  },
  'wml-oi29500-mail-merge.json': {
    ownerFiles: [`${DOCX}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'Mail-merge data-source metadata (recipientData, activeRecord, headerSource, field maps, query): authoring/merge bookkeeping with no rendering effect on a viewer, ignored safely. (24 facts)',
  },
  'wml-oi29500-field-syntax.json': {
    ownerFiles: [`${DOCX}/fields.ts`, `${DOCX}/run.ts`, `${DOCX}/paragraph.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'fields.ts handles common field instructions (SEQ, MERGEFORMAT, simple fields); switch-count limits, formula operator precedence, R1C1 refs and missing-bookmark formula rules not enforced (16 facts).',
  },
  'wml-oi29500-web-settings.json': {
    ownerFiles: [`${DOCX}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'webSettings.xml (frameset layout, pixelsPerInch, div ids, applyBreakingRules/backslash handling): web-view/legacy-frameset settings the viewer never reads; ignored safely apart from the minor line-breaking polarity note (22 facts).',
  },
  'wml-oi29500-fonts.json': {
    ownerFiles: [`${DOCX}/index.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'fontTable.xml details (altName handling, one embedded font per name, dropped substitution fields, sig/csb quirks): the docx parser does not read altName or embedded-font entries, so these are genuine gaps (low rendering impact) (15 facts).',
  },
  'wml-oi29500-simple-types.json': {
    ownerFiles: [`${DOCX}/table.ts`, `${DOCX}/styles.ts`, `${DOCX}/numbering.ts`, `${DOCX}/sections.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'ST_* value handling is spread across table.ts/styles.ts/numbering.ts/sections.ts (vMerge, shd, textDirection, vAlign, numFmt); nil-shading semantics, cross-section vAlign fallback, ST_FFStatusTextVal cap and supported-numFmt limits not all enforced (39 facts).',
  },
  'omml-oi29500-math-objects.json': {
    ownerFiles: [`${DOCX}/math.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'matrix/eqArr/phantom objects are converted in math.ts; the 64/256 row-column limits, cSp cap, delimiter/n-ary grow rules, bar/groupChr pos defaults and noBreak/brk/aln semantics are not enforced (18 facts).',
  },
  'omml-oi29500-math-paragraphs-settings.json': {
    ownerFiles: [`${DOCX}/math.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'oMath/oMathPara and math runs are converted in math.ts; mathPr settings (dispDef, defJc, intLim, smallFrac, wrap, spacing), ruby/comments inside math and ST_UnSignedInteger narrowing are not read (14 facts).',
  },
  'pml-oi29500-presentation.json': {
    ownerFiles: [`${PPTX}/index.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'index.ts reads sldSz, custShow and embeddedFont; notesSz, firstSlideNum range, modifyVerifier, swapped normalViewPr bar states and scale-ratio bounds are not read (22 facts).',
  },
  'pml-oi29500-slides.json': {
    ownerFiles: [`${PPTX}/index.ts`, `${PPTX}/masters.ts`, `${PPTX}/shapes.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'masters.ts/shapes.ts handle backgrounds and placeholder idx inheritance; bwMode, bgPr grpFill rejection, OLE embed/link/control specifics, tag name/val and TIMING grammar rules are not enforced (15 facts).',
  },
  'pml-oi29500-animation-behaviors.json': {
    ownerFiles: [`${OOXML}/animations.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'anim/animClr/animEffect/animMotion/animRot/animScale behaviours, attrName, audio and build lists are not interpreted: animations.ts only extracts click-step metadata, consistent with the pml-odp-animations-timing roll-up (25 facts).',
  },
  'pml-oi29500-timing-nodes.json': {
    ownerFiles: [`${OOXML}/animations.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'animations.ts walks cTn/par/seq nodes to derive click/with/after steps; cond, from/to parsing, tnLst depth rules, excl/wheel and ST_TL* type handling are not enforced (28 facts).',
  },
  'dml-oi29500-chart-axes.json': {
    ownerFiles: [`${DOCX}/chart.ts`, `${REND}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'chart.ts parses catAx/valAx, axis deletion and orientation; majorUnit/minorUnit, dispUnits, crossesAt, tick-skip and ST_Skip/ST_Crosses specifics are not read (18 facts).',
  },
  'dml-oi29500-chart-types.json': {
    ownerFiles: [`${DOCX}/chart.ts`, `${REND}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'chart.ts and the renderer handle barDir, grouping, gapWidth, explosion and doughnut/pie/line/area/scatter; holeSize, varyColors, overlap defaults, of-pie split settings and surface/bubble specifics are not all enforced (26 facts).',
  },
  'dml-oi29500-core-colors.json': {
    ownerFiles: [`${OOXML}/theme.ts`, `${PPTX}/shapes.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'theme.ts implements colour transforms (lumMod/satMod/hueOff/shade/tint/alpha, prstClr/sysClr/hslClr); lock/connection elements (cxnSpLocks, graphicFrameLocks, stCxn/endCxn) are not read and Word/PowerPoint-specific edge rules are not all enforced (27 facts).',
  },
  'dml-oi29500-text-body.json': {
    ownerFiles: [`${PPTX}/text.ts`, `${PPTX}/table.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'text.ts handles bodyPr, autofit, spacing, bullets; table.ts handles tblGrid/gridCol; tableStyleId, cell3D and the cells-per-row/dimension rules are not enforced (one upstream fact is flagged needs) (28 facts).',
  },
  'vml-oi29500-core-shapes.json': {
    ownerFiles: [`${DOCX}/drawing.ts`, `${DOCX}/textbox.ts`, `${DOCX}/wordExtensions.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'drawing.ts/textbox.ts handle v:shape, imagedata, textpath, formulas and textboxes; unit min/max limits, formula/handle caps, stroke/shadow/fill deviations and path-verb edge rules are not enforced (19 facts).',
  },
  'vml-oi29500-office-extensions.json': {
    ownerFiles: [`${DOCX}/drawing.ts`, `${DOCX}/textbox.ts`, `${DOCX}/wordExtensions.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'drawing.ts/wordExtensions.ts handle o: extrusion and watermark-style shapes; text-box side strokes, callout preset ids, clippath, color menus, OLEObject, lock, skew and signatureline are not read (20 facts).',
  },
  'dml-oi29500-spreadsheet-drawing.json': {
    ownerFiles: [`${CORE}/detect.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'xdr spreadsheet drawing anchors (from/to caps, offsets, macro, textlink): spreadsheets are out of scope (detect.ts only supports WordprocessingML/PresentationML), so these never apply to a rendered document (17 facts).',
  },
  'dml-oi29500-wordprocessing-drawing.json': {
    ownerFiles: [`${DOCX}/drawing.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'drawing.ts reads docPr, positionV and wrapPolygon; effectExtent edge mapping, hidden-anchor ignoring, the docPr id range check and the 21600x21600 wrap-polygon space are not all enforced (8 facts).',
  },
  'dml-oi29500-chart-series-labels.json': {
    ownerFiles: [`${DOCX}/chart.ts`, `${REND}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'chart.ts parses series, dLbls, markers and caches; dLblPos token limits per chart group, leader lines, serLines, separators and cat-absent index fallbacks are not enforced (24 facts).',
  },
  'dml-oi29500-chart-trendlines-layout.json': {
    ownerFiles: [`${DOCX}/chart.ts`, `${REND}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'chart.ts parses trendlines, errBars, dispBlanksAs, legendPos and autoTitleDeleted; manualLayout mode rewrites, view3D/walls/floor, 3D error-bar skipping, print settings and protection are not read (24 facts).',
  },
  'dml-oi29500-fills-effects.json': {
    ownerFiles: [`${OOXML}/dmlEffects.ts`, `${OOXML}/theme.ts`, `${OOXML}/connectorsLines.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'dmlEffects.ts/theme.ts implement duotone, blur, glow, soft edge, reflection, shadows, gradient fills and line ends; effect-container rules, reflection dir/fadeDir swap, round-to-miter preset list, tileRect and arrowhead bounds are not all enforced (26 facts).',
  },
  'dml-oi29500-geometry-3d-media.json': {
    ownerFiles: [`${PPTX}/shapes.ts`, `${OOXML}/dmlGuides.ts`, `${OOXML}/model3dAndSketchy.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'prstGeom/custGeom paths, guides and arcTo are rendered; scene3d/sp3d bevel, lightRig and camera specifics, and audio/video media-file elements (nothing in the code mentions audioFile/videoFile) are not enforced (23 facts).',
  },
  'dml-oi29500-simple-types.json': {
    ownerFiles: [`${OOXML}/units.ts`, `${OOXML}/theme.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'DrawingML ST_* values (angles, percentages, colour/effect enums, units) are parsed in units.ts/theme.ts; range clamps and Office-specific value-space deviations are not all enforced (28 facts).',
  },
  'dml-oi29500-diagram-layout-colors.json': {
    ownerFiles: [`${OOXML}/smartArt.ts`, `${OOXML}/smartArtExtensions.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'smartArt.ts reads the data model (ptLst/cxnLst) and colour definitions; layoutDef/styleDef algorithms, constraints, presOf and forEach layout rules are not implemented (nothing in the code mentions layoutDef or presOf) (23 facts).',
  },
  'dml-oi29500-text-paragraph-runs.json': {
    ownerFiles: [`${PPTX}/text.ts`, `${DOCX}/textbox.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'pptx text.ts reads paragraph and run properties and bodyPr; Office-specific run, paragraph and border deviations are not all enforced (17 facts).',
  },
  'ooxml-oi29500-part-notes.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'opc.ts resolves parts, relationships and content types; Word/Office-specific part-relationship and content rules from §12-§15 are not all enforced (18 facts).',
  },
  'ooxml-oi29500-shared-types-notes.json': {
    ownerFiles: [`${CORE}/archive/opc.ts`, `${OOXML}/units.ts`, `${DOCX}/bibliography.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'shared simple types (ST_OnOff, units), bibliography parts and docProps variant types are parsed in units.ts and bibliography.ts (docProps variant types live in the document-level metadata code); variant-type edge cases and Office value-space deviations are not all enforced (17 facts).',
  },
  'vml-oi29500-excel-client-data.json': {
    ownerFiles: [`${CORE}/detect.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'Excel x:ClientData children (anchors, row/column, locking, comment visibility) on legacy VML shapes in SpreadsheetML parts: spreadsheets are out of scope (detect.ts supports only WordprocessingML/PresentationML), so they never apply to a rendered document (24 facts).',
  },
  'odf-attribute-element-contexts.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/odp.ts`, `${ODF}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts reads draw:display-name, odp.ts reads number:style and svg:height, chart.ts reads cell-range-address; the format-source=fixed condition for number:style/textual, circle svg:height smaller-side rule and db:* attributes are not enforced (14 facts).',
  },
  'odf-attribute-element-contexts-2.json': {
    ownerFiles: [`${ODF}/frames.ts`, `${ODF}/odp.ts`, `${ODF}/tables.ts`, `${ODF}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'frames.ts/odp.ts read svg:x and tables.ts/styles.ts resolve table and style names; per-host-element context rules for svg:x, table:name, table:style-name and text:id (nothing in the code mentions text:id) are not enforced (18 facts).',
  },
  'odf-attribute-element-contexts-3.json': {
    ownerFiles: [`${ODF}/odt.ts`, `${ODF}/chart.ts`, `${ODF}/forms.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odt.ts/chart.ts read text:string-value and forms.ts handles form controls; host-context meanings for form:min-value, svg:cx/svg:cy and the db:* attributes (nothing in the code mentions them) are not enforced (18 facts).',
  },
  'odf-text-database-fields.json': {
    ownerFiles: [`${ODF}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'Mail-merge style database fields (text:database-display/next/row-select/row-number, form:connection-resource, table-type, condition) need a live database connection, which a read-only viewer never opens; the cached display text of each field is rendered as ordinary content, so ignoring the query semantics is safe (17 facts).',
  },
  'odf-index-marks.json': {
    ownerFiles: [`${ODF}/indexes.ts`, `${ODF}/odt.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'Index marks (toc-mark, alphabetical/user/lexical index marks) only feed index regeneration and are invisible in the document body; indexes.ts renders each index from its cached text:index-body, and odt.ts already reads bibliography marks, so the mark elements themselves are ignored safely (15 facts).',
  },
  'odf-index-template-entries.json': {
    ownerFiles: [`${ODF}/indexes.ts`, `${ODF}/odt.ts`, `${ODF}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'indexes.ts reads index-title-template and index-source-style and odt.ts reads index-entry-* elements; the per-entry template semantics (entry ordering, tab-stop and chapter-info rules) are not applied because indexes are rendered from cached index bodies (13 facts).',
  },
  'odf-advanced-table-cells.json': {
    ownerFiles: [`${ODF}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'table:cell-range-source (linked external data), table:detective, table:operation and table:highlighted-range are spreadsheet authoring/auditing features (Calc); the viewer renders each cell\'s cached value and does not support spreadsheet documents, so these are ignored safely (11 facts).',
  },
  'odf-label-ranges-datapilot-field-reference.json': {
    ownerFiles: [`${ODF}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'table:label-range(s) and table:data-pilot-field-reference are Calc features (named label ranges, pivot-table field references); the viewer has no spreadsheet support and renders cached cell values, so nothing in the code mentions them and they are ignored safely (9 facts).',
  },
  'odf-database-schema-definition.json': {
    ownerFiles: [`${ODF}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'db:schema-definition and its table/column/key/index definitions describe an ODF Base (.odb) database schema; the viewer renders text, spreadsheet-free documents and never opens database documents, and nothing in the code mentions these elements, so they are ignored safely (10 facts).',
  },
  'odf-style-families.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/sections.ts`, `${ODF}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts and sections.ts resolve parent-style-name chains and text/paragraph/ruby/section styles; the exact style:family value map, table-family quartet and chart data-point to series to plot-area inheritance are only partly modelled (the family attribute is matched structurally, not by literal name) (9 facts).',
  },
  'odf-database-data-source-settings.json': {
    ownerFiles: [`${ODF}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'db:data-source and its connection/driver settings (ODF Base database documents): the viewer never opens database documents and nothing in the code mentions these elements, so they are ignored safely (13 facts).',
  },
  'odf-database-queries-table-representations.json': {
    ownerFiles: [`${ODF}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'db:query and db:table-representation definitions (ODF Base database documents): the viewer never opens database documents and nothing in the code mentions these elements, so they are ignored safely (12 facts).',
  },
  'odf-declarations-dde-connections.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/odt.ts`, `${ODF}/odp.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts reads declarations, odt.ts the auto-mark file and odp.ts event listeners; DDE connections are deliberately never executed (macro/DDE protection suite), so the connection semantics are not implemented (11 facts).',
  },
  'odf-text-page-sequence-ruby.json': {
    ownerFiles: [`${ODF}/odt.ts`, `${ODF}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odt.ts reads text:ruby; text:page-sequence handling and ruby-base/ruby-text attribute rules (nothing in the code mentions page-sequence) are not enforced (10 facts).',
  },
  'odf-chart-axes-series-regression.json': {
    ownerFiles: [`${ODF}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'chart.ts reads series, regression curves and error indicators; axis details and mean-value/other series rules (nothing in the code mentions chart:axis or mean-value) are not enforced (10 facts).',
  },
  'odf-chart-plot-area-walls-stock.json': {
    ownerFiles: [`${ODF}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'chart.ts renders ODF charts; the plot-area, wall/floor and stock-chart specifics (nothing in the code mentions chart:wall, chart:floor or stock) are not enforced (9 facts).',
  },
  'odf-text-bookmarks-changemarks.json': {
    ownerFiles: [`${ODF}/odt.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odt.ts reads tracked-change regions (changed-region, change-start); text:bookmark elements and some change-mark pairing rules (nothing in the ODF code mentions text:bookmark) are not enforced (10 facts).',
  },
  'odf-text-lists-meta-notes.json': {
    ownerFiles: [`${ODF}/lists.ts`, `${ODF}/odt.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'lists.ts handles text:list and odt.ts text:note/text:meta; list continuation, note-class/citation and meta-field rules are not all enforced (10 facts).',
  },
  'odf-chart-root-titles-legend.json': {
    ownerFiles: [`${ODF}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'chart.ts reads legend-position; chart:title/subtitle/footer and the polar coordinate-region rules (nothing in the code mentions them) are not enforced (7 facts).',
  },
  'odf-chart-style-properties-1.json': {
    ownerFiles: [`${ODF}/chart.ts`, `${ODF}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'chart.ts reads a few chart style properties (stacked, regression-type, data-label number format); most of the §17.22-17.24 and §20.2-20.27 value spaces (nothing in the code mentions axis-position or interpolation) are not enforced (8 facts).',
  },
  'odf-chart-style-properties-2.json': {
    ownerFiles: [`${ODF}/chart.ts`, `${ODF}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'chart.ts reads a few chart style properties (stacked, regression-type, data-label number format); most of the §20.28-20.73 value spaces (nothing in the code mentions symbol-type or tick-marks) are not enforced (9 facts).',
  },
  'odf-form-model-properties.json': {
    ownerFiles: [`${ODF}/forms.ts`, `${ODF}/odt.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odt.ts reads office:forms and forms.ts handles form controls; the form-model property rules (nothing in the code mentions form:form or form:properties) are not enforced (8 facts).',
  },
  'odf-page-header-footer-regions.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/sections.ts`, `${ODF}/odt.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/sections.ts/odt.ts read page layouts, headers and footers (header-left, footer); region-left and the §16.12-16.17 header/footer region rules are not all enforced (7 facts).',
  },
  'odf-dr3d-attributes.json': {
    ownerFiles: [`${ODF}/index.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'dr3d: 3D scene attributes (camera, lighting, projection, shade mode) are not interpreted: nothing in the ODF code or renderer mentions dr3d, so 3D scenes are not drawn (11 facts).',
  },
  'odf-draw-attributes-a.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/odp.ts`, `${ODF}/chart.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/odp.ts/chart.ts read draw:angle, draw:color, draw:cx/cy and draw:class; draw:align, draw:blue, draw:caption, draw:concentric, draw:chain, draw:copy and draw:corner attribute rules (not mentioned in the code) are not enforced (12 facts).',
  },
  'odf-draw-attributes-b.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/odp.ts`, `${ODF}/enhancedGeometry.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/odp.ts/enhancedGeometry.ts read draw:end, draw:fill and draw:enhanced-path; draw:data, draw:display, draw:distance, draw:dots, draw:engine and the extrusion attributes (not mentioned in the code) are not enforced (11 facts).',
  },
  'odf-draw-attributes-c.json': {
    ownerFiles: [`${ODF}/enhancedGeometry.ts`, `${ODF}/odp.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'enhancedGeometry.ts evaluates draw:formula and odp.ts reads draw:transform; draw:modifiers, glue points, handle-*, layer, z-index and text-path attributes (not mentioned in the code) are not enforced (12 facts).',
  },
  'odf-fo-attributes.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/odt.ts`, `${ODF}/odp.ts`, `${ODF}/frames.ts`, `${ODF}/sections.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/frames.ts/sections.ts/odt.ts/odp.ts read the common fo: attributes (margins, background, font properties); the full §19.232-19.246 value spaces and some border/shorthand rules (nothing in the code mentions fo:border) are not enforced (10 facts).',
  },
  'odf-meta-attributes.json': {
    ownerFiles: [`${ODF}/metadata.ts`, `${ODF}/odf14Metadata.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'metadata.ts/odf14Metadata.ts read document metadata (meta: elements); the §19.321-19.339 attribute value spaces and some statistic/user-defined rules are not all enforced (9 facts).',
  },
  'odf-form-attributes.json': {
    ownerFiles: [`${ODF}/forms.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'forms.ts reads form control elements and common attributes; the §19.247-19.320 form: attribute value spaces and grddl:transformation (nothing in the code mentions grddl) are not all enforced (9 facts).',
  },
  'odf-number-attributes.json': {
    ownerFiles: [`${ODF}/index.ts`],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'number: data-style attributes (format-source, decimal-places, min-integer-digits and friends) control how a numeric/date/time value is formatted when a field or cell is regenerated; the viewer shows the cached display text of each field or cell, and nothing in the ODF code reads these attributes (only odp.ts mentions number:), so ignoring them is safe (10 facts).',
  },
  'odf-office-attributes.json': {
    ownerFiles: [`${ODF}/index.ts`, `${ODF}/odf14Metadata.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'index.ts/odf14Metadata.ts read office:version; the office:*-value and value-type attributes (nothing in the code mentions office:value-type or office:*-value) are not enforced (10 facts).',
  },
  'odf-presentation-script-attributes.json': {
    ownerFiles: [`${ODF}/odp.ts`, `${ODF}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odp.ts reads presentation:class, style-name and placeholder and styles.ts mentions script:; the full §19.391-19.435 presentation/script attribute value spaces are not enforced (10 facts).',
  },
  'odf-smil-attributes.json': {
    ownerFiles: [`${ODF}/odp.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odp.ts reads some smil: timing to derive click steps; smil:begin, dur and fill semantics (nothing in the code mentions them) and the rest of §19.436-19.464 are not interpreted, consistent with the animation roll-up (10 facts).',
  },
  'odf-style-attributes-a.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/sections.ts`, `${ODF}/odp.ts`, `${ODF}/fonts.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/sections.ts/odp.ts/fonts.ts read parent-style-name, font-face, tab leaders, num-format/prefix and page-layout-name; next-style-name, conditional style maps, page-usage and legend-expansion (not mentioned in the code) are not enforced (12 facts).',
  },
  'odf-style-attributes-b.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/sections.ts`, `${ODF}/odp.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/sections.ts/odp.ts read the common style: attributes; the remaining §19.513-19.522 value spaces and rarely-used attributes are not all enforced (9 facts).',
  },
  'odf-svg-attributes.json': {
    ownerFiles: [`${ODF}/odp.ts`, `${ODF}/frames.ts`, `${ODF}/enhancedGeometry.ts`, `${ODF}/styles.ts`, `${ODF}/fonts.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odp.ts/frames.ts/enhancedGeometry.ts/styles.ts/fonts.ts read svg:x/y/width/height, viewBox, stroke and font-family; svg:d, font-weight, fill-rule, offset and name (not mentioned in the code) are not enforced (11 facts).',
  },
  'odf-table-attributes-a.json': {
    ownerFiles: [`${ODF}/tables.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'tables.ts reads the table cell and row attributes needed for text-document tables (spans, repeats, style names); the spreadsheet-only attributes in §19.584-19.660 (formulas, protection, data pilot, sort/filter, detective) are not read because spreadsheets are out of scope (12 facts).',
  },
  'odf-table-attributes-b.json': {
    ownerFiles: [`${ODF}/tables.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'tables.ts reads the table cell and row attributes needed for text-document tables; the spreadsheet-only attributes in §19.661-19.754 (data pilot, sort/filter, scenario, validation) are not read because spreadsheets are out of scope (12 facts).',
  },
  'odf-text-attributes-a.json': {
    ownerFiles: [`${ODF}/odt.ts`, `${ODF}/lists.ts`, `${ODF}/styles.ts`, `${ODF}/frames.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odt.ts/lists.ts/styles.ts/frames.ts read common text: attributes (style-name, anchor-type); outline-level, start-value, continue-numbering and other §19.755-19.832 value spaces (not mentioned in the code) are not all enforced (12 facts).',
  },
  'odf-text-attributes-b.json': {
    ownerFiles: [`${ODF}/odt.ts`, `${ODF}/lists.ts`, `${ODF}/styles.ts`, `${ODF}/sections.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odt.ts/lists.ts/styles.ts/sections.ts read common text: attributes; note-class, restart-numbering, ref-name and other §19.833-19.909 value spaces (not mentioned in the code) are not all enforced (13 facts).',
  },
  'odf-xlink-xforms-xhtml-attributes.json': {
    ownerFiles: [`${ODF}/odf14Metadata.ts`, `${ODF}/odt.ts`, `${ODF}/forms.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odf14Metadata.ts reads xlink:href and xforms metadata and links resolve through the ODF readers; the per-host xlink:href map, xml:id hosts, xhtml:* RDFa attributes, form:input-required and style:num-list-format-name (not mentioned in the code) are not enforced (13 facts).',
  },
  'odf-dr3d-draw-style-properties-a.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/odp.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/odp.ts read the common draw: style properties (stroke, fill); the dr3d: 3D style properties are not drawn (nothing mentions dr3d, consistent with odf-dr3d-attributes) and draw:opacity, shadow, textarea, auto-grow, marker and gradient/luminance specifics are not all enforced (15 facts).',
  },
  'odf-draw-fo-style-properties-b.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/odp.ts`, `${ODF}/odt.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/odp.ts/odt.ts read draw:stroke, textarea, fo:break and fo:font properties; draw:opacity, shadow, visible-area, fo:clip, fo:color and fo:hyphenation properties (not mentioned in the code) are not enforced (17 facts).',
  },
  'odf-fo-style-properties-a.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/frames.ts`, `${ODF}/sections.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/frames.ts/sections.ts read the common fo: style properties (margin, line-height, min-*); the remaining §20.200-20.230 value spaces (padding, keep, orphans, letter-spacing, text-transform, matched by literal name only) are not all enforced (14 facts).',
  },
  'odf-presentation-smil-style-properties.json': {
    ownerFiles: [`${ODF}/odp.ts`, `${ODF}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odp.ts reads presentation transitions and some smil: properties; the §20.231-20.268 presentation/smil style property value spaces (nothing in the code mentions presentation:animations) are not all enforced (15 facts).',
  },
  'odf-style-properties-fonts-layout.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/frames.ts`, `${ODF}/odt.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/frames.ts/odt.ts read style:font-name, tab-stop, layout-grid and the horizontal-pos/wrap frame properties; font size/position/underline, line-break, writing-mode and vertical-align (matched by literal name only, so they may be read under bare names) and the rest of §20.269-20.330 are not all enforced (15 facts).',
  },
  'odf-style-properties-print-text-layout.json': {
    ownerFiles: [`${ODF}/styles.ts`, `${ODF}/frames.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'styles.ts/frames.ts read line-through, text-underline, writing-mode and the vertical-pos/wrap frame properties; print/scaling, protection, rel-size, ruby alignment, rotation, overline, text-combine and text-emphasize (not mentioned in the code) are not enforced (14 facts).',
  },
  'odf-style-properties-svg-table-text.json': {
    ownerFiles: [`${ODF}/odp.ts`, `${ODF}/frames.ts`, `${ODF}/sections.ts`, `${ODF}/styles.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'odp.ts/frames.ts/sections.ts/styles.ts read svg:width, text:anchor-type, list-level-position, min-label-* and decorative; table:align, border-model, tab-color, text:animation, line-number, label-followed-by, chart:major-origin, draw:allow-overlap and style:margin-gutter (not mentioned in the code) are not enforced (10 facts).',
  },
  'dml-odrawxml-hidden-gvml-picture-effects.json': {
    ownerFiles: [`${OOXML}/theme.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'unimplemented',
    notes:
      'MS-ODRAWXML extensions: hidden fill/line/effects/scene3d retention (inert when the shape is shown), GVML content parts and canvas, camera tool, and picture effects (artistic effect, background removal, colour temperature/saturation). Nothing in the code or renderer mentions any of these, so picture effects are not applied and the hidden-formatting facts are not read; the set mixes rendering-relevant effects with inert editing state and is counted as a real gap rather than split (19 facts).',
  },
  'dml-odrawxml-word-drawing-extensions.json': {
    ownerFiles: [`${DOCX}/drawing.ts`, `${DOCX}/drawingCanvas.ts`, `${DOCX}/wordExtensions.ts`, `${OOXML}/lockedCanvasAndContentParts.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'drawing.ts/drawingCanvas.ts/wordExtensions.ts read pctPosH/VOffset, sizeRelH/V, pctWidth/Height, anchorId/editId and contentPart; the pic style rules and webVideoPr (not mentioned in the code) and some range/default edge rules are not enforced (18 facts).',
  },
  'ms-offcrypto-signatures-write-protection.json': {
    ownerFiles: [`${OOXML}/opcSecurity.ts`, `${OOXML}/security.ts`, `${OOXML}/decrypt.ts`],
    verificationKind: 'spec-clause',
    verifiedBy: [T_SPEC],
    implementationStatus: 'partial',
    notes:
      'opcSecurity.ts/security.ts and decrypt.ts recognise digital-signature parts, write-protection and RC4 encryption metadata (the viewer reports them and never trusts or verifies signatures); XAdES signature validation and the _xmlsignatures/CryptoAPI signature internals are deliberately not implemented because a read-only viewer does not verify signatures (12 facts).',
  },
  // @scaffold-ledger — `bun tools/validation/src/facts/syncFacts.ts --scaffold-ledger --write` inserts stub rows for new fact sets above this line. Keep it last.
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

function upstreamFact(
  status: FactImplementationStatus,
  ownerFiles: readonly string[],
  verificationKind: FactVerificationKind,
  verifiedBy: readonly string[],
  notes: string,
): FactCoverageSpec {
  return { ownerFiles, verificationKind, verifiedBy, implementationStatus: status, notes };
}

/** Explicit rows for every fact added in upstream 33b4e00 (55 facts across 4 sets: Waves 5-6). */
const UPSTREAM_33B4E00_FACT_OVERRIDES: Readonly<Record<string, FactCoverageSpec>> = {
  // --- odf-enhanced-geometry-3d.json (Wave 5) ---
  'odf.geom3d.customShapeAndEnhancedGeometry': upstreamFact(
    'partial',
    [ODP_FILE],
    'conformance-vector',
    [CONF_ODF_PDF_DEEP, T_CONFORMANCE, T_ODF_SHAPES],
    'odp.ts maps draw:enhanced-geometry svg:viewBox and enhanced-path onto the frame (odf-viewbox-explicit and odf-viewbox-absent-default pass). A non-positive viewBox span is not defaulted (upstream gap odf-viewbox-nonpositive-default).',
  ),
  'odf.geom3d.modifiersAndHandles': upstreamFact(
    'partial',
    [ODP_FILE],
    'conformance-vector',
    [...WAVE16_ODF_VERIFIERS, T_WAVE18D_ODF],
    'draw:modifiers ($N) are parsed and resolved by parseOdfModifiers and evalOdfEquation. Handle grips (draw:handle) are not read.',
  ),
  'odf.geom3d.equationsAndIdentifiers': upstreamFact(
    'implemented',
    [ODP_FILE],
    'conformance-vector',
    [...WAVE16_ODF_VERIFIERS, T_WAVE18D_ODF],
    'enhancedGeometry.ts evalOdfEquation evaluates if(cond,a,b), arithmetic, built-ins, $N modifiers and ?name references with a cycle guard. Both odf-geom-if vectors pass through parseOdp and Wave 18D asserts the same evaluator.',
  ),
  'odf.geom3d.enhancedPathCommands': upstreamFact(
    'partial',
    [ODP_FILE],
    'unit-test',
    [T_ODF_SHAPES, CONF_ODF_PDF_DEEP],
    'normalizeEnhancedPath converts the path commands used by presets and common shapes (M, L, Q, arc-style ellipse markers, sub-path markers); the full ODF command set is not covered.',
  ),
  'odf.geom3d.textAreasAndGluePoints': upstreamFact(
    'partial',
    [ODP_FILE],
    'conformance-vector',
    [...WAVE16_ODF_VERIFIERS, T_WAVE18D_ODF],
    'draw:text-areas quads are applied as text insets (Wave 18D asserts the padding). Glue points are not read.',
  ),
  'odf.geom3d.customShapeExtrusion': upstreamFact(
    'implemented',
    [ODP_FILE],
    'unit-test',
    [T_ODF_SHAPES],
    'The fact permits 2D viewers to ignore extrusion. odp.ts reads no extrusion attributes and paints the unextruded enhanced path.',
  ),
  'odf.geom3d.sceneCameraAndProjection': upstreamFact(
    'unimplemented',
    [ODP_FILE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'No 3D scene (dr3d:scene) camera or projection model. 3D scenes are not rendered.',
  ),
  'odf.geom3d.sceneLightingModel': upstreamFact(
    'unimplemented',
    [ODP_FILE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'No 3D light sources or lighting model.',
  ),
  'odf.geom3d.primitivesCubeSphere': upstreamFact(
    'unimplemented',
    [ODP_FILE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'No 3D primitive (cube, sphere) generation.',
  ),
  'odf.geom3d.extrudeAndRotateSolids': upstreamFact(
    'unimplemented',
    [ODP_FILE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'Extrusion and rotation of solids are not computed; shapes are painted in 2D.',
  ),
  'odf.geom3d.materialAndTextureProps': upstreamFact(
    'unimplemented',
    [ODP_FILE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'No 3D material or texture properties are read.',
  ),
  'odf.geom3d.chartThreeDimPlotArea': upstreamFact(
    'unimplemented',
    [`${ODF}/chart.ts`, `${REND}/chart.ts`],
    'conformance-vector',
    [CONF_ODF_PDF_DEEP, `${CONF}/charts.json`, T_CONFORMANCE],
    'odf/chart.ts has no 3D plot-area handling; 3D chart plot areas are not modelled.',
  ),
  'odf.geom3d.chartRegressionAndErrorBars': upstreamFact(
    'partial',
    [`${ODF}/chart.ts`, `${REND}/chart.ts`],
    'conformance-vector',
    [`${CONF}/charts.json`, T_CONFORMANCE],
    'Error bars are drawn by renderer chart.ts (odv-chart-error-bar). Regression or trendline curves are not rendered.',
  ),
  'odf.geom3d.ooxmlPresetInterchangeLoss': upstreamFact(
    'partial',
    [ODP_FILE],
    'unit-test',
    [T_ODF_SHAPES, CONF_ODF_PDF_DEEP],
    'presetShapePath maps a small set of OOXML-equivalent presets (ellipse, rectangle, rounded rectangle, arrow). Other presets fall back to the rectangle, and the interchange loss for 3D and extrusion properties is not recorded.',
  ),
  'odf.geom3d.viewerChecklist': upstreamFact(
    'partial',
    [ODP_FILE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'Clean-room checklist. Satisfied for 2D custom-shape painting; equations, 3D, and text areas are open items listed above.',
  ),

  // --- odf-indexes-toc-bib.json (Wave 5) ---
  'odf.index.indexBodyPrecedence': upstreamFact(
    'implemented',
    [ODT_FILE],
    'conformance-vector',
    [CONF_ODF_PDF_DEEP, T_CONFORMANCE, T_ODF_INDEX],
    'Index containers are flattened as block containers and text:index-body is displayed; every text:*-source is silenced (SILENT_BLOCKS). Vectors odf-index-body-rendered and odf-index-empty-no-regenerate pass.',
  ),
  'odf.index.tocSourceOutlineLevels': upstreamFact(
    'partial',
    [ODT_FILE],
    'unit-test',
    [T_ODF_INDEX],
    'Source outline-level and use-outline-level attributes are not read because entries are never regenerated.',
  ),
  'odf.index.entryTemplateTokens': upstreamFact(
    'partial',
    [ODT_FILE],
    'unit-test',
    [T_ODF_INDEX],
    'text:index-entry-* template tokens are regeneration metadata; the viewer shows the cached index-body paragraphs instead.',
  ),
  'odf.index.indexTitleAndProtection': upstreamFact(
    'partial',
    [ODT_FILE],
    'unit-test',
    [T_ODF_INDEX],
    'text:index-title is displayed as a block container. The protected attribute is not read.',
  ),
  'odf.index.alphabeticalIndexMarks': upstreamFact(
    'partial',
    [ODT_FILE],
    'unit-test',
    [T_ODF_INDEX],
    'text:alphabetical-index-mark inline elements are empty and fall through without output. They are not regeneration inputs in the static viewer.',
  ),
  'odf.index.tocAndUserIndexMarks': upstreamFact(
    'partial',
    [ODT_FILE],
    'unit-test',
    [T_ODF_INDEX],
    'Table-of-content and user-index mark elements are empty inline marks with no output; entries are not regenerated.',
  ),
  'odf.index.illustrationTableObjectIndexes': upstreamFact(
    'partial',
    [ODT_FILE],
    'unit-test',
    [T_ODF_INDEX],
    'Illustration, table, object and user indexes are displayed from their cached index-body. They are not regenerated.',
  ),
  'odf.index.bibliographyMarkAndTypes': upstreamFact(
    'partial',
    [ODT_FILE],
    'unit-test',
    [T_ODF_INDEX],
    'text:bibliography container is displayed from its cached body. text:bibliography-mark entries and bibliography types are not used to regenerate citations.',
  ),
  'odf.index.bibliographyConfiguration': upstreamFact(
    'partial',
    [ODT_FILE],
    'unit-test',
    [T_ODF_INDEX, T_WAVE18D_ODF],
    'The live ODT fixture records alphabetical and bibliography index sources (Wave 18D). Bibliography configuration elements beyond the source type are not modelled.',
  ),
  'odf.index.trackedFormatChangeRecord': upstreamFact(
    'partial',
    [ODT_FILE],
    'conformance-vector',
    [`${CONF}/revisions-comments.json`, T_CONFORMANCE],
    'Tracked-change records are parsed with change-start, change-end and tracked-changes (revisions-comments vectors). Format-change records have no dedicated vector.',
  ),
  'odf.index.spreadsheetTrackedTableChanges': upstreamFact(
    'unimplemented',
    [ODT_FILE],
    'conformance-vector',
    [CONF_ODF_PDF_DEEP, T_CONFORMANCE],
    'Tracked table-change records are not rendered in text documents. The spreadsheet tracked-change domain is excluded from ODV scope.',
  ),
  'odf.index.viewerChecklist': upstreamFact(
    'partial',
    [ODT_FILE],
    'conformance-vector',
    [CONF_ODF_PDF_DEEP, T_CONFORMANCE],
    'Clean-room checklist. Satisfied for displaying cached index-body content; regeneration and tracked table changes are open items listed above.',
  ),

  // --- pdf-acroform-calc-js.json (Wave 5) ---
  'pdf.acrojs.calculationOrderArray': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE, PDF_FORM_SAVE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'The /AcroForm /CO calculation order is not read. No calculation runs.',
  ),
  'pdf.acrojs.additionalActionsLifecycle': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'Field /AA actions (K, V, C, F) are not dispatched; the viewer does not execute JavaScript.',
  ),
  'pdf.acrojs.eventObjectSemantics': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'No event object (event.value, event.rc) exists because no script engine exists.',
  ),
  'pdf.acrojs.afSimpleCalculateOps': upstreamFact(
    'implemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    [...WAVE16_ODF_VERIFIERS, T_WAVE18C_PDF],
    'evaluatePdfSimpleCalc (pdf/interactive.ts) evaluates SUM, AVG (floored), PRD, MIN and MAX; the af-simple-sum, af-simple-avg-floor and af-simple-min-negative vectors pass through it; parseAfSimpleCalculate is asserted in Wave 18C.',
  ),
  'pdf.acrojs.afNumberAndPercentFormat': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'AFNumber_Format and AFPercent_Format are not applied; /V is displayed as stored.',
  ),
  'pdf.acrojs.afDateAndSpecialFormat': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'AFDate_FormatEx and AFSpecial_Format are not applied.',
  ),
  'pdf.acrojs.afRangeCheckValidation': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'AFRange_Validate is not executed. Viewer input is read-only.',
  ),
  'pdf.acrojs.documentLevelJsNameTree': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'The /Names /JavaScript tree is not read. No helper functions are loaded.',
  ),
  'pdf.acrojs.needAppearancesVsDynamicRegen': upstreamFact(
    'partial',
    [PDF_FORM_SAVE],
    'unit-test',
    [T_PDF_FORM_SAVE],
    'formSave.ts sets /NeedAppearances and regenerates /AP /N when a form is saved. Display after a calculation is not regenerated because no calculation runs.',
  ),
  'pdf.acrojs.xfaStaticVsDynamic': upstreamFact(
    'partial',
    [PDF_INTERACTIVE],
    'conformance-vector',
    [...WAVE16_ODF_VERIFIERS, T_WAVE18C_PDF],
    'parsePdf sets hasDynamicXfa and emits XFA_DYNAMIC_FORM for a dynamic XFA form (detectDynamicXfa, pdf/index.ts); the xfa-dynamic-stub vector runs through parsePdf. Static XFA rendering is not implemented.',
  ),
  'pdf.acrojs.xfaDeprecationInPdf20': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'Dynamic XFA is not identified, so no fallback notice is shown for dynamic XFA cover pages.',
  ),
  'pdf.acrojs.jsSandboxAndNetworkRestrictions': {
    ownerFiles: [PDF_INTERACTIVE],
    verificationKind: 'safe-ignore',
    verifiedBy: [T_PDF_CORE],
    implementationStatus: 'implemented',
    notes:
      'Safe by non-execution: ODV parses PDF JavaScript objects but has no script engine, so no embedded script runs and no network access is made from a document.',
  },
  'pdf.acrojs.fieldHierarchyAndDotNames': upstreamFact(
    'partial',
    [PDF_INTERACTIVE],
    'unit-test',
    [T_PDF_FORM_SAVE, T_PDF_CORE],
    'interactive.ts walks the /AcroForm /Fields hierarchy and inherits /Q from /Parent. Group-level script targeting does not apply without scripts.',
  ),
  'pdf.acrojs.viewerChecklist': upstreamFact(
    'partial',
    [PDF_INTERACTIVE, PDF_FORM_SAVE],
    'conformance-vector',
    WAVE16_ODF_VERIFIERS,
    'Clean-room checklist. Appearance preservation and sandbox safety are covered; calculation, formatting, and XFA detection are open items listed above.',
  ),

  // --- pdf-pades-crypto-3d-richmedia.json (Wave 5) ---
  'pdf.pades3d.byteRangeFullRevisionCoverage': upstreamFact(
    'partial',
    [`${CORE}/formats/pdf/specHelpers.ts`, PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_PDF_VERIFIERS,
    'isValidByteRange rejects non-zero starts and gaps, and requires the second range to end within the file (vectors pades-byterange-full-revision and pades-byterange-nonzero-start pass). Uncovered trailing data in an earlier revision is not checked.',
  ),
  'pdf.pades3d.incrementalShadowAttackVectors': upstreamFact(
    'partial',
    [PDF_SIGNATURES, PDF_XREF],
    'unit-test',
    [T_PDF_CMS, T_PDF_CORE],
    'The digest over ByteRange is verified and the document is displayed as parsed. No comparison of post-signature incremental updates against the signed revision exists (signatures.ts and interactive.ts have none), so a forged update can display without a warning.',
  ),
  'pdf.pades3d.docMdpPermissionLevels': upstreamFact(
    'implemented',
    [`${CORE}/formats/pdf/specHelpers.ts`, PDF_INTERACTIVE],
    'unit-test',
    [T_PDF_CMS, T_PDF_CORE],
    'docMdpAllows encodes P=1 (no changes), P=2 (fill form, sign) and P=3 (plus annotate). interactive.ts reads the /DocMDP P value from the certification signature.',
  ),
  'pdf.pades3d.fieldMdpLockActions': upstreamFact(
    'partial',
    [PDF_SIGNATURES, PDF_INTERACTIVE],
    'conformance-vector',
    [...WAVE16_PDF_VERIFIERS, T_WAVE18C_PDF],
    'isFieldLockedByMdp (interactive.ts) implements All, Include and Exclude, and applyFieldMdpLocks applies it to widgets after parsePdf. The fieldmdp-include-miss vector and the Wave 18C FieldMDP parse test pass. Signature validation of the locked fields is not performed.',
  ),
  'pdf.pades3d.dssAndVriSha1Key': upstreamFact(
    'partial',
    [PDF_SIGNATURES],
    'unit-test',
    [T_PDF_CMS, T_WAVE18C_PDF],
    'The /DSS /VRI keys are read and the SHA-1 VRI key is asserted against node crypto (Wave 18C). 3D and richmedia signature content is not covered.',
  ),
  'pdf.pades3d.docTimeStampSubFilter': upstreamFact(
    'partial',
    [PDF_SIGNATURES],
    'unit-test',
    [T_PDF_CMS, T_WAVE18C_PDF],
    'ETSI.RFC3161 DocTimeStamp signatures are marked (Wave 18C). Timestamp token validation is not performed.',
  ),
  'pdf.pades3d.cadesDetachedSubFilter': upstreamFact(
    'partial',
    [PDF_SIGNATURES, CMS_RS],
    'unit-test',
    [T_CMS_WASM, T_PDF_CMS],
    'CMS SignedData verification over ByteRange (wasm-crypto cms.rs) runs for detached signatures. The ESSCertIDv2 certificate binding is not checked.',
  ),
  'pdf.pades3d.signatureAppearanceLayers': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'unit-test',
    [T_PDF_CMS],
    'No n0 to n4 layer selection for signature widgets. The /AP stream is read but no trusted-UI rule decides which layer to show.',
  ),
  'pdf.pades3d.threeDAnnotationAndStreams': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_PDF_VERIFIERS,
    'No /Subtype /3D annotation or U3D/PRC stream handling. The 2D /AP poster is not selected specifically.',
  ),
  'pdf.pades3d.threeDViewsAndProjection': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_PDF_VERIFIERS,
    'No /3DV, /3DViews, /C2W or projection handling.',
  ),
  'pdf.pades3d.threeDActivationLifecycle': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_PDF_VERIFIERS,
    'No /3DA activation dictionary handling.',
  ),
  'pdf.pades3d.richMediaPdf20Annotation': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_PDF_VERIFIERS,
    'No /Subtype /RichMedia annotation handling. Embedded assets are not exposed.',
  ),
  'pdf.pades3d.legacyScreenAndRenditions': upstreamFact(
    'unimplemented',
    [PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_PDF_VERIFIERS,
    'No /Subtype /Screen annotation or /Rendition /MR handling.',
  ),
  'pdf.pades3d.viewerChecklist': upstreamFact(
    'partial',
    [PDF_SIGNATURES, PDF_INTERACTIVE],
    'conformance-vector',
    WAVE16_PDF_VERIFIERS,
    'Clean-room checklist. Byte-range framing, DocMDP levels and CMS digest verification are implemented; incremental-update comparison, FieldMDP, 3D, and RichMedia are open items listed above.',
  ),
};

/** Explicit rows for every fact added in upstream b5fccff (59 facts across 4 sets). */
const UPSTREAM_B5FCCFF_FACT_OVERRIDES: Readonly<Record<string, FactCoverageSpec>> = {
  // --- dml-preset-guides-effects.json (Wave 2) ---
  'dml.guide.arithmeticOperators': upstreamFact(
    'partial',
    DML_PRESET_OWNERS,
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'evalDmlGuide (dmlGuides.ts) evaluates */, +-, +/, ?:, pin, abs, min, max and val. guide-muldiv, guide-addsub, guide-adddiv, guide-ifelse-pos, guide-pin-clamp-high and guide-abs-neg pass. evalDmlGuide now runs for a:custGeom/a:gdLst formulas (pptx/shapes.ts buildCustGeomGuideEnv), but preset geometry still applies only literal val overrides.',
  ),
  'dml.guide.trigAndVectorOperators': upstreamFact(
    'implemented',
    DML_PRESET_OWNERS,
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'evalDmlGuide (dmlGuides.ts) evaluates sin, cos, tan, at2, cat2, sat2, mod, sqrt and pin. dml-guides-effects.json vectors pass through real code; T_WAVE18E_ANIM asserts the pin, trig, mod and tan results (Wave 18E).',
  ),
  'dml.guide.builtInBoxVars': upstreamFact(
    'partial',
    DML_PRESET_OWNERS,
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'dmlBuiltinGuides (dmlGuides.ts) resolves l, t, r, b, w, h, hc, vc, wd2, hd2, ss and ls; builtin-ss passes. dmlBuiltinGuides feeds the live a:custGeom/a:gdLst path (pptx/shapes.ts buildCustGeomGuideEnv). The fractional shorthands wd3 to wd32, hd3 to hd10 and ssd2 to ssd32 are not resolved, and preset geometry does not call it.',
  ),
  'dml.guide.builtInAngleVars': upstreamFact(
    'implemented',
    DML_PRESET_OWNERS,
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'dmlBuiltinGuides resolves cd2, cd4, cd8, 3cd4, 3cd8, 5cd8 and 7cd8 at 60000 units per degree and feeds the live a:custGeom/a:gdLst path via pptx/shapes.ts buildCustGeomGuideEnv; builtin-cd4 passes.',
  ),
  'dml.guide.avLstOverrideAndPinning': upstreamFact(
    'partial',
    DML_PRESET_OWNERS,
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'adjustValue (shapes.ts) applies literal `val N` a:avLst overrides only; the pin(lo, adj, hi) clamp and guide-list replacement are missing. No vector covers it.',
  ),
  'dml.guide.inscribedTextRect': upstreamFact(
    'implemented',
    DML_PRESET_OWNERS,
    'conformance-vector',
    [...DML_GUIDE_VERIFIERS, T_WAVE18E_ANIM],
    'The a:rect inscribed text box is resolved from the guide environment (dmlGuides.ts). Wave 18E asserts the a:rect inscribed text rectangle from a guide env.',
  ),
  'dml.guide.arcToParameterization': upstreamFact(
    'partial',
    DML_PRESET_OWNERS,
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'presetGeomToPath arcTo converts wR/hR/stAng/swAng from the pen position to an SVG arc; guide-name radii (e.g. wd2) are not resolved. No vector covers it.',
  ),
  'dml.guide.pathFillLuminanceModes': upstreamFact(
    'unimplemented',
    DML_PRESET_OWNERS,
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'a:path/@fill none/lighten/lightenLess/darken/darkenLess modes are not read by presetGeomToPath. No vector covers it.',
  ),
  'dml.effect.outerInnerShadow': upstreamFact(
    'partial',
    DML_PRESET_OWNERS,
    'unit-test',
    [T_R30_DML, ...DML_GUIDE_VERIFIERS],
    'parseEffectLst maps outerShdw/innerShdw to CSS drop-shadow() using dist, dir, blurRad and colour; sx/sy, kx/ky, algn and rotWithShape are ignored and inner shadows are approximated with inset.',
  ),
  'dml.effect.glowAndSoftEdge': upstreamFact(
    'partial',
    DML_PRESET_OWNERS,
    'unit-test',
    [T_R30_DML, ...DML_GUIDE_VERIFIERS],
    'glow is approximated as a colour drop-shadow halo and softEdge as a blur drop-shadow, not a true glow fill or alpha feather.',
  ),
  'dml.effect.reflection': upstreamFact(
    'unimplemented',
    DML_PRESET_OWNERS,
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'a:reflection is not parsed; no reflected copy is rendered.',
  ),
  'dml.effect.blipAlphaAndLum': upstreamFact(
    'partial',
    [`${DOCX}/drawing.ts`, ...DML_PRESET_OWNERS],
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'clampAlphaModFixAmt (dmlGuides.ts) clamps a:alphaModFix/@amt to 0..100000 (alpha-mod-fix-clamp passes) and feeds live blip readers via blipAlphaModFixOpacity (docx/drawing.ts and pptx/shapes.ts). a:lum and a:grayscl remain unimplemented.',
  ),
  'dml.effect.blipDuotoneBiLevelClrChange': upstreamFact(
    'partial',
    [`${DOCX}/drawing.ts`, ...DML_PRESET_OWNERS],
    'conformance-vector',
    [...DML_GUIDE_VERIFIERS, T_WAVE18E_ANIM],
    'a:biLevel is emitted as an SVG blip filter (drawing.ts / effects) and asserted by Wave 18E. a:duotone and a:clrChange recolouring have no assertion and remain unimplemented.',
  ),
  'dml.effect.effectDagVsEffectLst': upstreamFact(
    'partial',
    DML_PRESET_OWNERS,
    'unit-test',
    [T_R30_DML, ...DML_GUIDE_VERIFIERS],
    'The flat a:effectLst is read (outerShdw, innerShdw, glow, softEdge); a:effectDag with a:cont/a:blend graphs is not read.',
  ),
  'dml.guidesEffects.viewer': upstreamFact(
    'partial',
    DML_PRESET_OWNERS,
    'conformance-vector',
    DML_GUIDE_VERIFIERS,
    'Checklist roll-up: arcTo and effectLst are partial. Guide evaluation and the built-in table run for a:custGeom/a:gdLst only (pptx/shapes.ts buildCustGeomGuideEnv); preset geometry does not call them. a:rect text rects, path fill modes, blip effects and effectDag are unimplemented (Waves 9-10).',
  ),
  // --- dml-smartart-diagrams.json (Wave 2; SmartArt layout is Wave 9B) ---
  'dgm.packaging.fourPartsAndRelIds': upstreamFact(
    'partial',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART, T_SMARTART_GUIDES],
    'The dgm:relIds/@r:dm data part and its dsp drawing part are loaded (loadSmartArtPartsFromGraphicData in smartArt.ts). layoutDef, styleDef and colorsDef are not read.',
  ),
  'dgm.packaging.dspDrawingFallback': upstreamFact(
    'implemented',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART, T_SMARTART_GUIDES],
    'loadSmartArtPartsFromGraphicData follows the data model dsp:dataModelExt relId to the diagrams drawing part, and parseSmartArtDiagram prefers a non-empty dsp:drawing over laying out the data model. docx/drawing.ts and pptx/shapes.ts both call it. smartart-prefers-dsp passes and smartart-and-guides.test.ts covers the dsp preference.',
  ),
  'dgm.dataModel.ptTypes': upstreamFact(
    'implemented',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART, T_SMARTART_GUIDES],
    'isSemanticSmartArtPtType (smartArt.ts) classifies pt/@type with node as the default: doc, node and asst are semantic, while pres, parTrans and sibTrans are not, and only semantic points contribute text. smartart-node-semantic and smartart-pres-not-semantic pass. modelId linkage is not used.',
  ),
  'dgm.dataModel.cxnTypesAndOrder': upstreamFact(
    'partial',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART, T_WAVE18E_ANIM],
    'smartArt.ts orders siblings by dgm:cxn srcOrd, and Wave 18E asserts that order. Connection types beyond parOf (presOf, presParOf, sibTrans) are not modelled.',
  ),
  'dgm.dataModel.textAndPrSet': upstreamFact(
    'partial',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART],
    'dgm:t paragraph text, runs, fields and line breaks are extracted; bodyPr, lstStyle and prSet are ignored.',
  ),
  'dgm.dataModel.bgAndWhole': upstreamFact(
    'unimplemented',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART],
    'dgm:bg and dgm:whole formatting are not applied. Wave 9B.',
  ),
  'dgm.layout.nodesAndAlgorithms': upstreamFact(
    'unimplemented',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART],
    'layoutDef is not read and no layout algorithm runs. Wave 9B.',
  ),
  'dgm.layout.forEachAndChoose': upstreamFact(
    'unimplemented',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART],
    'dgm:forEach, dgm:choose, dgm:if and dgm:else are not evaluated. Wave 9B.',
  ),
  'dgm.layout.constraintsAndRules': upstreamFact(
    'unimplemented',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART],
    'dgm:constrLst and dgm:ruleLst are not solved. Wave 9B.',
  ),
  'dgm.colors.styleLblAndCycle': upstreamFact(
    'partial',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART, T_WAVE18E_ANIM],
    'dgm:colors clrData cycling is applied (Wave 18E asserts cycle tints). styleLbl resolution is not read.',
  ),
  'dgm.quickStyle.styleLbl': upstreamFact(
    'unimplemented',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART],
    'styleDef (quick style labels, scene3d, sp3d) is not read. Wave 9B.',
  ),
  'dgm.dsp.modelIdLinkage': upstreamFact(
    'unimplemented',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART],
    'dsp:sp modelId linkage to dgm:pt is not used because the drawing part is not read. Wave 9B.',
  ),
  'dgm.viewer.fallbackHierarchy': upstreamFact(
    'partial',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART, T_SMARTART_GUIDES],
    'SmartArt renders the dsp drawing when present and otherwise lays out semantic dgm:pt text. The doc and parOf hierarchy is not used to order nodes.',
  ),
  'dgm.viewer.checklist': upstreamFact(
    'partial',
    SMARTART_OWNERS,
    'unit-test',
    [T_SMARTART, T_SMARTART_GUIDES],
    'Checklist roll-up: the dsp drawing fallback and the semantic point filter are implemented. layoutDef, colorsDef, styleDef, cxn ordering and modelId linkage are unimplemented (Wave 9B).',
  ),
  // --- wml-modern-extensions-subparts.json (Wave 4) ---
  'wml.modern.commentsExtendedThreading': upstreamFact(
    'implemented',
    [`${DOCX}/index.ts`],
    'conformance-vector',
    [...WML_MODERN_VERIFIERS, T_COMMENTS_EXTENDED],
    'docx/index.ts links w15:commentEx to comments by w14:paraId, applies paraIdParent threading with a cycle guard, and reads w15:done. Covered by the comment-done vectors and docx-comments-extended.test.ts.',
  ),
  'wml.modern.commentsIdsAndExtensible': upstreamFact(
    'partial',
    [`${DOCX}/index.ts`],
    'conformance-vector',
    [...WML_MODERN_VERIFIERS, T_WAVE18B_DOCX],
    'word/commentsIds.xml (w16cid durableId) is attached to comments, and commentsExtended threads are resolved (Wave 18B). word/commentsExtensible.xml (w16cex) is not read.',
  ),
  'wml.modern.peoplePartAndAuthors': upstreamFact(
    'implemented',
    [`${DOCX}/index.ts`],
    'conformance-vector',
    [...WML_MODERN_VERIFIERS, T_WAVE18B_DOCX],
    'word/people.xml is parsed and author presence attached to comments (Wave 18B live commentsExtended / commentsIds / people test).',
  ),
  'wml.modern.customXmlPartsAndItemProps': upstreamFact(
    'partial',
    [`${DOCX}/index.ts`],
    'conformance-vector',
    [...WML_MODERN_VERIFIERS, T_WAVE18B_DOCX],
    'Bound w:sdt content is filled from customXml item xpath, and placeholder SDTs are replaced (Wave 18B dataBinding tests). Item property parts beyond the xpath binding are not read.',
  ),
  'wml.modern.dataBindingXpathAndGuid': upstreamFact(
    'implemented',
    [`${DOCX}/body.ts`, `${DOCX}/modern.ts`],
    'conformance-vector',
    [...WML_MODERN_VERIFIERS, T_WAVE18B_DOCX],
    'storeItemGuidsMatch drives customXml datastore matching; applyCustomXmlDataBindings resolves w:xpath against item parts (Wave 18B).',
  ),
  'wml.modern.glossaryDocumentPart': upstreamFact(
    'unimplemented',
    [`${DOCX}/index.ts`],
    'conformance-vector',
    WML_MODERN_VERIFIERS,
    'word/glossary/document.xml (docParts, AutoText building blocks) is not parsed.',
  ),
  'wml.modern.mailMergeSettingsAndFields': upstreamFact(
    'unimplemented',
    [`${DOCX}/fields.ts`],
    'conformance-vector',
    WML_MODERN_VERIFIERS,
    'settings.xml w:mailMerge is not read and MERGEFIELD/NEXT/SKIPIF semantics are not applied; field results are shown as cached.',
  ),
  'wml.modern.trackedFormattingPrecedence': upstreamFact(
    'implemented',
    [`${DOCX}/styles.ts`, `${DOCX}/modern.ts`, `${DOCX}/index.ts`],
    'conformance-vector',
    [...WML_MODERN_VERIFIERS, T_WAVE18B_DOCX],
    'revisionView=original applies nested w:rPrChange/w:pPrChange snapshots via resolveTrackedFormatValue in styles.ts (Wave 18B live revision tests).',
  ),
  'wml.modern.trackedTableRevisions': upstreamFact(
    'unimplemented',
    [`${DOCX}/table.ts`],
    'conformance-vector',
    WML_MODERN_VERIFIERS,
    'tblPrChange, tblGridChange, trPrChange, tcPrChange, trPr ins/del and cellIns/cellDel/cellMerge revisions are not read.',
  ),
  'wml.modern.w14TextEffects': upstreamFact(
    'unimplemented',
    [`${DOCX}/run.ts`],
    'conformance-vector',
    WML_MODERN_VERIFIERS,
    'w14:textFill, textOutline, shadow, reflection, glow, scene3d and props3d on runs are not read.',
  ),
  'wml.modern.w14OpenTypeFeatures': upstreamFact(
    'unimplemented',
    [`${DOCX}/run.ts`],
    'conformance-vector',
    WML_MODERN_VERIFIERS,
    'w14:ligatures, numForm, numSpacing, stylisticSets and cntxtAlts on runs are not read.',
  ),
  'wml.modern.w15CollapsedHeadings': upstreamFact(
    'unimplemented',
    [`${DOCX}/paragraph.ts`],
    'conformance-vector',
    WML_MODERN_VERIFIERS,
    'w15:collapsed on paragraphs is not read; headings do not collapse.',
  ),
  'wml.modern.w14ParaIdAndTextId': upstreamFact(
    'partial',
    [`${DOCX}/paragraph.ts`, `${DOCX}/modern.ts`, `${DOCX}/comments.ts`],
    'conformance-vector',
    [...WML_MODERN_VERIFIERS, T_COMMENTS_EXTENDED, 'packages/core/tests/wave-scope-20-24-25.test.ts'],
    'Paragraph and comment parsers call isValidW14ParaId before emitting w14:paraId (invalid ids are dropped). w14:textId is not read.',
  ),
  'wml.modern.mcAlternateContentInWord': upstreamFact(
    'implemented',
    [`${CORE}/formats/ooxml/mce.ts`],
    'unit-test',
    [T_R30_SECURITY, `${CONF}/markup-compat.json`, T_CONFORMANCE],
    'mce.ts selects the first mc:Choice whose Requires is understood, otherwise mc:Fallback, and honours mc:Ignorable.',
  ),
  'wml.modern.viewerChecklist': upstreamFact(
    'partial',
    [`${DOCX}/index.ts`, `${DOCX}/paragraph.ts`, `${DOCX}/body.ts`, `${DOCX}/styles.ts`],
    'conformance-vector',
    [...WML_MODERN_VERIFIERS, T_WAVE18B_DOCX, 'packages/core/tests/wave-scope-20-24-25.test.ts'],
    'Checklist roll-up: comment threading, AlternateContent, customXml dataBinding, tracked original view, and validated w14:paraId are wired. w14:textId and glossary/mail-merge parts remain unimplemented.',
  ),
};

/** Explicit rows for every fact added in upstream 26d57b7 (36 facts in 3 new sets) plus the one Wave D addition to wml-paragraph-layout. */
const UPSTREAM_26D57B7_FACT_OVERRIDES: Readonly<Record<string, FactCoverageSpec>> = {
  // --- ole2-cfb-embedded-objects.json (Wave F) ---
  'ole2.cfb.headerMagicAndSectorVersions': upstreamFact(
    'implemented',
    [CFB_ARCHIVE, CFB_DECRYPT],
    'unit-test',
    [T_WAVE18F_CFB, T_DECRYPT_PLAYBACK],
    'archive/cfb.ts checks the 8-byte MS-CFB magic and reads v3 (512-byte) and v4 (4096-byte) sectors (Wave 18F tests).',
  ),
  'ole2.cfb.fatDifatChainsAndSentinels': upstreamFact(
    'partial',
    [CFB_ARCHIVE, CFB_DECRYPT],
    'unit-test',
    [T_WAVE18F_CFB, T_DECRYPT_PLAYBACK],
    'archive/cfb.ts follows DIFAT spillover sectors and treats ENDOFCHAIN, FREESECT, FATSECT and DIFSECT as terminators. decrypt.ts reads only the 109 DIFAT entries in the header and does not follow spillover.',
  ),
  'ole2.cfb.miniStreamAndCutoff': upstreamFact(
    'implemented',
    [CFB_DECRYPT, CFB_ARCHIVE],
    'unit-test',
    [T_WAVE18F_CFB, T_DECRYPT_PLAYBACK],
    'decrypt.ts readStreamData reads streams below the header mini-stream cutoff through the mini FAT and mini stream (encrypted containers). archive/cfb.ts reads mini and regular streams for v3 and v4 containers.',
  ),
  'ole2.cfb.directoryEntryRedBlackTree': upstreamFact(
    'partial',
    [CFB_ARCHIVE, CFB_DECRYPT, `${DOCX}/drawing.ts`],
    'unit-test',
    [T_WAVE18F_CFB, T_DECRYPT_PLAYBACK, 'packages/core/tests/wave-scope-20-24-25.test.ts'],
    'decrypt.ts visits every directory entry, so stream lookup does not depend on sibling order. archive/cfb.ts bounds red-black links and reads CLSIDs; inspectOleEmbedPackage uses known CLSIDs and stream names on the parse path.',
  ),
  'ole2.cfb.ooxmlOleObjAndPreviewImage': upstreamFact(
    'implemented',
    [`${DOCX}/drawing.ts`, `${PPTX}/index.ts`, CFB_ARCHIVE],
    'unit-test',
    [T_SMARTART, 'packages/core/tests/wave-scope-20-24-25.test.ts'],
    'DOCX w:object and PPTX p:oleObj resolve preview images; embeddings/oleObjectN.bin is inspected through archive/cfb.ts for Ole10Native metadata.',
  ),
  'ole2.cfb.odfDrawObjectOleReplacement': upstreamFact(
    'partial',
    [ODT_FILE],
    'conformance-vector',
    [CONF_DRAWINGS, T_CONFORMANCE],
    'parseFrame paints the draw:image replacement that sits beside a draw:object-ole. The object itself is not rendered and is reported as UNSUPPORTED_DRAWING (odt.ts). No vector covers object-ole frames specifically.',
  ),
  'ole2.cfb.ole10NativeAttachmentWrapper': upstreamFact(
    'implemented',
    [CFB_ARCHIVE, `${DOCX}/drawing.ts`],
    'unit-test',
    [T_WAVE18F_CFB, 'packages/core/tests/wave-scope-20-24-25.test.ts'],
    'parseOle10NativeInfo unwraps embedded short file names from \\u0001Ole10Native; inspectOleEmbedPackage surfaces them on the DOCX/PPTX parse path.',
  ),
  'ole2.cfb.equationNativeMtefLegacy': upstreamFact(
    'partial',
    [`${DOCX}/drawing.ts`, CFB_ARCHIVE],
    'unit-test',
    [T_SMARTART, T_WAVE18F_CFB],
    'An Equation.3 w:object shows its paired WMF/EMF preview through parseOleObject. MTEF records in the Equation Native stream are not decoded or converted to OMML.',
  ),
  'ole2.cfb.embeddedLegacyOfficeStreams': upstreamFact(
    'implemented',
    [CFB_ARCHIVE, `${DOCX}/index.ts`],
    'unit-test',
    [T_WAVE18F_CFB],
    'Equation Native, CompObj, Ole10Native and the other legacy Office streams are read from the CFB directory (Wave 18F tests).',
  ),
  'ole2.cfb.chainCycleAndBoundsIntegrity': upstreamFact(
    'implemented',
    [CFB_DECRYPT, CFB_ARCHIVE],
    'unit-test',
    [T_WAVE18F_CFB],
    'decrypt.ts readChain caps chain length from the stream size, and an out-of-range mini-stream read throws ENCRYPTED_DOCUMENT. archive/cfb.ts keeps visited sets and physical sector caps on DIFAT, FAT, MiniFAT and directory chains, covered by its hostile-input test.',
  ),
  'ole2.cfb.activeOleSecurityHazards': upstreamFact(
    'implemented',
    [`${DOCX}/drawing.ts`, ODT_FILE, CFB_ARCHIVE],
    'unit-test',
    [T_SMARTART, T_WAVE18F_CFB],
    'The viewer never activates OLE servers or COM and never fetches link monikers: parseOleObject rejects External relationships, ODF object frames are not rendered, and archive/cfb.ts executes nothing (no macros or ActiveX).',
  ),
  'ole2.cfb.viewerChecklist': upstreamFact(
    'partial',
    [CFB_ARCHIVE, CFB_DECRYPT, `${DOCX}/drawing.ts`, `${PPTX}/index.ts`, ODT_FILE],
    'unit-test',
    [T_WAVE18F_CFB, T_SMARTART, 'packages/core/tests/wave-scope-20-24-25.test.ts'],
    'Static preview only, bounded sector handling and no activation are in place; CFB inspection is wired for DOCX/PPTX OLE parts. MTEF decode and decrypt.ts DIFAT spillover remain open.',
  ),

  // --- pdf-a4-ua2-x-profiles.json (Wave F) ---
  'pdf.profile2.pdfa4Pdf20Baseline': upstreamFact(
    'partial',
    [PDF_PROFILE_INDEX],
    'unit-test',
    [T_WAVE18C_PDF],
    'readPdfProfiles reads pdfaid:part and pdfaid:conformance from XMP and reports PDF/A-4 (asserted for a PDF/A-4f fixture). pdfaid:rev is not checked.',
  ),
  'pdf.profile2.pdfa4eAndPdfa4fLevels': upstreamFact(
    'partial',
    [PDF_PROFILE_INDEX],
    'unit-test',
    [T_WAVE18C_PDF],
    'The PDF/A-4f level is reported from pdfaid:conformance. No archival judgement is made of /AF attachments, RichMedia or 3D annotations.',
  ),
  'pdf.profile2.pdfa4JsBanAndFormAppearances': upstreamFact(
    'partial',
    [`${CORE}/formats/pdf/specHelpers.ts`, PDF_INTERACTIVE],
    'conformance-vector',
    [`${CONF}/pdf-archival-and-forms.json`, T_CONFORMANCE, T_FACTS_CORPUS_PARITY],
    'Widget /AP streams are painted without running form scripts (d26 corpus test). No PDF/A-4 JavaScript ban is checked.',
  ),
  'pdf.profile2.pdfua2StructTreeAndPdf20Ns': upstreamFact(
    'partial',
    [PDF_INTERACTIVE],
    'unit-test',
    [T_PDF_A11Y_SPEC],
    'StructTreeRoot and the PDF 1.7 RoleMap are read (interactive.ts readStructTree). /NS and /RoleMapNS namespaces are not read.',
  ),
  'pdf.profile2.pdfua2TitleDisplayAndLang': upstreamFact(
    'partial',
    [PDF_METADATA],
    'unit-test',
    [T_FACTS_CORPUS_PARITY],
    'The document title and catalog /Lang are read (metadata.ts) and the d25 archival fixture asserts both. /DisplayDocTitle is not read.',
  ),
  'pdf.profile2.pdfua2DeprecatedPdf17Types': upstreamFact(
    'partial',
    [PDF_A11Y_LAYOUT],
    'unit-test',
    [T_PDF_A11Y_SPEC],
    'pdf-a11y recognizes the PDF 1.7 Note structure type. FENote is not mapped, and TOC, TOCI and Artifact placement is not enforced.',
  ),
  'pdf.profile2.pdfua2MathMlAndAssociatedFiles': upstreamFact(
    'partial',
    [PDF_A11Y_MATH],
    'unit-test',
    [T_PDF_A11Y_SPEC],
    'pdf-a11y/math.ts builds MathML for tagged formulas. /AF associated files are not read.',
  ),
  'pdf.profile2.pdfx4TransparencyLayersAndBoxes': upstreamFact(
    'partial',
    [`${CORE}/formats/pdf/specHelpers.ts`],
    'unit-test',
    [T_ROUND51],
    'hasPdfXBoxConflict rejects a page that declares both TrimBox and ArtBox, and OCG visibility is evaluated. Transparency-group compositing beyond that is not fully implemented.',
  ),
  'pdf.profile2.pdfx6Pdf20PageIntentsAndBpc': upstreamFact(
    'partial',
    [PDF_PROFILE_INDEX],
    'unit-test',
    [T_WAVE18C_PDF],
    'PDF/A-4, PDF/UA-2 and PDF/X profiles are read from XMP and OutputIntents (Wave 18C pdfProfiles). Page-level intent and BPC checks are not performed.',
  ),
  'pdf.profile2.outputIntentsIccEmbedding': upstreamFact(
    'partial',
    [PDF_PROFILE_INDEX],
    'unit-test',
    [T_WAVE18C_PDF],
    'OutputIntents are read from the catalog (Wave 18C pdfProfiles). ICC profile embedding is not validated.',
  ),
  'pdf.profile2.combinedPdf20Profiles': upstreamFact(
    'partial',
    [PDF_PROFILE_INDEX],
    'unit-test',
    [T_WAVE18C_PDF],
    'pdfA, pdfUA and pdfX are reported together in pdfProfiles. Only the first GTS_PDFX output intent is considered, so parallel OutputIntents dictionaries are not handled.',
  ),
  'pdf.profile2.viewerChecklist': upstreamFact(
    'partial',
    [PDF_PROFILE_INDEX, PDF_INTERACTIVE, PDF_A11Y_LAYOUT],
    'unit-test',
    [T_WAVE18C_PDF, T_PDF_A11Y_SPEC],
    'Clean-room checklist. Profile identification from XMP and catalog intents, title and language, and static widget painting are in place. pdfaid:rev, page-level intents, ICC use, /NS namespaces and /AF are open items listed above.',
  ),

  // --- pml-odp-animations-timing.json (Wave F) ---
  'anim.timing.rootAndTimeContainers': upstreamFact(
    'partial',
    [PML_INDEX],
    'unit-test',
    [T_DECRYPT_PLAYBACK, T_WAVE18E_ANIM],
    'Every p:par under p:timing is walked for click targets. tmRoot, mainSeq and interactive sequences are not modelled as containers, and concurrency is not evaluated.',
  ),
  'anim.timing.cTnNodeTypes': upstreamFact(
    'partial',
    [PML_INDEX],
    'conformance-vector',
    [CONF_ANIMATIONS, T_CONFORMANCE],
    'clickEffect, withEffect and afterEffect map to click, withPrevious and afterPrevious (the clickEffect probe passes). Other node types are not interpreted.',
  ),
  'anim.timing.triggerConditions': upstreamFact(
    'partial',
    [PML_INDEX],
    'unit-test',
    [T_DECRYPT_PLAYBACK],
    'An onClick start condition marks a click step. Timed delays and endCondLst are not modelled.',
  ),
  'anim.timing.setVisibilityToggle': upstreamFact(
    'partial',
    [PML_INDEX],
    'conformance-vector',
    [CONF_ANIMATIONS, T_CONFORMANCE, T_WAVE18E_ANIM],
    'staticInitialFrameVisible and staticFinalFrameVisible derive entrance and exit visibility (ooxml/animations.ts); the entrance and exit vectors pass. p:set visibility toggles during playback are not modelled.',
  ),
  'anim.timing.interpolatedAndMotionBehaviors': upstreamFact(
    'unimplemented',
    [PML_INDEX],
    'unit-test',
    [T_DECRYPT_PLAYBACK],
    'p:anim, p:animClr, p:animScale, p:animRot and p:animMotion are not read.',
  ),
  'anim.timing.animEffectFilter': upstreamFact(
    'partial',
    [PML_INDEX],
    'unit-test',
    [T_DECRYPT_PLAYBACK],
    'The animEffect filter or transition name is kept as the step effect. The in and out direction is not interpreted.',
  ),
  'anim.timing.paragraphBuildList': upstreamFact(
    'unimplemented',
    [PML_INDEX],
    'unit-test',
    [T_DECRYPT_PLAYBACK],
    'p:bldLst and p:bldP are not read, so paragraph-by-paragraph builds are not revealed step by step.',
  ),
  'anim.timing.odpSmilContainersAndNodeType': upstreamFact(
    'partial',
    [ODP_FILE],
    'unit-test',
    [T_DECRYPT_PLAYBACK],
    'anim:par elements with presentation:node-type on-click produce click steps (odp.ts parseOdpAnimationSteps). anim:seq and anim:iterate containers are not modelled.',
  ),
  'anim.timing.odpSmilLeafBehaviors': upstreamFact(
    'partial',
    [ODP_FILE],
    'unit-test',
    [T_DECRYPT_PLAYBACK, T_WAVE18E_ANIM],
    'parseOdpAnimBuildSteps reads on-click targets (Wave 18E). Interpolated and motion SMIL leaf behaviours are not modelled.',
  ),
  'anim.timing.repeatAndAutoReverse': upstreamFact(
    'implemented',
    [PML_INDEX, ODP_FILE],
    'conformance-vector',
    [CONF_ANIMATIONS, T_CONFORMANCE, T_WAVE18E_ANIM],
    'animationTotalDurationMs (ooxml/animations.ts) doubles the cycle for autoRev and multiplies by repeatCount. The autorev-doubles-cycle-total and no-autorev-total vectors pass; Wave 18E asserts both.',
  ),
  'anim.timing.staticFinalFrameVisibility': upstreamFact(
    'implemented',
    [PML_INDEX, ODP_FILE],
    'conformance-vector',
    [CONF_ANIMATIONS, T_CONFORMANCE],
    'Static rendering never hides an element for an animation (animationSteps are metadata only), so the final frame is complete. The exit and entrance final-frame vectors remain explicit gaps because the visibility timeline is not modelled.',
  ),
  'anim.timing.viewerChecklist': upstreamFact(
    'partial',
    [PML_INDEX, ODP_FILE],
    'conformance-vector',
    [CONF_ANIMATIONS, T_CONFORMANCE],
    'Clean-room checklist. Click-step extraction and static final-frame output are in place. Visibility timelines, build lists, motion behaviours, repeat and autoRev timing and SMIL leaf effects are open items listed above.',
  ),

  // --- wml-paragraph-layout.json (Wave D addition) ---
  'wml.pPr.spacing.autospacing': upstreamFact(
    'partial',
    [`${DOCX}/styles.ts`],
    'unit-test',
    [T_DOCX_ECMA_R2],
    'beforeAutospacing and afterAutospacing override explicit before and after (styles.ts), and the automatic value is approximated as 14 pt. beforeLines and afterLines are not read.',
  ),
};

/** Explicit partial rows for Wave 31 iWork facts whose set default is `implemented`. */
const WAVE31_IWORK_FACT_OVERRIDES: Readonly<Record<string, FactCoverageSpec>> = {
  'iwork.iwa.encryptionIndicators': upstreamFact(
    'partial',
    [IWORK_CONTAINER, IWORK_SNAPPY],
    'conformance-vector',
    IWORK_IWA_VERIFIERS,
    'inspectIworkArchive detects .iwph/IwEncrypt markers and ciphertext that breaks Snappy framing, but password decryption and unlock are not implemented.',
  ),
  'iwork.iwa.viewerChecklist': upstreamFact(
    'partial',
    [IWORK_CONTAINER, IWORK_SNAPPY, IWORK_PROTO],
    'conformance-vector',
    IWORK_IWA_VERIFIERS,
    'Roll-up of container/IWA facts; encrypted-document unlock remains partial.',
  ),
  'iwork.tsd.shadowAndReflection': upstreamFact(
    'partial',
    [IWORK_TSD],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'TSD fill/stroke/geometry archives decode cleanly; shadow and reflection archives are not emitted in the static HTML viewer.',
  ),
  'iwork.tsd.commentAndAnnotationStorage': upstreamFact(
    'partial',
    [IWORK_TSD, IWORK_CONTAINER],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'Comment linkage fields are preserved on the graph; full annotation chrome and threaded review UI are not rendered.',
  ),
  'iwork.tsd.viewerChecklist': upstreamFact(
    'partial',
    [IWORK_TSD, IWORK_PROTO],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'Roll-up of shared TSD/TSS coverage; shadows, reflections, and annotation UI remain partial.',
  ),
  'iwork.pages.dropCapsAndRuby': upstreamFact(
    'partial',
    [IWORK_TSD, IWORK_CONTAINER],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'TSWP_STORAGE and style tables are parsed; TSWP_DROP_CAP_STYLE and East Asian ruby positioning are not painted.',
  ),
  'iwork.pages.viewerChecklist': upstreamFact(
    'partial',
    [IWORK_CONTAINER, IWORK_TSD],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'Roll-up of Pages TSWP facts; drop caps and ruby remain partial.',
  ),
  'iwork.keynote.slideTransitions': upstreamFact(
    'partial',
    [IWORK_CONTAINER, IWORK_TSD],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'Static KN slide content renders; transition timelines and playback are not simulated in the read-only viewer.',
  ),
  'iwork.keynote.magicMoveMatching': upstreamFact(
    'partial',
    [IWORK_CONTAINER, IWORK_TSD],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'Slide graph and drawable archives decode; Magic Move object matching and morph interpolation are not animated.',
  ),
  'iwork.keynote.buildAndBuildChunkAnimations': upstreamFact(
    'partial',
    [IWORK_CONTAINER, IWORK_TSD],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'Build and build-chunk archives are stored on the graph; step-based animation timelines are not played back.',
  ),
  'iwork.keynote.embeddedAudioVideoAndSoundtrack': upstreamFact(
    'partial',
    [IWORK_CONTAINER],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'Embedded media bytes are registered on the archive; soundtrack and A/V playback controls are not wired in the viewer.',
  ),
  'iwork.keynote.viewerChecklist': upstreamFact(
    'partial',
    [IWORK_CONTAINER, IWORK_TSD],
    'unit-test',
    IWORK_APP_VERIFIERS,
    'Roll-up of Keynote KN facts; transitions, Magic Move, build animations, and soundtrack playback remain partial.',
  ),
  'iwork.legacy09.legacyEncryptionFormat': upstreamFact(
    'partial',
    [IWORK_CONTAINER],
    'unit-test',
    IWORK_APP_VERIFIERS,
    "Legacy sf:encrypted / empty index.xml cases are classified as encrypted; password unlock for the '09 XML format is not implemented.",
  ),
  'iwork.legacy09.viewerChecklist': upstreamFact(
    'partial',
    [IWORK_CONTAINER],
    'unit-test',
    IWORK_APP_VERIFIERS,
    "Roll-up of legacy '09 XML facts; legacy encryption unlock remains partial.",
  ),
}

/** Explicit rows for office-format-facts @ c45ffa9 (Waves 25–26 metafile + MS-OI29500). */
const UPSTREAM_C45FFA9_FACT_OVERRIDES: Readonly<Record<string, FactCoverageSpec>> = {
  'metafile.wmfEmfDrawingState.wmfPolyAndShapePrimitives': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'META_POLYLINE/POLYGON/POLYPOLYGON/RECTANGLE/ROUNDRECT/ELLIPSE replay in metafileToSvg.ts and wmf.rs; META_ARC/CHORD/PIE are ignored.'),
  'metafile.wmfEmfDrawingState.wmfGdiObjectCreation': upstreamFact('implemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'META_CREATEPENINDIRECT/CREATEBRUSHINDIRECT/CREATEFONTINDIRECT and object-table SELECTOBJECT/DELETEOBJECT in metafileToSvg.ts decodeWmf.'),
  'metafile.wmfEmfDrawingState.wmfStateModes': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'SETBKMODE, SETBKCOLOR, SETTEXTCOLOR, SETPOLYFILLMODE, SETTEXTALIGN handled in decodeWmf; full ROP2 and STRETCHBLTMODE semantics are not modeled.'),
  'metafile.wmfEmfDrawingState.wmfClipAndPaletteRecords': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'WMF clip-region and palette records (SELECTCLIPREGION, CREATEPALETTE, REALIZEPALETTE, etc.) are not replayed.'),
  'metafile.wmfEmfDrawingState.wmfTextRecords': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'META_TEXTOUT and META_EXTTEXTOUT with opaque background rectangles emit SVG text; dx spacing arrays and full alignment options are not applied.'),
  'metafile.wmfEmfDrawingState.wmfRasterOpsAndEscape': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'META_STRETCHDIB and META_DIBSTRETCHBLT replay bitmaps; other raster ops and META_ESCAPE records are ignored.'),
  'metafile.wmfEmfDrawingState.emfPolyRecordWidths': upstreamFact('implemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_POLYLINE/POLYGON/POLYLINE16/POLYGON16/POLYPOLYGON16 and EMR_POLYBEZIER handled in handleEmfRecord.'),
  'metafile.wmfEmfDrawingState.emfPathBracketAndRendering': upstreamFact('implemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_BEGINPATH/ENDPATH/SELECTCLIPPATH bracket path clips; intersect/exclude clip rects and save/restore DC are implemented.'),
  'metafile.wmfEmfDrawingState.emfExtendedPensAndBrushes': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_CREATEPEN/EXTCREATEPEN/CREATEBRUSHINDIRECT/EXTCREATEFONTINDIRECT create GDI objects; hatch brushes and full LogPenEx dash styles are simplified.'),
  'metafile.wmfEmfDrawingState.emfArcsChordsPiesAndDirection': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_ARC/CHORD/PIE/ANGLEARC and arc-direction records are outside the supported EMF subset.'),
  'metafile.wmfEmfDrawingState.emfRegionCombineAndScanlines': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_CREATE/EXTCREATE/SELECTOBJECT region combine and scanline fills are not replayed (only ihRgn=0 clip reset).'),
  'metafile.wmfEmfDrawingState.emfGraphicsModeAndAdvancedText': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_SETTEXTALIGN and EMR_EXTTEXTOUTW render text; reference-point alignment and spacing arrays are partial.'),
  'metafile.wmfEmfDrawingState.emfGradientTransparentAndMaskBlits': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_GRADIENTFILL/ALPHABLEND/TRANSPARENTBLT/MASKBLT and related transparency records are not handled.'),
  'metafile.wmfEmfDrawingState.emfColorSpaceAndIcm': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_SETICMPROFILE/CREATECOLORSPACE/COLORMATCHTOTARGET and ICM records are ignored.'),
  'metafile.wmfEmfDrawingState.emfCommentsAndPrivateData': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_COMMENT (except EMF+ extraction in wasm-media) and EMR_GLSRECORD private data are not interpreted for GDI replay.'),
  'metafile.wmfEmfDrawingState.emfPaletteAndDibColors': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'EMR_CREATEPALETTE/SETPALETTEENTRIES/RESIZEPALETTE and DIB color-table selection are not replayed.'),
  'metafile.wmfEmfDrawingState.viewerChecklist': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/drawings.json`, `${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF, T_WAVE10B], 'Roll-up of MS-WMF/EMF drawing-state facts above.'),
  'metafile.emfplusGdiplus.recordHeader': upstreamFact('implemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'emfplus.rs walks EMF+ records with bounded size/count and flags word layout per MS-EMFPLUS.'),
  'metafile.emfplusGdiplus.headerVersionAndDpi': upstreamFact('implemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'EmfPlusHeader (0x4001) version and logical DPI x/y are read to size the SVG canvas.'),
  'metafile.emfplusGdiplus.objectTableAndContinuation': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'Object records (0x4008) populate 256 slots; continuation flag (bit 15) drops fragments rather than reassembling.'),
  'metafile.emfplusGdiplus.brushTypes': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'Solid brush objects replay fills; hatch/texture/path gradient brush kinds are not fully modeled.'),
  'metafile.emfplusGdiplus.penDataFlags': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'Pen objects honor width and ARGB color; dash/cap/join arrays from PenData are simplified.'),
  'metafile.emfplusGdiplus.pathPointTypesAndCompression': upstreamFact('implemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'Path objects decode point types (line/cubic close) and optional compression flags into SVG subpaths.'),
  'metafile.emfplusGdiplus.regionNodeTree': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'Region object records and region node trees are not built (only rect/path clip records).'),
  'metafile.emfplusGdiplus.imageAndBitmapData': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'DrawImage/DrawImagePoints and Image/Bitmap object payloads are not decoded to pixels.'),
  'metafile.emfplusGdiplus.imageAttributes': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'ImageAttributes wrap mode, color matrices, and gamma are not applied.'),
  'metafile.emfplusGdiplus.fontAndStringFormat': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'Font objects carry em size; StringFormat alignment/trimming flags on DrawString are only partially honored.'),
  'metafile.emfplusGdiplus.drawStringAndDriverString': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'DrawString (0x401c) emits SVG text; driver-string glyph-index mode is not supported.'),
  'metafile.emfplusGdiplus.drawingPrimitivesAndCompression': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'FillRects/DrawRects/ellipse/polygon/path records replay with optional compressed points; pie/arc/clear variants are partial.'),
  'metafile.emfplusGdiplus.graphicsStateStackAndContainers': upstreamFact('implemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'Save (0x4025)/Restore (0x4026) and BeginContainer/EndContainer pairs stack transforms, clips, and active objects.'),
  'metafile.emfplusGdiplus.transformStackAndPageUnits': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'SetWorldTransform/Multiply/Translate/Rotate/Scale and SetPageTransform (0x4030) unit types adjust the matrix; Display/Device/Point scales are approximated.'),
  'metafile.emfplusGdiplus.clippingRecordsAndCombine': upstreamFact('implemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'SetClipRect (0x4032), SetClipPath (0x4033), and ResetClip (0x4031) manage SVG clipPaths with intersect/combine flags honored for rects/paths.'),
  'metafile.emfplusGdiplus.renderingQualityAndCompositing': upstreamFact('unimplemented', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'PixelOffsetMode, CompositingMode/Quality, SmoothingMode, TextRenderingHint, and interpolation records are not modeled.'),
  'metafile.emfplusGdiplus.viewerChecklist': upstreamFact('partial', METAFILE_OWNERS, 'unit-test', [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'], 'Roll-up of MS-EMFPLUS GDI+ rendering facts above.'),
  'oi29500.wx.wordAdditionalParts': upstreamFact('unimplemented', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Attached Toolbars, Customizations, and Mail Merge Recipient Data parts are not loaded for layout.'),
  'oi29500.wx.wordKeymapToolbarSchema': upstreamFact('unimplemented', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'wne:tcg keymaps and toolbarData are ignored in the read-only viewer.'),
  'oi29500.wx.mailMergeRecipientData': upstreamFact('unimplemented', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'recipients/active hash tables are not consulted during preview.'),
  'oi29500.wx.wordCustomizationSimpleTypes': upstreamFact('unimplemented', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'office/word/2006/wordml simple types are not parsed outside customization parts.'),
  'oi29500.wx.wordRubyInlineElements': upstreamFact('partial', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Ruby base/text parsing in run.ts keeps hyperlinks/fields inside ruby, but not every MS-OI29500 host wrapper is exhaustively tested.'),
  'oi29500.wx.wordAdditionalFields': upstreamFact('partial', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Core Word fields render; DDE/GLOSSARY/IMPORT/INCLUDE/SHAPE/DISPLAYBARCODE/MERGEBARCODE families are not executed.'),
  'oi29500.wx.wordAdditionalSimpleTypes': upstreamFact('unimplemented', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Additional WordprocessingML simple types from MS-OI29500 are not centrally enforced.'),
  'oi29500.wx.drawingmlPersistenceParts': upstreamFact('partial', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'DrawingML persistence parts referenced from graphicData are tolerated via drawing extensions hosts without round-tripping edits.'),
  'oi29500.wx.drawingmlPersistenceMarkup': upstreamFact('partial', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'MS-ODRAWXML persistence markup (dsp/w14/w15 hosts) is parsed where already implemented in drawingExtensions.ts and DOCX drawing hosts.'),
  'oi29500.wx.excelAdditionalParts': upstreamFact('unimplemented', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Excel worksheet/workbook extension parts are out of scope for ODV (no spreadsheet engine).'),
  'oi29500.wx.worksheetSortMap': upstreamFact('unimplemented', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Excel sortMap worksheet extensions are out of scope.'),
  'oi29500.wx.excelFormulaDialects': upstreamFact('unimplemented', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Excel formula dialect metadata is out of scope.'),
  'oi29500.wx.powerpointAdditionalParts': upstreamFact('partial', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'PPTX hosts load presentation parts; MS-OI29500-only PPT extension parts without ECMA-376 equivalents are skipped safely.'),
  'oi29500.wx.sharedOfficeAdditionalParts': upstreamFact('partial', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Shared Office relationship/media types beyond ECMA-376 are ignored without failing parse.'),
  'oi29500.wx.equationXmlFallback': upstreamFact('partial', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'OMML m:oMath is converted in math.ts; alternate equationXml/MathML fallback packages from MS-OI29500 are not ingested.'),
  'oi29500.wx.equationXmlNestingLimits': upstreamFact('partial', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Nested m:oMath in paragraphs runs through math.ts; equationXml nesting caps from MS-OI29500 are not enforced.'),
  'oi29500.wx.viewerChecklist': upstreamFact('partial', [`${DOCX}/wordExtensions.ts`, `${DOCX}/body.ts`, `${DOCX}/run.ts`, `${DOCX}/math.ts`, `${OOXML}/drawingExtensions.ts`, `${PPTX}/index.ts`], 'unit-test', ['packages/core/tests/wave25a-ms-docx-extensions.test.ts', T_WML_MODERN, T_CONFORMANCE], 'Roll-up of MS-OI29500 Word/Excel/PPT extension facts; spreadsheet and customization surfaces remain out of scope.'),
  'oi29500.oms.coverPageProperties': upstreamFact('unimplemented', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'Cover-page property bags are not surfaced in the viewer UI.'),
  'oi29500.oms.contentTypeSchemas': upstreamFact('partial', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'OPC [Content_Types].xml and overrides are parsed via standard OPC loaders; full schema catalog persistence is not edited.'),
  'oi29500.oms.contentTypeMetadataAttrs': upstreamFact('partial', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'Content-type metadata attributes on custom XML parts are tolerated; strict schema validation is not performed.'),
  'oi29500.oms.customDip': upstreamFact('unimplemented', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'InfoPath custom document information property parts are not interpreted.'),
  'oi29500.oms.customXsn': upstreamFact('unimplemented', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'InfoPath form template (customXsn) parts are not executed.'),
  'oi29500.oms.longProperties': upstreamFact('unimplemented', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'Long property bags on custom file properties are not indexed.'),
  'oi29500.oms.highValueContentSolution': upstreamFact('unimplemented', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'SharePoint high-value content/sensitivity solution parts are ignored.'),
  'oi29500.oms.activexOcxPersistence': upstreamFact('unimplemented', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'ActiveX control persistence streams are not instantiated in the browser viewer.'),
  'oi29500.oms.activexFontPictureBag': upstreamFact('unimplemented', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'ActiveX font/picture property bags are not replayed.'),
  'oi29500.oms.signatureInfoV1': upstreamFact('partial', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'OPC digital signature XML can be summarized via opcSecurity.ts; Word signature manifest v1 details are not enforced.'),
  'oi29500.oms.signatureLineAndProvider': upstreamFact('partial', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'a15:signatureLine is parsed in drawingExtensions.ts for display metadata; signing/validation is not performed.'),
  'oi29500.oms.signatureSimpleTypes': upstreamFact('partial', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'Signature-related simple types are recognized when parsing signatureLine and OPC signature parts.'),
  'oi29500.oms.sharedFractionMacro': upstreamFact('unimplemented', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'Legacy Visual Basic macro fraction helpers are not executed.'),
  'oi29500.oms.sharedObjIdAndShapeId': upstreamFact('partial', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'Shape id/objId attributes on DrawingML/VML hosts are preserved for uniqueness checks in drawing.ts hosts.'),
  'oi29500.oms.sharedShapeType': upstreamFact('partial', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'Preset VML shape types by element name are handled; v:shapetype indirection remains partial.'),
  'oi29500.oms.embeddedPackageActivation': upstreamFact('partial', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'CFB/OLE embedded packages are detected via cfb.ts; OLE activation verbs are not run.'),
  'oi29500.oms.reservedCustomFileProperties': upstreamFact('unimplemented', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'Reserved custom file property streams are not surfaced.'),
  'oi29500.oms.viewerChecklist': upstreamFact('partial', [`${OOXML}/opcSecurity.ts`, `${OOXML}/drawingExtensions.ts`, CFB_ARCHIVE, `${DOCX}/body.ts`, `${CORE}/detect.ts`], 'unit-test', ['packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts', 'packages/core/tests/wave18f-ole2-cfb.test.ts', T_DECRYPT_PLAYBACK], 'Roll-up of MS-OI29500 metadata/signature/ActiveX facts; signing and InfoPath/ActiveX execution are out of scope.'),
};
;

export const FACT_ID_OVERRIDES: Readonly<Record<string, FactCoverageSpec>> = {
  // Honest per-fact rows that replaced the Waves 27-47 set-level roll-ups (see factsLedgerRollupFacts.ts).
  ...ROLLUP_FACT_OVERRIDES,
  ...UPSTREAM_B5FCCFF_FACT_OVERRIDES,
  ...UPSTREAM_33B4E00_FACT_OVERRIDES,
  ...UPSTREAM_26D57B7_FACT_OVERRIDES,
  ...WAVE31_IWORK_FACT_OVERRIDES,
  ...UPSTREAM_C45FFA9_FACT_OVERRIDES,
  // --- Upstream 7c06e42: honest partial overrides for OpenXPS features outside zero-server canvas scope ---
  'oxps.pkg.printTicketHierarchy': {
    ownerFiles: [`${CORE}/formats/oxps/parts.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/oxps.test.ts'],
    implementationStatus: 'partial',
    notes: 'PrintTicket XML parts are safely tolerated and skipped; hardware printer settings are not executed in a browser viewer.',
  },
  'oxps.pkg.digitalSignaturesAndSpotDefinitions': {
    ownerFiles: [`${CORE}/formats/oxps/index.ts`, `${OOXML}/opcSecurity.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/oxps.test.ts', 'packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts'],
    implementationStatus: 'partial',
    notes: 'OPC digital signature parts can be inspected via parseOpcDigitalSignatures; OpenXPS signature spot definitions are not enforced.',
  },
  'oxps.pkg.rasterImageFormatsAndJpegXr': {
    ownerFiles: [`${CORE}/formats/oxps/brushes.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/oxps.test.ts'],
    implementationStatus: 'partial',
    notes: 'PNG, JPEG, TIFF, GIF, and WebP ImageBrush assets register and render; JPEG-XR (.wdp/.jxr) emits UNSUPPORTED_IMAGE_FORMAT without crashing.',
  },
  'oxps.gfx.glyphsCaretStops': {
    ownerFiles: [`${CORE}/formats/oxps/glyphs.ts`],
    verificationKind: 'unit-test',
    verifiedBy: ['packages/core/tests/oxps.test.ts'],
    implementationStatus: 'partial',
    notes: 'Glyphs UnicodeString, Indices, and StyleSimulations render accurately; CaretStops cursor-stop masks are not used in a read-only viewer.',
  },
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
    ownerFiles: [`${REND}/html/inlines.ts`, `${REND}/html/blocks.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [`${CONF}/tabs-breaks.json`, T_CONFORMANCE, T_WAVE4C],
    implementationStatus: 'implemented',
    notes:
      'inlines.ts paragraphUsesHangingTabSlot and resolveTabLeaderHangingLayout emit the implicit hanging slot (row start = w:left - w:hanging, slot width = w:hanging, first tab lands at w:left) for plain tabs as well as leader and right/center tabs. blocks.ts passes that layout into the paragraph renderer. wave4c-docx-layout.test.ts asserts the odv-tab-hanging-prefix slot for a plain tab at w:left; tab-hanging-indent-hits-left-stop covers the leader path.',
  },
  'wml.footnotes.interNoteSpacing': {
    ownerFiles: [`${REND}/css.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_FOOTNOTE_LAYOUT, T_WAVE4C],
    implementationStatus: 'implemented',
    notes:
      'css.ts sets margin: 0 on .odv-mode-reflow .odv-footnotes li and .odv-endnotes li, so reflow notes take their gap from each note paragraph w:spacing instead of a synthetic list margin (§17.11). Paginated notes (.odv-page-footnotes li) already use margin: 0. wave4c-docx-layout.test.ts asserts the reflow rule; toc-and-footnote-layout.test.ts covers paginated spacing.',
  },
  // --- Upstream #68 (+6 Lean vectors): ODF tile origin & master placeholders, PDF TJ & built-in encoding, WML/Chart parity ---
  'dml.chart.pointSpaceCoordsAndLineMinZero': {
    ownerFiles: [`${REND}/chart.ts`, 'tools/validation/src/facts/viewerOracle.ts'],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/charts.json`, T_CONFORMANCE, 'packages/renderer/tests/c3-r5-docx-chart-render.test.ts'],
    implementationStatus: 'partial',
    notes:
      'chart.ts autoZeroBaseline anchors an all-positive value axis without c:min at zero unless (max - min) / max is at most 1/6. ' +
      'Vectors line-axis-wide-span-anchors-zero and line-axis-narrow-span-no-zero render a c:lineChart through renderChartToSvg and check for the zero tick label. ' +
      'The 1:1 point-space sizing of a:defRPr/@sz and a:ln/@w and the 10 pt default label size are not covered by any vector.',
  },
  'odf.color.bitmapTileRefPointOffsetFormula': {
    ownerFiles: [`${ODF}/odp.ts`, `${REND}/html/slides.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [
      `${CONF}/page-layout.json`,
      T_CONFORMANCE,
      'packages/core/tests/c3-r6-odf-pptx-parity.test.ts',
      'packages/renderer/tests/c3-r6-slides-render.test.ts',
    ],
    implementationStatus: 'implemented',
    notes:
      'odp.ts tiledBackgroundPosition computes origin = fraction * (slide - tile) + offsetRatio * tile from draw:fill-image-ref-point and -x/-y and stores it on the slide IR; ' +
      'slides.ts resolveTileOrigin applies the same arithmetic when emitting CSS. Vector odf-tile-origin-center-plus-25pct parses an ODP with a centred bitmap tile and reads the origin back.',
  },
  'odf.impress.masterLayoutPlaceholdersAndStyleScope': {
    ownerFiles: [`${ODF}/odp.ts`, `${ODF}/styles.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/page-layout.json`, T_CONFORMANCE],
    implementationStatus: 'partial',
    notes:
      'odp.ts MASTER_LAYOUT_ONLY_CLASSES (title, outline, subtitle, notes, page, handout) keeps master frames off the slide. ' +
      'Vector odf-master-outline-layout-only parses a master frame with presentation:class="outline" and checks that it is not painted. ' +
      'Resolution of master automatic styles from styles.xml and the graphic default style for master field text are not covered by a vector.',
  },
  'pdf.layout.tjTrailingNumericAdjustment': {
    ownerFiles: [`${CORE}/formats/pdf/contentStream.ts`, `${CORE}/formats/pdf/specHelpers.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'A trailing TJ displacement advances the text matrix only. factsConformance.test.ts parses "[(Hello) -250] TJ" and "(Hello) Tj" through parsePdf and checks that the "Hello" span width is identical.',
  },
  'pdf.encoding.implicitBuiltInAndFirstCodeWidth': {
    ownerFiles: [`${CORE}/formats/pdf/fonts.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'A simple font without /Encoding maps code 0x27 to StandardEncoding quoteright (U+2019). With a duplicate glyph name in /Differences, the first code keeps its /Widths entry (500/1000 em for "A" rather than 700). ' +
      'Both are probed through parsePdf in factsConformance.test.ts.',
  },
  'wml.p.spacingBeforeSectionStartVsSoftWrap': {
    ownerFiles: ['packages/paginator/src/paginate.ts', 'packages/paginator/src/heuristicMeasure.ts'],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/page-layout.json`, T_CONFORMANCE],
    implementationStatus: 'partial',
    notes:
      'paginate.ts drops top-of-page w:spacing/@w:before only after a soft overflow (suppressTopSpaceBefore = reason === overflow) and keeps it after a section break. ' +
      'Vector wml-section-start-preserves-space-before calibrates a page with paginateDocument so that the next line fits only when the leading space is dropped. ' +
      'The soft-wrap suppression side and w:pgNumType restarts are not probed.',
  },
  'wml.pBdr.outsetAndHeaderBehindDocLayering': {
    ownerFiles: [`${REND}/html/blocks.ts`, `${CORE}/formats/docx/styles.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/page-layout.json`, T_CONFORMANCE],
    implementationStatus: 'partial',
    notes:
      'blocks.ts paragraphBorderOutsetCss emits --odv-bdr-out-l/-r as w:space plus line width. ' +
      'Vector wml-pbdr-outset-4pt-plus-1pt renders a bordered paragraph and reads the left outset back in eighth-points. ' +
      'Header behindDoc z-order (for example a v:textpath watermark beneath body layers) is not covered by a vector.',
  },
  // --- Upstream #69-#71 (6d5f323, +15 Lean vectors): WMF Aldus/MapMode, ChartEx, line marker none, WMF/EMF/EMF+ and VML ---
  'dml.chartex.chartSpaceAndTypes': {
    ownerFiles: [`${DOCX}/chartEx.ts`, `${DOCX}/drawing.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/charts.json`, T_CONFORMANCE, 'packages/core/tests/c3-r4-docx-parity.test.ts'],
    implementationStatus: 'partial',
    notes:
      'chartEx.ts parseChartExPartDetailed reads cx:chartSpace for boxWhisker, waterfall, funnel, treemap and sunburst (LAYOUT_KIND). Series with histogram, paretoLine or regionMap layoutIds are filtered out, so those charts are not drawn. Vector chartex-waterfall-layout-valid checks the parsed chart kind.',
  },
  'dml.chart.lineMarkerNoneSuppression': {
    ownerFiles: [`${DOCX}/chart.ts`, `${REND}/chart.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/charts.json`, T_CONFORMANCE, T_CHART_RENDER_R5],
    implementationStatus: 'implemented',
    notes:
      'chart.ts markerSymbolOf keeps c:marker/c:symbol val="none"; renderer chart.ts markerShape("none") paints nothing and the legend line swatch drops its dot. Vector line-marker-none-suppressed renders the same line chart with and without the marker and checks that nothing changes.',
  },
  'wml.metafile.wmfAldusPlaceableAndMapMode': {
    ownerFiles: [`${DOCX}/drawing.ts`, `${CORE}/formats/ooxml/metafileToSvg.ts`, 'packages/wasm-media/src/wmf.rs'],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/drawings.json`, T_CONFORMANCE, T_METAFILE_TS, T_WASM_WMF],
    implementationStatus: 'implemented',
    notes:
      'Aldus placeable bbox/inch set WMF extent (metafileToSvg.ts decodeWmf; wmf.rs ALDUS_KEY) and wmf.rs enforces META_SETMAPMODE (0x0103) MM_ISOTROPIC uniform scaling via Dc::axis_scales. Vectors wmf-placeable-magic-valid, wmf-extent-1440-inch-twips, and wmf-mapmode-7-isotropic pass.',
  },
  'metafile.wmf.placeableHeader': {
    ownerFiles: METAFILE_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/drawings.json`, T_CONFORMANCE, T_METAFILE_TS],
    implementationStatus: 'implemented',
    notes:
      'metafileToSvg.ts decodeWmf reads the 22-byte Aldus header (bbox, inch; inch defaults to 1440) and sizes the SVG at (right - left) / inch * 96 px. Vectors wmf-placeable-magic-valid (wasm isWmfBytes) and wmf-extent-1440-inch-twips (SVG width to twips) pass.',
  },
  'metafile.wmf.recordFramingAndEof': {
    ownerFiles: METAFILE_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_METAFILE_TS, T_WASM_WMF],
    implementationStatus: 'implemented',
    notes:
      'Word-sized record walk until META_EOF in metafileToSvg.ts decodeWmf and wmf.rs decode_wmf_to_svg, with record-count caps. metafile-to-svg.test.ts covers the non-placeable WMF and record cap; wmf.test.ts covers truncated and malformed input.',
  },
  'metafile.wmf.mapModesAndWindowViewport': {
    ownerFiles: [`${CORE}/formats/ooxml/metafileToSvg.ts`, 'packages/wasm-media/src/wmf.rs'],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/drawings.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'Window/viewport origin and extent map via wmf.rs Dc::axis_scales with META_SETMAPMODE (0x0103) MM_ISOTROPIC (7) uniform scaling vs MM_ANISOTROPIC (8) independent scaling. Vector wmf-mapmode-7-isotropic passes.',
  },
  'metafile.wmf.dibAndObjectTable': {
    ownerFiles: METAFILE_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_METAFILE_TS, T_WASM_WMF],
    implementationStatus: 'implemented',
    notes:
      'META_STRETCHDIB is replayed as an inline PNG (wmf.rs dib_to_png, emit_dib) and uncompressed DIBs become BMP data URIs (metafileToSvg.ts). Pens, brushes and fonts occupy the lowest free WMF object slot. wmf.test.ts covers the synthetic Aldus and standard WMF with an inline DIB.',
  },
  'metafile.emf.headerAndSignature': {
    ownerFiles: METAFILE_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/vml-metafiles.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'metafileToSvg.ts decodeEmf reads the frame (0.01 mm) and sizes the SVG at (right - left) / 100 / 25.4 * 96 px. wasm-media hasEmfPlusRecords checks the " EMF" signature at offset 40. Vectors emf-signature-valid and emf-frame-1inch-twips pass.',
  },
  'metafile.emf.recordFramingAndEof': {
    ownerFiles: [`${CORE}/formats/ooxml/metafileToSvg.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_METAFILE_TS],
    implementationStatus: 'implemented',
    notes:
      'decodeEmf walks 4-byte-aligned records until EMR_EOF, drops a trailing record whose declared size runs past the buffer, and caps the record count. metafile-to-svg.test.ts asserts the trailing-record survival and the record cap.',
  },
  'metafile.emf.worldTransformModes': {
    ownerFiles: [`${CORE}/formats/ooxml/metafileToSvg.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_METAFILE_TS, T_WAVE10B],
    implementationStatus: 'implemented',
    notes:
      'handleEmfRecord applies EMR_SETWORLDTRANSFORM (35) and EMR_MODIFYWORLDTRANSFORM (36) with MWT_IDENTITY, MWT_LEFTMULTIPLY and MWT_RIGHTMULTIPLY through mulAffine in metafileToSvg.ts. wave10b-emf-vml-facts.test.ts asserts SET and MODIFY (right multiply) on painted rects and MM_ISOTROPIC uniform scale; the identity and left-multiply branches have no direct assertion.',
  },
  'metafile.emf.dcStackAndClipping': {
    ownerFiles: [`${CORE}/formats/ooxml/metafileToSvg.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_METAFILE_TS, T_WAVE10B],
    implementationStatus: 'implemented',
    notes:
      'metafileToSvg.ts handles EMR_SAVEDC (33), EMR_RESTOREDC (34, negative relative index), EMR_INTERSECTCLIPRECT (30), EMR_EXCLUDECLIPRECT (29), EMR_BEGINPATH (59), EMR_ENDPATH (60) and EMR_SELECTCLIPPATH (67), emitting SVG clipPath markup. wave10b-emf-vml-facts.test.ts asserts save/restore with an intersect clip and the path-clip route; the EXCLUDECLIPRECT branch has no direct assertion.',
  },
  'metafile.emf.stockObjectsAndHandles': {
    ownerFiles: [`${CORE}/formats/ooxml/metafileToSvg.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_METAFILE_TS],
    implementationStatus: 'implemented',
    notes:
      'emfSelect resolves ihObject >= 0x80000000 to emfStockObject (white, grey and black brushes) and other handles to the 1-based handle table (EMR_CREATEBRUSHINDIRECT, EMR_SELECTOBJECT). Vectors emf-stock-object-white-brush and emf-handle-table-slot-1 pass, and metafile-to-svg.test.ts supports stock objects.',
  },
  'metafile.emf.extTextOutAndAlignment': {
    ownerFiles: [`${CORE}/formats/ooxml/metafileToSvg.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_METAFILE_TS],
    implementationStatus: 'partial',
    notes:
      'EMR_EXTTEXTOUTW (84) and EMR_SETTEXTALIGN (22) are replayed as SVG text; metafile-to-svg.test.ts replays EMF text. No vector checks the reference-point alignment or the dx spacing array.',
  },
  'metafile.emf.rasterAndAlphaBlend': {
    ownerFiles: [`${CORE}/formats/ooxml/metafileToSvg.ts`],
    verificationKind: 'unit-test',
    verifiedBy: [T_METAFILE_TS],
    implementationStatus: 'partial',
    notes:
      'EMR_STRETCHDIBITS (81) is replayed as an inline bitmap. EMR_BITBLT (76), EMR_SETDIBITSTODEVICE (80) and EMR_ALPHABLEND (114) are not in handleEmfRecord, so those raster operations paint nothing.',
  },
  'metafile.emfplus.commentContainerAndDualMode': {
    ownerFiles: ['packages/wasm-media/src/emfplus.rs', `${CORE}/formats/media/wasmMedia.ts`],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA],
    implementationStatus: 'implemented',
    notes:
      'emfplus.rs decode_to_svg extracts EMR_COMMENT EMF+ blocks without double-painting GDI fallback records and reads EmfPlusHeader (0x4001) flags bit 0 (EmfPlusDual), emitting data-emfplus-dual="1". Vectors emfplus-comment-id-valid and emfplus-dual-mode-flag pass.',
  },
  'metafile.emfplus.objectTableAndTypes': {
    ownerFiles: ['packages/wasm-media/src/emfplus.rs'],
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_WASM_MEDIA],
    implementationStatus: 'partial',
    notes:
      'Solid brush, pen, path and font objects are stored in emfplus.rs objs (256 slots, where the spec fixes 64). Continuation object records (flags bit 15) are discarded rather than reassembled. Vector emfplus-continuation-flag checks that a continuation object paints nothing.',
  },
  'metafile.emfplus.drawingAndUnits': {
    ownerFiles: ['packages/wasm-media/src/emfplus.rs'],
    verificationKind: 'unit-test',
    verifiedBy: [T_WASM_MEDIA, 'packages/wasm-media/src/emfplus.rs'],
    implementationStatus: 'partial',
    notes:
      'emfplus.rs replays transform records (0x402A-0x402C), SetPageTransform (0x4030) with its unit types, SetClipRect (0x4032), clip paths, Save (0x4025) and Restore (0x4026), FillRects, DrawRects, fill and draw ellipse and polygon, path and DrawString. The five in-source emfplus tests pass under cargo test. DrawImage and DrawImagePoints are not handled, so the page unit scale does not reach image draws.',
  },
  'metafile.viewer.checklist': {
    ownerFiles: METAFILE_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_METAFILE_TS, T_WASM_MEDIA, T_WASM_WMF, T_WAVE10B, 'packages/wasm-media/src/emfplus.rs'],
    implementationStatus: 'partial',
    notes:
      'Roll-up of the rows above. Format detection, the WMF placeable and record walk, GDI and EMF object and stock handles, EMF and EMF+ comment and object tables, EMF world transforms, the EMF DC stack and clipping, the EMF+ dual bit, and the EMF+ clip, save/restore and page-transform records are implemented. EMF+ continuation reassembly, DrawImage and DrawImagePoints, and the BITBLT and ALPHABLEND raster records are not.',
  },
  'vml.root.namespacesAndHosts': {
    ownerFiles: [`${CORE}/xml/namespaces.ts`, ...VML_OWNERS],
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_HOSTS, T_VML_SHAPES],
    implementationStatus: 'implemented',
    notes:
      'xml/namespaces.ts maps the v, o and w10 prefixes. w:pict hosts v:shape, v:rect, v:oval, v:roundrect, v:group and v:line (drawing.ts parseVmlPicture; textbox.ts hoistVmlTextboxFromPict). oracle-recall-fixes.test.ts covers hoisting from oval, group and line.',
  },
  'vml.shape.coordSpace': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/vml-metafiles.json`, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'drawing.ts projectVmlPathToSvg projects v:shape coordorigin/coordsize path coordinates onto the CSS style width/height box. Vector vml-project-midpoint passes.',
  },
  'vml.shape.flipAndRotation': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/vml-metafiles.json`, T_CONFORMANCE, T_VML_WATERMARK],
    implementationStatus: 'implemented',
    notes:
      'drawing.ts parseVmlFlip parses CSS style flip:x/y/xy/yx tokens into SVG scale(-1) transforms alongside shape/watermark rotation. Vector vml-flip-xy passes.',
  },
  'vml.shape.typeAndShapetypeRef': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_WATERMARK, T_VML_HOSTS],
    implementationStatus: 'partial',
    notes:
      'Preset geometry is chosen by element name (rect, roundrect, oval; drawing.ts VML_DECORATIVE). v:shapetype definitions and type="#..." references are not resolved, so a shape that relies on a shapetype gets no geometry.',
  },
  'vml.path.commands': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_SHAPES, T_WAVE10B],
    implementationStatus: 'implemented',
    notes:
      'drawing.ts parses v:path/@v into SVG path data for the absolute m, l, c, ae, al, at, ar, wa, wr, qx, qy and qb commands, the relative t, r and v commands, and the x close and e end flags. wave10b-emf-vml-facts.test.ts projects cubic, relative, quadratic and arc commands.',
  },
  'vml.formulas.adjustHandles': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_SHAPES, T_WAVE10B],
    implementationStatus: 'partial',
    notes:
      'drawing.ts evaluates v:formulas/v:f eqn expressions and substitutes the results into path attributes (wave10b-emf-vml-facts.test.ts, v:f eqn case). v:handles grips are not read, so the adjust-handle mapping is not applied.',
  },
  'vml.fill.typesAndOpacity': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'conformance-vector',
    verifiedBy: [`${CONF}/vml-metafiles.json`, T_CONFORMANCE],
    implementationStatus: 'partial',
    notes:
      'Solid fills, two-colour linear gradients at angle 0 and v:fill/@opacity (fraction, percent or 16.16 "f") are emitted as SVG fill-opacity (drawing.ts). Tile, frame, picture and angled gradients are skipped. Vector vml-fixed-65536-half passes.',
  },
  'vml.stroke.weightDashArrows': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_SHAPES],
    implementationStatus: 'partial',
    notes:
      'strokecolor and strokeweight are applied (drawing.ts parseVmlGeometryShape, 0.75 pt default). dashstyle and arrowheads are not read anywhere under packages/core/src/formats/docx.',
  },
  'vml.shadow.andExtrusion': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_SHAPES, T_WAVE10B],
    implementationStatus: 'partial',
    notes:
      'v:shadow is painted as an SVG drop-shadow filter (wave10b-emf-vml-facts.test.ts, w10:wrap and shadow case). o:extrusion is skipped as a VML styling child, so 3-D extrusion is not painted.',
  },
  'vml.imagedata.relAndCrop': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_PICTURES],
    implementationStatus: 'partial',
    notes:
      'v:imagedata r:id and o:relid resolve to an image asset (drawing.ts parseVmlPicture). docx-charts-groups-smartart.test.ts covers the picture path. Crop attributes (cropleft, croptop, cropright, cropbottom) are not read.',
  },
  'vml.textpath.watermarks': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_WATERMARK, T_CONFORMANCE],
    implementationStatus: 'implemented',
    notes:
      'parseVmlTextWatermark emits a rotated, behind-text watermark with fill-opacity, font-style and z-index layering (drawing.ts). oxpt-complicated-layout.test.ts asserts the watermark is placed below the body layer and rotated.',
  },
  'vml.textbox.insetAndFit': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_SHAPES, T_VML_HOSTS],
    implementationStatus: 'partial',
    notes:
      'v:textbox insets are read into the frame margins (textbox.ts parseVmlFrame) and txbxContent is hoisted. mso-fit-shape-to-text is not read, so shapes keep their authored size.',
  },
  'vml.wrap.w10WrapAndAnchors': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_SHAPES, T_VML_WATERMARK],
    implementationStatus: 'partial',
    notes:
      'mso-position-horizontal and mso-position-vertical anchors and z-index are mapped (drawing.ts vmlAnchorAxis). w10:wrap is not read; the w10 namespace is only recognised (run.ts, drawing.ts).',
  },
  ...safeIgnore(
    'vml.excel.clientDataNotes',
    VML_OWNERS,
    [T_CONFORMANCE],
    'x:ClientData (Excel note and form-control anchors) appears only in SpreadsheetML VML drawings. Spreadsheets are excluded from ODV scope (excludedSuites in UPSTREAM.json), so skipping it cannot change a Word or presentation render.',
  ),
  'vml.viewer.checklist': {
    ownerFiles: VML_OWNERS,
    verificationKind: 'unit-test',
    verifiedBy: [T_VML_WATERMARK, T_VML_HOSTS, T_VML_SHAPES],
    implementationStatus: 'partial',
    notes:
      'Roll-up of the rows above. Hosts, watermark text paths and fill opacity are implemented. Coordinate projection, flip, custom geometry, adjust handles, shadow and extrusion, and w10:wrap are not.',
  },
  // --- Wave 25 honest partial overrides (parsed in full, 3D WebGL / live InkML stroke replay intentionally fall back to 2D snapshots) ---
  'wml.wordExt.scene3dCameraAndLightRig': upstreamFact(
    'partial',
    [`${DOCX}/wordExtensions.ts`, `${DOCX}/run.ts`],
    'unit-test',
    ['packages/core/tests/wave25a-ms-docx-extensions.test.ts'],
    'parseW14TextEffects parses w14:scene3d camera and lightRig presets cleanly; 2D HTML/CSS glyph rendering falls back to neutral 2D projection as permitted.',
  ),
  'wml.wordExt.props3dAndBevel': upstreamFact(
    'partial',
    [`${DOCX}/wordExtensions.ts`, `${DOCX}/run.ts`],
    'unit-test',
    ['packages/core/tests/wave25a-ms-docx-extensions.test.ts'],
    'parseW14TextEffects parses w14:props3d bevelT/bevelB, extrusion/contour colors, and material presets; 3D glyph mesh extrusion is not projected in 2D HTML.',
  ),
  'dml.modernExt.model3dCamera': upstreamFact(
    'partial',
    [`${OOXML}/model3dAndSketchy.ts`, `${DOCX}/drawing.ts`, `${PPTX}/shapes.ts`, PML_INDEX],
    'unit-test',
    ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    'parseModel3D parses orthographic/perspective camera vectors and FOV bounds; live WebGL 3D projection is absent so viewers paint the pre-rasterized raster/a:blip snapshot.',
  ),
  'dml.modernExt.model3dTransformOrder': upstreamFact(
    'partial',
    [`${OOXML}/model3dAndSketchy.ts`, `${DOCX}/drawing.ts`, `${PPTX}/shapes.ts`, PML_INDEX],
    'unit-test',
    ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    'parseModel3D preserves the exact preTrans -> scale -> rot -> postTrans pipeline and meterPerModelUnit; 2D rendering uses the raster/a:blip fallback.',
  ),
  'dml.modernExt.model3dViewportModes': upstreamFact(
    'partial',
    [`${OOXML}/model3dAndSketchy.ts`],
    'unit-test',
    ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    'parseModel3D distinguishes objViewport (@viewportSz) vs winViewport; interactive 3D rotation/panning is not implemented and falls back to the raster snapshot.',
  ),
  'dml.modernExt.model3dAmbientAndDirLight': upstreamFact(
    'partial',
    [`${OOXML}/model3dAndSketchy.ts`],
    'unit-test',
    ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    'parseModel3D parses ambientLight/dirLight (ignoring dirLight/pos for shading and validating angularRad in [0, 5400000]); 3D shading is not rendered.',
  ),
  'dml.modernExt.model3dPointSpotUnknownLights': upstreamFact(
    'partial',
    [`${OOXML}/model3dAndSketchy.ts`],
    'unit-test',
    ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    'parseModel3D parses ptLight, spotLight, and skips unkLight cleanly; 3D physical shaders are not rendered.',
  ),
  'dml.modernExt.model3dEmbeddedAnim': upstreamFact(
    'partial',
    [`${OOXML}/model3dAndSketchy.ts`],
    'unit-test',
    ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    'parseModel3D extracts embedAnim (@animId + animPr); live glTF timeline playback is not implemented and static views show raster/a:blip.',
  ),
  'dml.modernExt.model3dPosterFrame': upstreamFact(
    'partial',
    [`${OOXML}/model3dAndSketchy.ts`],
    'unit-test',
    ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    'parseModel3D extracts posterFrame (@animId, @frame); static rendering paints the pre-rasterized raster/a:blip snapshot.',
  ),
  'dml.inkExt.viewerChecklist': upstreamFact(
    'partial',
    [`${OOXML}/inkExtensions.ts`, `${PPTX}/shapes.ts`, PML_INDEX],
    'unit-test',
    ['packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts'],
    'Full msink:context, iact:actions, and ink2016 brush parsers are implemented and PPTX renders mc:Fallback p:pic snapshots; interactive stroke replay shaders are not rendered.',
  ),
  // Upstream e8906d8 (PR #106 — 100-dissertation benchmark findings closed back into facts):
  'pdf.cspace.tintTransformEvaluation': upstreamFact(
    'implemented',
    [`${CORE}/formats/pdf/colors.ts`, `${CORE}/formats/pdf/functions.ts`],
    'unit-test',
    ['packages/core/tests/pdf-separation-devicen-colors.test.ts', T_PDF_CORE],
    'ISO 32000-1 §7.10/§8.6.6.4-5 Separation & DeviceN tintTransform (Types 0/2/3/4) evaluated into alternate space.',
  ),
  'pdf.cspace.labAlternateToDisplayRgb': upstreamFact(
    'implemented',
    [`${CORE}/formats/pdf/colors.ts`],
    'unit-test',
    ['packages/core/tests/pdf-separation-devicen-colors.test.ts'],
    'ISO 32000-1 §8.6.5.4 CIE Lab Range clamping and WhitePoint Bradford D50→D65 chromatic adaptation to sRGB.',
  ),
  'pml.pic.blipFillOpacityCropFlip': upstreamFact(
    'implemented',
    [PML_INDEX, `${PPTX}/shapes.ts`, `${REND}/html/inlines.ts`],
    'unit-test',
    ['packages/core/tests/pptx-picture-effects-crop.test.ts'],
    'ECMA-376 §20.1.8.4/§20.1.8.55/§20.1.7.6 p:pic a:alphaModFix opacity, a:srcRect crop, and flipH/flipV parity without double-rotation.',
  ),
  'odf.style.nameNcNameDisplayEquivalence': upstreamFact(
    'implemented',
    [`${ODF}/styles.ts`],
    'unit-test',
    ['packages/core/tests/odt-dissertation-parity.test.ts'],
    'ODF 1.4 §19.476 style:name, _HHHH_ NCName-decoded spelling, and style:display-name indexed to the same style.',
  ),
  'odf.page.defaultLayoutNoInherit': upstreamFact(
    'implemented',
    [`${ODF}/styles.ts`],
    'unit-test',
    ['packages/core/tests/odt-dissertation-parity.test.ts'],
    'ODF 1.4 §16.4 style:default-page-layout is a fallback for unstyled pages and does not inherit into named page layouts.',
  ),
  'odf.page.layoutPropertiesSiblingMerge': upstreamFact(
    'implemented',
    [`${ODF}/styles.ts`],
    'unit-test',
    ['packages/core/tests/odt-dissertation-parity.test.ts'],
    'ODF 1.4 §17.2 multiple style:page-layout-properties siblings on one layout merge with later-defined attributes winning.',
  ),
  'wml.drawing.anchorWrapNoneColumn': upstreamFact(
    'implemented',
    [`${DOCX}/drawing.ts`, `${DOCX}/textbox.ts`],
    'unit-test',
    ['packages/core/tests/docx-floating-anchor-parity.test.ts'],
    'ECMA-376 §20.4.2.3/§20.4.2.15 wp:anchor wrapNone with relativeFrom=column maps to out-of-flow margin/column anchor.',
  ),
  // Upstream 50e811d (PR #108 — Wave 29 dissertation & JPX spec findings closed back into facts):
  'odf.geom3d.equationLogDimensions': upstreamFact(
    'implemented',
    [`${ODF}/enhancedGeometry.ts`, ODP_FILE],
    'unit-test',
    ['packages/core/tests/odp-dissertation-parity.test.ts'],
    'ODF 1.3 §19.171 logwidth/logheight are logical coordinate-space width/height (not Math.log10).',
  ),
  'odf.geom3d.viewBoxNonUniformAndZeroFallback': upstreamFact(
    'implemented',
    [`${ODF}/enhancedGeometry.ts`, ODP_FILE, `${REND}/html/slides.ts`],
    'unit-test',
    ['packages/core/tests/odp-dissertation-parity.test.ts', T_WAVE18D_ODF],
    'ODF 1.3 §19.145/§19.576 zero viewBox falls back to 21600 and draw:custom-shape stretches non-uniformly with SVG preserveAspectRatio=none.',
  ),
  'odf.p.page1MarginTopPreserved': upstreamFact(
    'implemented',
    [`${REND}/css/paginatedAndPrintRules.ts`],
    'unit-test',
    ['packages/renderer/tests/odt-tabstop-and-page1-margin.test.ts'],
    'ODF/Writer preserves fo:margin-top on the first flow block of document page 1 and collapses top margin on continuation pages 2+.',
  ),
  'odf.tabStops.originAndLineBreakReset': upstreamFact(
    'implemented',
    [`${REND}/html/inlines.ts`, `${REND}/css/mediaAndAnnotationsRules.ts`],
    'unit-test',
    ['packages/renderer/tests/odt-tabstop-and-page1-margin.test.ts'],
    'Left style:tab-stop positions measure from paragraph left origin and restart from the first stop after each hard line break.',
  ),
  'wml.tbl.tblIndOverrideAndSigned': upstreamFact(
    'implemented',
    [`${DOCX}/styles.ts`, `${DOCX}/table.ts`, `${REND}/html/tables.ts`],
    'unit-test',
    ['packages/core/tests/docx-table-dissertation-parity.test.ts'],
    'ECMA-376 §17.4.51/§17.7.6 w:tblInd is signed and direct w:w=0 cancels an inherited style indent.',
  ),
  'wml.tbl.tblWAutoOverridesStyle': upstreamFact(
    'implemented',
    [`${DOCX}/table.ts`, `${DOCX}/styles.ts`],
    'unit-test',
    ['packages/core/tests/docx-table-dissertation-parity.test.ts'],
    'ECMA-376 §17.4.63 direct w:tblW type=auto overrides and does not inherit a style-level dxa/pct width.',
  ),
  'wml.tcPr.noWrapContentBox': upstreamFact(
    'implemented',
    [`${REND}/html/tables.ts`],
    'unit-test',
    ['packages/core/tests/docx-table-dissertation-parity.test.ts'],
    'ECMA-376 §17.4.29/§17.4.9 w:noWrap tests fit against cell content width inside w:tcMar rather than the outer grid edge.',
  ),
  'wml.tblStyle.directTcPrDefaults': upstreamFact(
    'implemented',
    [`${DOCX}/styles.ts`, `${DOCX}/table.ts`],
    'unit-test',
    ['packages/core/tests/docx-table-dissertation-parity.test.ts'],
    'ECMA-376 §17.7.6 a table style direct w:tcPr supplies whole-table cell defaults (shd, tcBorders, tcMar).',
  ),
  'wml.tblCellMar.ignoredPctAndAuto': upstreamFact(
    'implemented',
    [`${DOCX}/styles.ts`, `${DOCX}/table.ts`],
    'unit-test',
    ['packages/core/tests/docx-table-dissertation-parity.test.ts'],
    'ECMA-376 §17.18.90 ST_TblWidth pct and auto values on w:tblCellMar/w:tcMar are ignored as cell padding.',
  ),
  'pdf.filter.jpxMctAndSyccSubsampling': upstreamFact(
    'implemented',
    ['packages/wasm-jpx/src/jpx.rs', 'packages/wasm-jpx/src/index.ts'],
    'unit-test',
    ['packages/wasm-jpx/tests/jpx.test.ts'],
    'ISO/IEC 15444-1 §G.1/§A.6.1 MCT validates matching component geometry/wavelets and sYCC converts to sRGB after upsampling.',
  ),
  'pdf.filter.jpxProgressionPrecinctOrigin': upstreamFact(
    'implemented',
    ['packages/wasm-jpx/src/jpx.rs'],
    'unit-test',
    ['packages/wasm-jpx/tests/jpx.test.ts'],
    'ISO/IEC 15444-1 §B.12.1.3 Eq. B-23 RPCL/PCRL/CPRL subsampled non-zero origin avoids duplicate precinct 0 emission.',
  ),
  'pdf.filter.jpxExplicitColorSpacePlanes': upstreamFact(
    'partial',
    ['packages/wasm-jpx/src/jpx.rs', `${CORE}/formats/pdf/images.ts`],
    'unit-test',
    ['packages/wasm-jpx/tests/jpx.test.ts', T_PDF_CORE],
    'wasm-jpx decodes all subsampled JPX component planes accurately; wiring raw multi-component planes through explicit PDF /DeviceN /ColorSpace tintTransforms in images.ts is tracked as follow-up.',
  ),
  // --- Coverage Wave 24 (518c7f3) OpenType GSUB/GPOS/GDEF & name/post implemented overrides ---
  ...Object.fromEntries(
    [
      'opentype.layout.lookupFlagBits',
      'opentype.gdef.markSetsAndCaretList',
      'opentype.gpos.valueRecordAndAnchorFormats',
      'opentype.gpos.cursiveAndMarkLigatureAnchors',
      'opentype.gsub.scriptLangFeatureResolution',
    ].map((id) => [
      id,
      upstreamFact(
        'implemented',
        ['packages/wasm-shaper/src/index.ts'],
        'unit-test',
        ['packages/wasm-shaper/tests/wasm-shaper.test.ts'],
        'Handled natively by Rustybuzz/HarfBuzz OpenType shaping in wasm-shaper.',
      ),
    ]),
  ),
  'opentype.variation.nameFamilyPrecedence': upstreamFact(
    'implemented',
    [`${CORE}/formats/pdf/embeddedTtf.ts`, `${REND}/fonts.ts`],
    'unit-test',
    [T_PDF_CORE, 'packages/renderer/tests/open-fonts.test.ts'],
    'SFNT name table family resolution and CSS @font-face alias matching implemented.',
  ),
  'opentype.variation.postVersionTwoGlyphNames': upstreamFact(
    'implemented',
    [`${CORE}/formats/pdf/embeddedTtf.ts`],
    'unit-test',
    [T_PDF_CORE],
    'SFNT post v2.0 glyph name resolution implemented for embedded TrueType PDF fonts.',
  ),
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
  const byStatus: Record<FactImplementationStatus, number> = { implemented: 0, partial: 0, unimplemented: 0 };
  let unannotated = 0;
  const usedSpecs = new Set<FactCoverageSpec>();
  for (const [id, set] of allIds) {
    const entry = resolveFactCoverage(set, id);
    if (!entry) {
      unmapped.push(id);
      continue;
    }
    mapped++;
    byKind[entry.verificationKind]++;
    if (entry.implementationStatus === undefined) unannotated++;
    byStatus[entry.implementationStatus ?? 'implemented']++;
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
    byStatus,
    unannotatedFacts: unannotated,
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
