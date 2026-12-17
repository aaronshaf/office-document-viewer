/**
 * Honest per-fact ledger rows replacing the set-level roll-ups added for upstream waves 27–47 (a02b60b and later).
 *
 * Each row was classified by reading the fact (`vendor/office-format-facts/facts/<set>.json`) and then the code path
 * in `packages/core/src` that handles (or does not handle) it:
 *
 * - `implemented`   — a real code path realises the behaviour the fact describes, and a cited test exercises it.
 *                     Non-behavioural facts (chapter roles, cross-references, informative examples, schema listings)
 *                     use `safe-ignore` + `implemented`: nothing for a viewer to do, and the owner file is the parser
 *                     that tolerates the markup they describe.
 * - `partial`       — part of the behaviour exists (parsed but not rendered, exported but not wired into the render
 *                     pipeline, tolerated but not interpreted, ...); the note says which part.
 * - `unimplemented` — no code path. These stay counted in the `unimplemented` ratchet.
 *
 * Out-of-scope sets (ovba, oe376 app parts, dml command monikers) intentionally stay set-level `safe-ignore` rows in
 * `FACT_SET_COVERAGE`. The sets covered here still keep a `FACT_SET_COVERAGE` row (required for every vendored set),
 * but every one of their facts has a row below; `factsLedger.test.ts` enforces that.
 */
import type { FactCoverageSpec, FactImplementationStatus, FactVerificationKind } from './factsLedger.js';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

const CORE = 'packages/core/src';
const PPTX = `${CORE}/formats/pptx`;
const OOXML = `${CORE}/formats/ooxml`;
const DOCX = `${CORE}/formats/docx`;

const PPTX_INDEX = `${PPTX}/index.ts`;
const PPTX_MODERN = `${PPTX}/modern.ts`;
const PPTX_SHAPES = `${PPTX}/shapes.ts`;
const SHOWS = `${OOXML}/presentationShows.ts`;
const MCE = `${OOXML}/mce.ts`;
const ANIMATIONS = `${OOXML}/animations.ts`;
const DRAWING_EXT = `${OOXML}/drawingExtensions.ts`;
const LOCKED_CANVAS = `${OOXML}/lockedCanvasAndContentParts.ts`;
const SMARTART = `${OOXML}/smartArt.ts`;
const OPC = `${CORE}/archive/opc.ts`;
const ZIP = `${CORE}/archive/zip.ts`;
const CFB = `${CORE}/archive/cfb.ts`;
const XML_PARSER = `${CORE}/xml/parser.ts`;
const THEME = `${OOXML}/theme.ts`;
const OPC_SECURITY = `${OOXML}/opcSecurity.ts`;

const DOCX_INDEX = `${DOCX}/index.ts`;
const DOCX_BODY = `${DOCX}/body.ts`;
const DOCX_PARA = `${DOCX}/paragraph.ts`;
const DOCX_RUN = `${DOCX}/run.ts`;
const DOCX_STYLES = `${DOCX}/styles.ts`;
const DOCX_SECTIONS = `${DOCX}/sections.ts`;
const DOCX_WORDEXT = `${DOCX}/wordExtensions.ts`;
const DOCX_MATH = `${DOCX}/math.ts`;
const DOCX_BIB = `${DOCX}/bibliography.ts`;
const DOCX_FIELDS = `${DOCX}/fields.ts`;
const DOCX_NUMBERING = `${DOCX}/numbering.ts`;
const DOCX_DRAWING = `${DOCX}/drawing.ts`;
const DOCX_CHART = `${DOCX}/chart.ts`;
const DOCX_TEXTBOX = `${DOCX}/textbox.ts`;

const T_SPEC = 'tools/validation/src/spec/runSpecCompliance.ts';
const T_PRES = 'packages/core/tests/round26-28-presentations.test.ts';
const T_TRANSITION_AC = 'packages/core/tests/pptx-transition-alternate-content.test.ts';
const T_MODERN_PML = 'packages/core/tests/wave21d-odf14-pml-modern.test.ts';
const T_R30_SEC = 'packages/core/tests/facts-r30-security-mce-units.test.ts';
const T_R31_OOXML = 'packages/core/tests/facts-r31-ooxml.test.ts';
const T_CFB = 'packages/core/tests/wave18f-ole2-cfb.test.ts';
const T_WAVE_SCOPE_20_24_25 = 'packages/core/tests/wave-scope-20-24-25.test.ts';
const T_W19 = 'packages/core/tests/wave19-dml-smartart-core-ext.test.ts';
const T_W20 = 'packages/core/tests/wave20-dml-locked-canvas-w14-contentpart.test.ts';
const T_W21B = 'packages/core/tests/wave21b-wml-shared-facts.test.ts';
const T_W21C = 'packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts';
const T_W25A = 'packages/core/tests/wave25a-ms-docx-extensions.test.ts';
const T_W25B = 'packages/core/tests/wave25b-dml-model3d-sketchy-ink.test.ts';
const T_W26B = 'packages/core/tests/wave26b-wml-drawing-chart16-ext.test.ts';
const T_SMARTART = 'packages/core/tests/smartart-and-guides.test.ts';
const T_ROUND4 = 'packages/core/tests/unit/docx-ecma376-round4.test.ts';
const T_ECMA = 'packages/core/tests/unit/docx-ecma376-compliance.test.ts';
const T_FIDELITY = 'packages/core/tests/unit/ooxml-p1-fidelity.test.ts';
const T_WAVE14 = 'packages/core/tests/unit/docx-wave14-ooxml.test.ts';
const T_MATH_ORACLE = 'packages/core/tests/oracles/math.oracle.test.ts';
const T_OPC_ORACLE = 'packages/core/tests/oracles/opc.oracle.test.ts';
const T_XML_ORACLE = 'packages/core/tests/oracles/xml-parser.oracle.test.ts';
const T_SECTIONS_ORACLE = 'packages/core/tests/oracles/sections.oracle.test.ts';
const T_THEME_ORACLE = 'packages/core/tests/oracles/theme.oracle.test.ts';
const T_ZIP_ORACLE = 'packages/core/tests/oracles/zip.oracle.test.ts';
const T_FIELDS_ORACLE = 'packages/core/tests/oracles/fields.oracle.test.ts';
const T_STYLES_ORACLE = 'packages/core/tests/oracles/styles.oracle.test.ts';
const T_CHART_ORACLE = 'packages/core/tests/oracles/chart.oracle.test.ts';
const T_DECRYPT = 'packages/core/tests/wave21c-pdf-opc-offcrypto.test.ts';

type Row = readonly [status: FactImplementationStatus, note: string] | readonly [status: FactImplementationStatus, note: string, opts: RowOpts];

interface RowOpts {
  readonly owners?: readonly string[];
  readonly tests?: readonly string[];
  readonly kind?: FactVerificationKind;
}

interface SetDefaults {
  readonly owners: readonly string[];
  readonly tests: readonly string[];
  readonly kind: FactVerificationKind;
}

const I = 'implemented' as const;
const P = 'partial' as const;
const U = 'unimplemented' as const;

/** Non-behavioural fact: nothing for a viewer to do; ignoring is the correct behaviour. */
const INFO: RowOpts = { kind: 'safe-ignore' };

const INFO_NOTE = 'Non-behavioural fact (chapter role, cross-reference or informative text); nothing for a viewer to do.';

/** Expand a per-set table into FactCoverageSpec rows. Unimplemented rows verify by spec clause unless they say otherwise. */
function rows(defaults: SetDefaults, table: Readonly<Record<string, Row>>): Record<string, FactCoverageSpec> {
  const out: Record<string, FactCoverageSpec> = {};
  for (const [id, row] of Object.entries(table)) {
    const [status, note, opts] = row.length === 3 ? row : [row[0], row[1], undefined];
    // No code path: the spec clause (plus the harness) is the only verification unless the row cites something specific.
    const noCode = status === 'unimplemented';
    out[id] = {
      ownerFiles: opts?.owners ?? defaults.owners,
      verificationKind: noCode ? (opts?.kind ?? (defaults.kind === 'safe-ignore' ? 'safe-ignore' : 'spec-clause')) : (opts?.kind ?? defaults.kind),
      verifiedBy: noCode ? (opts?.tests ?? [T_SPEC]) : (opts?.tests ?? defaults.tests),
      implementationStatus: status,
      notes: note,
    };
  }
  return out;
}

const info = (note = INFO_NOTE): Row => [I, note, INFO];

// ---------------------------------------------------------------------------
// MS-PPTX §3.3 sections example (upstream 9d9812a)
// ---------------------------------------------------------------------------

const PML_SECTIONS = rows(
  { owners: [PPTX_INDEX], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'pml.pptxSectEx.chapterRole': info(),
    'pml.pptxSectEx.presentationHost': [U, 'presentation.xml extLst is never read, so the p14:sectionLst extension is not extracted.'],
    'pml.pptxSectEx.elidedSections': info('The parser walks real element lists and never requires ellipsis placeholder nodes.'),
    'pml.pptxSectEx.canonicalSlideIds': [P, 'p:sldIdLst is read in deck order through r:id; the numeric p:sldId/@id is not retained on the slide IR, so section membership by id cannot be resolved.', { tests: [T_PRES], kind: 'unit-test' }],
    'pml.pptxSectEx.extShell': [P, 'Unknown presentation ext URIs are skipped without error, but the sections ext URI {521415D9-36F7-43E2-AB2F-B90AF26B5E84} is never dispatched to a parser.'],
    'pml.pptxSectEx.sectionLstRoot': [U, 'p14:sectionLst is not parsed; no section tree exists on the presentation IR.'],
    'pml.pptxSectEx.sectionName': [U, 'Section names are not surfaced.'],
    'pml.pptxSectEx.sectionStableId': [U, 'Section ids are not read.'],
    'pml.pptxSectEx.sectionSlideList': [U, 'p14:sldIdLst membership is not cross-checked against the canonical slide list.'],
    'pml.pptxSectEx.introductionMembership': [U, 'Single-slide sections are not represented.'],
    'pml.pptxSectEx.contentMembership': [U, 'No section navigator is built from membership ids.'],
    'pml.pptxSectEx.conclusionMembership': [U, 'Section labels are not applied to slides; slide order comes from sldIdLst only.'],
    'pml.pptxSectEx.clauseTwoAnchor': info(),
    'pml.pptxSectEx.saveSubsetFonts': info('Font subsetting is an authoring setting; the viewer neither reads it nor couples any behaviour to section parsing.'),
    'pml.pptxSectEx.prefixBindings': [I, 'Namespace prefixes are bound by the XML parser before any element dispatch, so p14 children resolve by URI.', { owners: [XML_PARSER], tests: [T_XML_ORACLE], kind: 'unit-test' }],
    'pml.pptxSectEx.idVsRel': [P, 'Slide id/r:id → part path resolution is implemented in parsePptx; attaching section labels to that map is not.', { tests: [T_PRES], kind: 'unit-test' }],
    'pml.pptxSectEx.distinctFromZoom': [P, 'Section zoom objects are parsed by parsePmlZoomAndTracks (exported library API) independently of sections, which are not parsed at all.', { owners: [PPTX_MODERN], tests: [T_MODERN_PML], kind: 'unit-test' }],
    'pml.pptxSectEx.emptySectionList': [I, 'Missing section metadata is the only case handled: every slide appears in one flat deck.', { tests: [T_PRES], kind: 'unit-test' }],
    'pml.pptxSectEx.authoringInvariant': info('Sections are never built, so slides are never duplicated across sections.'),
    'pml.pptxSectEx.viewerChecklist': [U, 'The §3.3 three-section scenario cannot be reproduced; sectionLst is not parsed.'],
  },
);

// ---------------------------------------------------------------------------
// MS-PPTX §3.4 slide show structure example (upstream 9d9812a)
// ---------------------------------------------------------------------------

const NO_SHOW_EVENTS = 'Recorded slide-show telemetry (laser traces, show events) is not parsed; slide extLst is skipped.';

const PML_SLIDESHOW = rows(
  { owners: [PPTX_INDEX, SHOWS], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'pml.pptxShowEx.chapterRole': info(),
    'pml.pptxShowEx.slideHost': [U, NO_SHOW_EVENTS],
    'pml.pptxShowEx.elidedSections': info('The parser walks real element lists and never requires ellipsis placeholder nodes.'),
    'pml.pptxShowEx.mediaPictureAnchor': [U, 'Media play/pause/seek scripts keyed to a picture shape id are not interpreted; there is no media playback.'],
    'pml.pptxShowEx.rectangleTrigger': [U, 'triggerEvt objId → cNvPr id mapping is not built.'],
    'pml.pptxShowEx.laserExtShell': [P, 'Unknown slide ext payloads are skipped without error; the laser extension is never interpreted.'],
    'pml.pptxShowEx.showEvtExtShell': [P, 'Unknown slide ext payloads are skipped without error; the show-events extension is never interpreted.'],
    'pml.pptxShowEx.traceSegments': [U, 'Laser tracePtLst strokes are not replayed.'],
    'pml.pptxShowEx.tracePointFields': [U, 'Trace point (x, y, t) fields are not read.'],
    'pml.pptxShowEx.laserHideSentinel': [U, 'Laser hide sentinel is not read.'],
    'pml.pptxShowEx.firstTraceTimeline': [U, 'Laser trace EMU/millisecond timeline is not replayed.'],
    'pml.pptxShowEx.secondTraceTimeline': [U, 'Multiple disjoint laser strokes are not supported.'],
    'pml.pptxShowEx.showEvtOrdering': [U, 'Recorded show events are not replayed.'],
    'pml.pptxShowEx.triggerEvt': [U, 'Interactive rehearsal trigger events are not interpreted.'],
    'pml.pptxShowEx.playEvt': [U, 'Media play events are not interpreted.'],
    'pml.pptxShowEx.pauseEvt': [U, 'Media pause events are not interpreted.'],
    'pml.pptxShowEx.seekEvt': [U, 'Media seek events are not interpreted.'],
    'pml.pptxShowEx.resumeAndStop': [U, 'Scripted resume/stop timing is not reproduced.'],
    'pml.pptxShowEx.clauseTwoAnchors': info(),
    'pml.pptxShowEx.viewerChecklist': [U, 'The §3.4 recorded-slideshow scenario cannot be reproduced.'],
  },
);

// ---------------------------------------------------------------------------
// MS-PPTX §3.2 media structure example (upstream 2d08465)
// ---------------------------------------------------------------------------

const NO_MEDIA_EXT = 'p14:media extension (trim, fade, bookmarks) is not read; only the poster frame renders, as an ordinary picture.';

const PML_MEDIA = rows(
  { owners: [PPTX_INDEX, PPTX_SHAPES], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'pml.pptxMediaEx.chapterRole': info(),
    'pml.pptxMediaEx.picHost': [P, 'Media pictures are found in spTree and drawn from their poster blip; the p14:media extension on nvPr is not read.'],
    'pml.pptxMediaEx.elidedSections': info('The parser walks real element lists and never requires ellipsis placeholder nodes.'),
    'pml.pptxMediaEx.shapeIdentity': [P, 'cNvPr id and name are read for every shape; no show-event layer consumes them for media.'],
    'pml.pptxMediaEx.aspectLock': info('Read-only viewer: pictures are never resized interactively, so aspect locks have no effect.'),
    'pml.pptxMediaEx.isoVideoLink': [U, 'a:videoFile link relationships are not resolved; the video source is never loaded.'],
    'pml.pptxMediaEx.extShell': [P, 'Unknown nvPr ext URIs are skipped without error; the p14 media ext URI is never dispatched.'],
    'pml.pptxMediaEx.mediaEmbedRel': [U, 'p14:media r:embed is not followed.'],
    'pml.pptxMediaEx.embedVsLinkSplit': [U, 'Neither the embed nor the link media relationship is read.'],
    'pml.pptxMediaEx.trimWindow': [U, NO_MEDIA_EXT],
    'pml.pptxMediaEx.trimUnits': [U, NO_MEDIA_EXT],
    'pml.pptxMediaEx.fadeIn': [U, NO_MEDIA_EXT],
    'pml.pptxMediaEx.bookmarkList': [U, NO_MEDIA_EXT],
    'pml.pptxMediaEx.bookmarkTiming': [U, 'Bookmark times are not read, so seek targets cannot resolve.'],
    'pml.pptxMediaEx.mediaPartRole': [U, 'Standalone media parts resolved through r:embed are not loaded.'],
    'pml.pptxMediaEx.distinctFromCatalog': info(),
    'pml.pptxMediaEx.prefixBindings': [I, 'Namespace prefixes are bound by the XML parser before element dispatch.', { owners: [XML_PARSER], tests: [T_XML_ORACLE], kind: 'unit-test' }],
    'pml.pptxMediaEx.emptyBookmarkList': info('No bookmark list is read, so an empty or omitted list can never be mistaken for an error.'),
    'pml.pptxMediaEx.slideshowInteraction': [U, 'No show-event scripts are interpreted, so cNvPr id stability across media and events is moot.'],
    'pml.pptxMediaEx.viewerChecklist': [P, 'The poster frame renders as a picture; playback, trim, fade and bookmarks of the §3.2 scenario are absent.'],
  },
);

// ---------------------------------------------------------------------------
// ECMA-376 §19.6 slide synchronization (upstream b362062)
// ---------------------------------------------------------------------------

const SYNC_SKIPPED = 'slideUpdateInfo parts are never opened; slides render as stored and the viewer never contacts a slide server.';

const PML_SYNC = rows(
  { owners: [PPTX_INDEX, OPC], tests: [T_SPEC], kind: 'safe-ignore' },
  {
    'ecma.pmlSync.chapterRole': [I, 'Static renderers may ignore sync metadata; slides draw without it.'],
    'ecma.pmlSync.partCardinality': [I, SYNC_SKIPPED],
    'ecma.pmlSync.partContentType': [I, SYNC_SKIPPED],
    'ecma.pmlSync.slideImplicitRel': [I, SYNC_SKIPPED],
    'ecma.pmlSync.internalOnly': [I, 'The slideUpdateInfo relationship is never followed, so an out-of-package URI is never fetched.'],
    'ecma.pmlSync.serverLocationRel': [I, 'The server location relationship is never resolved or fetched (zero-server viewer).'],
    'ecma.pmlSync.allowedRelationships': [I, 'Relationships on slideUpdateInfo parts are never read, so unexpected ones are ignored.'],
    'ecma.pmlSync.sldSyncPrRole': [I, 'sldSyncPr attributes are not parsed; no nested payload is expected or read.'],
    'ecma.pmlSync.serverSldId': [I, 'serverSldId is not read; no server comparison is performed.'],
    'ecma.pmlSync.serverSldModifiedTime': [I, 'serverSldModifiedTime is not read; no freshness comparison is performed.'],
    'ecma.pmlSync.clientInsertedTime': [I, 'clientInsertedTime is not surfaced or used to schedule polling.'],
    'ecma.pmlSync.identityPairing': [I, 'Slides are never matched to server copies.'],
    'ecma.pmlSync.typicalZipLayout': [I, 'Parts are found through relationships (never hard-coded slideUpdateInfo paths).', { owners: [OPC], tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'ecma.pmlSync.applicationDefinedBehavior': [I, 'The viewer never saves, so it cannot strip or rewrite sync metadata.'],
    'ecma.pmlSync.distinctFromHtmlPub': [I, 'Per-slide server URLs and deck-level HTML publish relationships are both left unread, so they cannot be confused.'],
    'ecma.pmlSync.dateTimeDatatype': [I, 'Sync timestamps are not parsed.'],
    'ecma.pmlSync.slidePartInGraph': [I, 'Slide shapes parse without opening slideUpdateInfo.'],
    'ecma.pmlSync.noEcma376OtherRels': [I, 'Relationships on sync parts are never read.'],
    'ecma.pmlSync.zeroOrOnePerSlide': [I, 'Absence of slideUpdateInfo is normal; nothing is synthesized.'],
    'ecma.pmlSync.viewerChecklist': [I, 'Read-only viewer: nothing is saved, so sync metadata is never stripped.'],
  },
);

// ---------------------------------------------------------------------------
// MS-PPTX §3.1 slide transition example (upstream d97233b)
// ---------------------------------------------------------------------------

const TRANSITION_OWNERS = [PPTX_INDEX, MCE] as const;
const TRANSITION_TESTS = [T_TRANSITION_AC, T_PRES] as const;
const NOT_PLAYED = 'Transitions are parsed into the slide IR (kind, speed, duration) but never played by the renderer.';

const PML_TRANSITION = rows(
  { owners: TRANSITION_OWNERS, tests: TRANSITION_TESTS, kind: 'unit-test' },
  {
    'pml.pptxTransEx.chapterRole': info(),
    'pml.pptxTransEx.slideHost': [I, 'parseTransition locates mc:AlternateContent among slide-level children (not inside shape trees).'],
    'pml.pptxTransEx.elidedSections': info('The parser walks real element lists and never requires ellipsis placeholder nodes.'),
    'pml.pptxTransEx.alternateContentShell': [I, 'AlternateContent is resolved before transition children are read; Choice and Fallback are never merged.'],
    'pml.pptxTransEx.choiceRequiresP14': [I, 'A Choice is taken only when every Requires prefix binds to an understood namespace (p14 is understood).'],
    'pml.pptxTransEx.choiceTransitionPayload': [I, 'The ISO attributes (spd) are read from the wrapper and the extension child name (e.g. ripple) becomes the transition kind.'],
    'pml.pptxTransEx.durSemantics': [I, 'p14:dur (milliseconds) overrides the spd preset duration.'],
    'pml.pptxTransEx.durExampleValue': [I, 'p14:dur is interpreted as milliseconds (2000 → 2000 ms).'],
    'pml.pptxTransEx.spdSlowCompanion': [I, 'Without p14:dur (or with a malformed one) the spd preset gives the duration; with both, dur wins.'],
    'pml.pptxTransEx.rippleDirectionLd': [P, 'The ripple kind is recorded, but its dir token (ST_TransitionCornerAndCenterDirectionType) is not mapped to origin geometry.'],
    'pml.pptxTransEx.fallbackBranch': [I, 'When the Choice is not selectable, the Fallback transition is used.'],
    'pml.pptxTransEx.fallbackFadeChild': [I, 'The Fallback p:fade child becomes the transition kind.'],
    'pml.pptxTransEx.branchExclusivity': [I, 'Exactly one branch is selected by MCE resolution; effects are never combined.'],
    'pml.pptxTransEx.isoHostSection': [I, 'Parsing starts from the ISO p:transition element and layers p14 attributes when namespaces resolve.'],
    'pml.pptxTransEx.distinctFromCatalog': info(),
    'pml.pptxTransEx.prefixBindings': [I, 'MCE resolution runs on a shell that keeps the slide root xmlns declarations, so prefixes bind as in the document.'],
    'pml.pptxTransEx.rippleVsDefaultCenter': [U, 'The ripple dir token is not interpreted, so neither an explicit token nor the default centre is applied.', {}],
    'pml.pptxTransEx.extensionDurOnWrapper': [P, NOT_PLAYED],
    'pml.pptxTransEx.compatibilityRequirement': info('Authoring rule (ship a Fallback transition); a read-only viewer follows it only when present.'),
    'pml.pptxTransEx.viewerChecklist': [P, `Branch selection and duration are implemented. ${NOT_PLAYED}`],
  },
);

// ---------------------------------------------------------------------------
// MS-PPTX transitions / media extension catalogue (p14/p15/p159)
// ---------------------------------------------------------------------------

const PML_TRANSITIONS_MEDIA_EXT = rows(
  { owners: [PPTX_INDEX, SHOWS, ANIMATIONS], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'pml.pptxExt.transitionChoiceFallback': [I, 'Choice/Fallback selection by understood namespace is implemented for slide transitions.', { owners: TRANSITION_OWNERS, tests: TRANSITION_TESTS, kind: 'unit-test' }],
    'pml.pptxExt.transitionCatalog': [P, 'The transition element name is recorded as the kind (ISO and p14/p15/p159 alike); no per-effect attribute sets or visuals exist.', { tests: [T_TRANSITION_AC], kind: 'unit-test' }],
    'pml.pptxExt.transitionParams': [P, 'Only spd, advClick, advTm and p14:dur are read; per-type attribute defaults are not applied.', { tests: TRANSITION_TESTS, kind: 'unit-test' }],
    'pml.pptxExt.transitionEnumValues': [U, 'Direction/pattern attribute tokens are not read, so none are validated.'],
    'pml.pptxExt.timeOffsetAndBounce': [P, 'Click-step timing (p:timing) is parsed for build animations; bounceEnd/presetBounceEnd time offsets are not interpreted.', { owners: [ANIMATIONS] }],
    'pml.pptxExt.contentPartBwMode': [P, 'Content-part ink fallback pictures are selected; bwMode is not applied to their drawing.', { owners: [PPTX_SHAPES], tests: [T_W25B], kind: 'unit-test' }],
    'pml.pptxExt.presetTransitionP15': [P, 'The p15:prstTrans element name is recorded as the kind; the preset-name table and invX/invY are not applied.', { tests: [T_TRANSITION_AC], kind: 'unit-test' }],
    'pml.pptxExt.morphTransition': [P, 'A p159:morph transition is recorded by name; the option (matching granularity) is not read and no morph is computed.', { tests: [T_TRANSITION_AC], kind: 'unit-test' }],
    'pml.pptxExt.morphFallback': [I, 'When the Choice namespace is not understood the plain Fallback transition is used instead of the morph.', { owners: TRANSITION_OWNERS, tests: TRANSITION_TESTS, kind: 'unit-test' }],
    'pml.pptxExt.mediaElement': [U, 'p14:media (r:link/r:embed resolution, trim, fade, bookmarks) is not read.'],
    'pml.pptxExt.mediaTrimFadeBookmarks': [U, 'The media bookmark table is not built.'],
    'pml.pptxExt.mediaCtrlsAndNarration': [U, 'p14:media control visibility and isNarration are not read.'],
    'pml.pptxExt.showEventRecords': [U, 'Show-event records are not read or replayed.'],
    'pml.pptxExt.showImageAndBrowseProps': [P, 'p:showPr browse mode is parsed (resolveShowMode); showStatus and defaultImageDpi are not read.', { owners: [PPTX_INDEX, SHOWS], tests: [T_PRES], kind: 'unit-test' }],
    'pml.pptxExt.laserTrace': [U, 'Laser trace dots are not drawn.'],
    'pml.pptxExt.creationAndModIds': [U, 'p14:creationId / modId are not read; they are opaque change-tracking ids.', { kind: 'safe-ignore' }],
    'pml.pptxExt.sectionList': [U, 'p14:sectionLst is not parsed; no section tree is built.'],
    'pml.pptxExt.chartTrackingAndDesignFlags': [U, 'Chart tracking and designElem flags are not read.', { kind: 'safe-ignore' }],
    'pml.pptxExt.viewerChecklist': [P, 'Fallback ordering for transitions is implemented; the remaining p14/p15/p16/p159 elements are ignored safely.', { owners: TRANSITION_OWNERS, tests: TRANSITION_TESTS, kind: 'unit-test' }],
  },
);

// ---------------------------------------------------------------------------
// MS-PPTX part extensions registry
// ---------------------------------------------------------------------------

const PML_EXT_REGISTRY = rows(
  { owners: [PPTX_INDEX, MCE], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'pml.pptxExtReg.carriageRules': [P, 'Unknown ext children are skipped without discarding the host element (the viewer never rewrites them, so there is nothing to keep intact); matching is by element name rather than the host+uri pair.'],
    'pml.pptxExtReg.transitionAndAnimationChoices': [P, 'Transitions are matched by element name inside AlternateContent and the understood branch preferred; timing extension choices are not resolved.', { tests: TRANSITION_TESTS, kind: 'unit-test' }],
    'pml.pptxExtReg.contentPartAndInk': [I, 'Ink content-part Choices fall back to the Fallback picture rather than dropping the group.', { owners: [PPTX_SHAPES], tests: [T_W25B], kind: 'unit-test' }],
    'pml.pptxExtReg.mediaAndTracksExt': [P, 'p188 tracksInfo caption/revision tracks are parsed by parsePmlZoomAndTracks (exported library API); media ext control visibility is not read.', { owners: [PPTX_MODERN], tests: [T_MODERN_PML], kind: 'unit-test' }],
    'pml.pptxExtReg.sectionExt': [U, 'The single presentation-level sections ext is not parsed; slides always form one unsectioned list.'],
    'pml.pptxExtReg.slideShowExt': [U, 'Show-level laser colour and slide-level laser traces/show events are not read.'],
    'pml.pptxExtReg.imageExt': [U, 'presentationPr image settings (dpi, discard flag) are not read.'],
    'pml.pptxExtReg.mathExt': [P, 'Math children in drawing content are drawing-level payloads; the AlternateContent picture fallback is used, equations are not rendered from p:ext.', { owners: [PPTX_SHAPES] }],
    'pml.pptxExtReg.changeTrackingIdExt': [U, 'Shape modId and slide creationId are not read.', { kind: 'safe-ignore' }],
    'pml.pptxExtReg.commentExt': [P, 'Modern comment threads (author, parent, replies) are parsed and wired into slide.comments; the slide-level Office 365 comment relationship is read only by the exported zoom/tracks parser.', { owners: [PPTX_MODERN, PPTX_INDEX], tests: [T_MODERN_PML], kind: 'unit-test' }],
    'pml.pptxExtReg.guideExt': [U, 'Layout/master/handout/notes guide lists (sldGuideLst, notesGuideLst) are not read.'],
    'pml.pptxExtReg.chartAndOfficeAppExt': [P, 'Chart ext payloads (c14/c16/cs styles) are parsed in the chart pipeline; the presentation-wide tracking flag and web extension references are not read.', { owners: [PPTX_MODERN], tests: [T_W19], kind: 'unit-test' }],
    'pml.pptxExtReg.narrationExt': [U, 'isNarration is not read.'],
    'pml.pptxExtReg.zoomChoices': [P, 'Section, slide and summary zoom objects are parsed by the exported parsePmlZoomAndTracks and fall back to their stated picture/group when rendered; it is not wired into the parse pipeline.', { owners: [PPTX_MODERN], tests: [T_MODERN_PML], kind: 'unit-test' }],
    'pml.pptxExtReg.viewModeAndDesignExt': [U, 'The read-only recommendation and design-element flag are not read.', { kind: 'safe-ignore' }],
    'pml.pptxExtReg.classificationAndDesignerExt': [U, 'Classification label and designer ext children are not read.', { kind: 'safe-ignore' }],
    'pml.pptxExtReg.designerTagsExt': [U, 'Designer tags on slide-list entries are not read.', { kind: 'safe-ignore' }],
    'pml.pptxExtReg.viewerChecklist': [P, 'GUID alone never selects a reader and unknown ext blocks are skipped safely; most registered payloads are not interpreted.'],
  },
);

// ---------------------------------------------------------------------------
// WML: paragraphs, runs, main story, document background, MS-DOCX glow/stylistic examples
// ---------------------------------------------------------------------------

const WML_PARA_OWNERS = [DOCX_PARA, DOCX_RUN, DOCX_BODY] as const;

const WML_PARAGRAPHS = rows(
  { owners: WML_PARA_OWNERS, tests: [T_ECMA], kind: 'unit-test' },
  {
    'ecma.wmlParaRun.chapterRole': info(),
    'ecma.wmlParaRun.textInManyContexts': [I, 'Cell, textbox, header/footer and note paragraphs all go through the same paragraph parser.', { owners: [DOCX_PARA, `${DOCX}/table.ts`, DOCX_TEXTBOX] }],
    'ecma.wmlParaRun.paragraphAsBasis': info(),
    'ecma.wmlParaRun.blockLevelUnit': [I, 'Each w:p becomes a paragraph block before inline runs are laid out.'],
    'ecma.wmlParaRun.paragraphElementRef': info(),
    'ecma.wmlParaRun.pPrContainer': [I, 'pPr is resolved once per paragraph (style cascade plus direct properties) before runs are iterated.', { owners: [DOCX_PARA, DOCX_STYLES], tests: [T_STYLES_ORACLE] }],
    'ecma.wmlParaRun.pPrPropertyCategories': [I, 'Active pPr children (spacing, indentation, borders, tabs, pagination) map to paragraph box properties.'],
    'ecma.wmlParaRun.justificationIsParagraphLevel': [I, 'w:jc is read from the merged paragraph properties only, never from run properties.'],
    'ecma.wmlParaRun.pPrStyleHook': [I, 'The referenced paragraph style is merged first, then explicit pPr children overlay it.', { owners: [DOCX_STYLES, DOCX_PARA], tests: [T_STYLES_ORACLE] }],
    'ecma.wmlParaRun.runGrouping': info(),
    'ecma.wmlParaRun.runElementRef': info(),
    'ecma.wmlParaRun.rPrContainer': [I, 'Run properties merge docDefaults, paragraph style, linked character style and direct rPr.', { owners: [DOCX_RUN, DOCX_STYLES], tests: [T_STYLES_ORACLE] }],
    'ecma.wmlParaRun.rPrPropertyExamples': [I, 'rPr tokens (bold, italic, underline, colour, size, font, effects) map to run style fields consumed by the renderer.'],
    'ecma.wmlParaRun.characterFormattingOnRun': [I, 'Run decorations stay on the run; they are not promoted to paragraph scope.'],
    'ecma.wmlParaRun.paragraphMarkRPr': [P, 'The paragraph-mark rPr styles the list marker and empty-paragraph line height; it is not merged beneath every run in the paragraph.'],
    'ecma.wmlParaRun.runContentSet': [I, 'Run children are walked in document order and dispatched to text, tab, break, sym, field and drawing handlers.', { tests: [T_ROUND4, T_WAVE14] }],
    'ecma.wmlParaRun.textElement': [I, 'w:t text is read verbatim.', { tests: [T_ROUND4] }],
    'ecma.wmlParaRun.xmlSpaceSignificance': [I, 'Leading/trailing spaces are never trimmed from w:t; xml:space="preserve" content survives to layout and text export.', { tests: [T_R31_OOXML] }],
    'ecma.wmlParaRun.multipleRunsPerParagraph': [I, 'Run boundaries do not break lines; only br and break-like content does.'],
    'ecma.wmlParaRun.hyperlinkSiblingRuns': [I, 'Runs inside w:hyperlink use the same paragraph properties as bare runs.', { tests: [T_ECMA] }],
    'ecma.wmlParaRun.fieldRuns': [I, 'Complex and simple fields are evaluated before run shaping so pagination sees stable text.', { owners: [DOCX_FIELDS, DOCX_RUN], tests: [T_FIELDS_ORACLE] }],
    'ecma.wmlParaRun.breakRunContent': [I, 'w:br is handled inside paragraph line layout rather than starting a new block.', { tests: [T_ROUND4] }],
    'ecma.wmlParaRun.tabRunContent': [I, 'Tab runs combine with pPr tab stops during horizontal layout.', { tests: [T_WAVE14] }],
    'ecma.wmlParaRun.drawingInline': [I, 'Inline w:drawing extents are carried into line layout.', { owners: [DOCX_RUN, DOCX_DRAWING], tests: [T_ECMA] }],
    'ecma.wmlParaRun.symRunContent': [I, 'w:sym is decoded through its font to a glyph.', { tests: [T_FIDELITY] }],
    'ecma.wmlParaRun.ctParagraphType': info(),
    'ecma.wmlParaRun.ctRunType': info(),
    'ecma.wmlParaRun.ctTextType': info(),
    'ecma.wmlParaRun.runsChapterRef': info(),
    'ecma.wmlParaRun.runContentChapterRef': info(),
    'ecma.wmlParaRun.paragraphsChapterRef': info(),
    'ecma.wmlParaRun.layeredFormattingModel': [I, 'Run bold never reaches paragraph borders and jc is never read from rPr; the property layers are separate.', { owners: [DOCX_STYLES, DOCX_PARA, DOCX_RUN], tests: [T_STYLES_ORACLE] }],
    'ecma.wmlParaRun.stylePipeline': [I, 'styles.xml is loaded before body paragraphs are parsed.', { owners: [DOCX_INDEX, DOCX_STYLES] }],
    'ecma.wmlParaRun.tableCellParagraphs': [I, 'Table layout nests standard paragraph layout for cell content.', { owners: [`${DOCX}/table.ts`, DOCX_PARA] }],
    'ecma.wmlParaRun.textboxParagraphs': [I, 'txbxContent paragraphs run through the same paragraph parser after shape transforms resolve.', { owners: [DOCX_TEXTBOX, DOCX_PARA], tests: ['packages/core/tests/unit/docx-textboxes.test.ts'] }],
    'ecma.wmlParaRun.emptyRunAllowed': [P, 'Empty runs are tolerated; carrying property changes forward through them is not modelled.'],
    'ecma.wmlParaRun.revisionIdsOnP': [I, 'rsid attributes are ignored by layout.'],
    'ecma.wmlParaRun.informativeIllustrations': info(),
    'ecma.wmlParaRun.runInnerOrder': [P, 'Inline content keeps run order; shaping buffers are split at run boundaries only where formatting differs.'],
    'ecma.wmlParaRun.numberingHooks': [I, 'Numbering definitions resolve before the first-line indent of list paragraphs is measured.', { owners: [DOCX_NUMBERING, DOCX_PARA], tests: ['packages/core/tests/oracles/numbering.oracle.test.ts'] }],
  },
);

const WML_MAIN_STORY = rows(
  { owners: [DOCX_BODY, DOCX_SECTIONS, DOCX_INDEX], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'ecma.wmlMainStory.categoryRole': [I, 'The main document part is the primary narrative surface.', { tests: [T_ECMA], kind: 'unit-test' }],
    'ecma.wmlMainStory.twoInformationKinds': [I, 'Stylesheet and numbering parts are loaded separately from story parts.', { tests: [T_ECMA], kind: 'unit-test' }],
    'ecma.wmlMainStory.storyDefinition': info(),
    'ecma.wmlMainStory.propertiesAppliedToStories': [I, 'Styles and numbering load before any story (body, headers, footers, notes) is flowed.', { tests: [T_ECMA], kind: 'unit-test' }],
    'ecma.wmlMainStory.mainStoryLocation': [I, 'Pagination and section logic start at w:document/w:body.', { tests: [T_ECMA], kind: 'unit-test' }],
    'ecma.wmlMainStory.bodyEditingSurface': info(),
    'ecma.wmlMainStory.blockLevelMarkup': [I, 'Body children are iterated as a mixed list of paragraphs, tables, SDTs and other block containers.', { tests: [T_ECMA], kind: 'unit-test' }],
    'ecma.wmlMainStory.paragraphInBodyIsMainStory': info(),
    'ecma.wmlMainStory.documentRoot': info(),
    'ecma.wmlMainStory.conformanceAttribute': [U, 'w:document/@w:conformance is not read; the reader is tolerant of both Transitional and Strict.'],
    'ecma.wmlMainStory.strictConformanceLiteral': [P, 'The strict literal is not read; Strict namespaces are not specially handled.'],
    'ecma.wmlMainStory.minimalShell': [I, 'A w:document without a w:body is rejected as MALFORMED_XML rather than treated as a complete (empty) story.', { tests: [T_ECMA], kind: 'unit-test' }],
    'ecma.wmlMainStory.auxiliaryStoriesContrast': [I, 'Headers, footers, notes and comments are parsed from their own part roots, not merged into the main flow.', { tests: [T_ECMA], kind: 'unit-test' }],
    'ecma.wmlMainStory.backgroundSiblingOfBody': [I, 'w:background is read as a sibling of w:body and drives the page backdrop.', { owners: [DOCX_SECTIONS], tests: [T_SECTIONS_ORACLE], kind: 'unit-test' }],
    'ecma.wmlMainStory.ctDocumentSchema': info(),
    'ecma.wmlMainStory.ctBodySchema': info(),
    'ecma.wmlMainStory.sectionPropertiesTail': [I, 'The trailing body sectPr gives the last section page size and margins.', { owners: [DOCX_SECTIONS, DOCX_BODY], tests: [T_SECTIONS_ORACLE], kind: 'unit-test' }],
    'ecma.wmlMainStory.partRelationship': [I, 'The main document is found through the officeDocument package relationship before auxiliary parts.', { owners: [DOCX_INDEX, OPC], tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'ecma.wmlMainStory.renditionPipeline': [I, 'Styles and numbering resolve once per package and apply to main and auxiliary stories.', { tests: [T_ECMA], kind: 'unit-test' }],
    'ecma.wmlMainStory.informativeExamples': info(),
  },
);

const WML_BACKGROUND = rows(
  { owners: [DOCX_SECTIONS, DOCX_INDEX], tests: [T_SECTIONS_ORACLE], kind: 'unit-test' },
  {
    'ecma.wmlBackground.pageWideScope': [I, 'The document background colour is applied to every page canvas.'],
    'ecma.wmlBackground.fillTypes': [I, 'Themed/RGB attributes resolve; w:drawing supplies gradient or blip fills when present.', { tests: [T_WAVE_SCOPE_20_24_25] }],
    'ecma.wmlBackground.drawingChild': [I, 'The w:background/w:drawing child is parsed for DrawingML fills on the page canvas.', { tests: [T_WAVE_SCOPE_20_24_25] }],
    'ecma.wmlBackground.colorAttribute': [I, 'w:color is read as #rrggbb; auto, malformed or missing colours give no background.'],
    'ecma.wmlBackground.themeColorWins': [I, 'A resolvable themeColor wins over w:color.'],
    'ecma.wmlBackground.noColorMeansNone': [I, 'A missing, auto or malformed colour yields no background.'],
    'ecma.wmlBackground.themeColorReference': [I, 'The theme is loaded before the themed background is resolved.'],
    'ecma.wmlBackground.themeTint': [I, 'themeTint is applied through the shared colour resolver.', { owners: [DOCX_SECTIONS, THEME], tests: [T_SECTIONS_ORACLE, T_THEME_ORACLE] }],
    'ecma.wmlBackground.themeShade': [I, 'themeShade is applied through the shared colour resolver.', { owners: [DOCX_SECTIONS, THEME], tests: [T_SECTIONS_ORACLE, T_THEME_ORACLE] }],
    'ecma.wmlBackground.themeTransformPipeline': [P, 'Tint/shade run through the resolver; the full HSL transform pipeline for cached colours is approximated.', { owners: [THEME], tests: [T_THEME_ORACLE] }],
    'ecma.wmlBackground.stThemeColor': [I, 'ST_ThemeColor tokens resolve through the clrScheme map.', { owners: [THEME], tests: [T_THEME_ORACLE] }],
    'ecma.wmlBackground.layeredExamplePattern': [U, 'Compositing a theme colour under a gradient drawing child is not implemented (no drawing child).', { kind: 'spec-clause' }],
    'ecma.wmlBackground.ctBackground': info(),
    'ecma.wmlBackground.displayBackgroundShapeGate': [I, 'w:displayBackgroundShape in settings.xml gates painting of document backdrops (off suppresses w:background).', { owners: [DOCX_SECTIONS, DOCX_INDEX], tests: [T_WAVE_SCOPE_20_24_25] }],
    'ecma.wmlBackground.discouragedDualColor': info(),
    'ecma.wmlBackground.autoContrast': [U, 'w:color="auto" produces no backdrop; a text-contrast colour is not derived.', { kind: 'spec-clause' }],
    'ecma.wmlBackground.documentPlacement': info(),
    'ecma.wmlBackground.srgbEncoding': [I, 'Six-digit hex colours (with an optional leading #) are accepted and emitted as lowercase #rrggbb.'],
    'ecma.wmlBackground.effectAnyDrawingMl': [I, 'Background w:drawing subtrees use the shared DrawingML solid/gradient/blip resolvers.', { tests: [T_WAVE_SCOPE_20_24_25], owners: [DOCX_SECTIONS, DOCX_DRAWING] }],
    'ecma.wmlBackground.clrSchemeIndexPath': [I, 'The clrSchemeMapping chain resolves accent and hyperlink slots like body text theming.', { owners: [THEME], tests: [T_THEME_ORACLE] }],
  },
);

const WML_GLOW_STYLISTIC = rows(
  { owners: [DOCX_WORDEXT, DOCX_RUN], tests: [T_W25A], kind: 'unit-test' },
  {
    'wml.docxGlowStyEx.chapterRole': info(),
    'wml.docxGlowStyEx.glowSampleScope': [I, 'The full document root is parsed, so namespace and Ignorable declarations apply as in the sample.'],
    'wml.docxGlowStyEx.glowParentChain': [I, 'w14:glow is read from each run own rPr; mixed styled and plain spans stay separate runs.'],
    'wml.docxGlowStyEx.glowRadiusSample': [I, 'rad is converted with the shared EMU scale; zero or absent means no glow.'],
    'wml.docxGlowStyEx.glowColorChildren': [P, 'The glow colour child (scheme/srgb with alpha and satMod) is parsed; theme resolution is approximate and the glow is rendered as a CSS drop-shadow.'],
    'wml.docxGlowStyEx.glowIgnorableW14': [I, 'w14 is an understood namespace: the glow is parsed whether or not it is listed as Ignorable, and the text always renders.', { owners: [MCE, DOCX_WORDEXT], tests: [T_R30_SEC] }],
    'wml.docxGlowStyEx.glowPlainSiblingRun': [I, 'The glowing and plain runs are kept separate and xml:space="preserve" spacing is retained.', { tests: [T_W25A, T_R31_OOXML] }],
    'wml.docxGlowStyEx.stylisticSampleScope': [U, 'w14:ligatures and w14:stylisticSets are not parsed from rPr.'],
    'wml.docxGlowStyEx.ligaturesToken': [U, 'w14:ligatures tokens are not mapped to OpenType lookups.'],
    'wml.docxGlowStyEx.stylisticSetsWrapper': [U, 'w14:styleSet ids are not collected into ss01..ss20 feature masks.'],
    'wml.docxGlowStyEx.stylisticSetIdsSample': [U, 'Ligature settings and stylistic-set unions are not passed to shaping.'],
    'wml.docxGlowStyEx.stylisticIgnorableW14': [I, 'The ligature/stylistic-set literal text renders as unshaped text and the file is not treated as corrupt.', { owners: [MCE, DOCX_RUN], tests: [T_R30_SEC] }],
    'wml.docxGlowStyEx.sharedMainDocumentEnvelope': [I, 'Extensions ride on the ordinary main-document loader.', { owners: [DOCX_INDEX, DOCX_WORDEXT] }],
    'wml.docxGlowStyEx.clause2CrossLink': info(),
    'wml.docxGlowStyEx.glowVsTypographySplit': [P, 'Glow is handled in the effects stage (CSS); ligature/stylistic-set toggles do not exist in the shaping stage.'],
    'wml.docxGlowStyEx.distinctFromStylesWithEffects': [I, 'Direct rPr effects render without a stylesWithEffects part.'],
    'wml.docxGlowStyEx.viewerGlowChecklist': [P, 'The glowing run renders with a drop-shadow approximation; exact glow radius/colour compositing differs.'],
    'wml.docxGlowStyEx.viewerStylisticChecklist': [U, 'The §3.2 ligature and stylistic-set shaping is not reproduced.'],
    'wml.docxGlowStyEx.sampleLiteralStrings': [P, 'The plain literal strings render; ligature and stylistic-set shaped output cannot be golden-tested.'],
    'wml.docxGlowStyEx.xsdVsStructureExample': info(),
  },
);

// ---------------------------------------------------------------------------
// OPC (ECMA-376 Part 2): vocabulary, physical mapping, pack IRIs
// ---------------------------------------------------------------------------

const OPC_OWNERS = [OPC, ZIP] as const;
const NO_PACK_IRI = 'pack: IRIs are never parsed, resolved, composed or compared; relationship targets are plain part-relative paths.';

const OPC_ABSTRACT = rows(
  { owners: OPC_OWNERS, tests: [T_OPC_ORACLE], kind: 'unit-test' },
  {
    'opc.vocab.byteAndStream': [I, 'Package bytes are read as streams (ZIP entries) before XML or media decoding.', { owners: [ZIP], tests: [T_ZIP_ORACLE] }],
    'opc.vocab.part': [I, 'Every ZIP entry is addressed as a part and its content type is looked up before a parser is chosen.'],
    'opc.vocab.abstractPackage': [I, 'Parts and relationships are modelled separately from the ZIP container.'],
    'opc.vocab.relationshipKinds': [I, 'The root _rels/.rels holds package relationships; <part>.rels sit beside each source part.'],
    'opc.vocab.relationshipEndpoints': [I, 'Targets resolve relative to the source part unless TargetMode is External.', { tests: [T_OPC_ORACLE, T_R30_SEC] }],
    'opc.vocab.relationshipType': [I, 'Parts are located by relationship Type suffix, not by path alone (Strict types normalize to Transitional).'],
    'opc.vocab.relationshipsPart': [I, '.rels parts are parsed before the parts they reference.'],
    'opc.vocab.abstractPackageModel': [P, 'isValidPartName enforces the Part 2 §9.1.1.1 profile but is an exported helper, not applied when opening a package (tolerant consumer).'],
    'opc.vocab.growthHint': [U, 'Part growth hints are not read.', { kind: 'safe-ignore' }],
    'opc.vocab.packSchemeAndIri': [U, NO_PACK_IRI],
    'opc.vocab.partName': [I, 'Content-type overrides and relationship targets are keyed by part name (case-insensitively).'],
    'opc.vocab.relationshipIdentifier': [I, 'Relationships are indexed by Id (byId) and r:id lookups resolve against the owning part rels.'],
    'opc.vocab.targetMode': [I, 'External targets are never fetched from inside the package.', { tests: [T_R30_SEC] }],
    'opc.vocab.i18nSegment': [P, 'Part names compare ASCII case-insensitively and a percent-decoded spelling is tried when only it exists; no full IRI segment normalization.'],
    'opc.vocab.abstractGraph': [I, 'The graph is walked package → officeDocument → part-local .rels to find images, styles and metadata.'],
    'opc.vocab.opcConformanceClass': [P, 'Part-name syntax is checkable (isValidPartName) but a well-formed ZIP is accepted without enforcing OPC conformance.'],
    'opc.vocab.packageImplementer': [I, 'The reader honours relationship and content-type typing rules while never rejecting on non-conformance.'],
    'opc.vocab.corePropertyTerm': [I, 'Core properties are found through the package /core-properties relationship.', { owners: [DOCX_INDEX, OPC] }],
  },
);

const OPC_PHYSICAL = rows(
  { owners: OPC_OWNERS, tests: [T_OPC_ORACLE], kind: 'unit-test' },
  {
    'opc.phys.physicalFormat': [I, 'ZIP is the supported physical format.', { owners: [ZIP], tests: [T_ZIP_ORACLE] }],
    'opc.phys.physicalPackage': [I, 'A .docx/.pptx on disk is read as a ZIP physical package mapped to the abstract graph.', { owners: [ZIP], tests: [T_ZIP_ORACLE] }],
    'opc.phys.physicalPackageModel': [P, 'Interleaved piece layouts are reassembled by reassembleInterleavedPart for OpenXPS only; DOCX/PPTX loaders read whole ZIP items.', { tests: [T_R31_OOXML] }],
    'opc.phys.piece': [P, 'Pieces are concatenated in index order by reassembleInterleavedPart (OpenXPS packages).', { tests: [T_R31_OOXML] }],
    'opc.phys.logicalItem': [P, 'Logical items are distinguished from ZIP entries only in the OpenXPS interleaving path.', { tests: [T_R31_OOXML] }],
    'opc.phys.physicalPackageItem': [P, 'One logical item may span many physical items; handled only for OpenXPS parts.', { tests: [T_R31_OOXML] }],
    'opc.phys.zipItemAndFile': [I, 'Part names map to ZIP item paths and unsafe paths are rejected before lookup.', { owners: [ZIP, OPC], tests: [T_ZIP_ORACLE, T_OPC_ORACLE] }],
    'opc.phys.simpleOrdering': [I, 'Simple (non-interleaved) ordering is the default and fully supported.', { owners: [ZIP], tests: [T_ZIP_ORACLE] }],
    'opc.phys.interleavedOrdering': [P, 'Numeric pieces with a final .last.piece are reassembled for OpenXPS; not applied to OOXML parts.', { tests: [T_R31_OOXML] }],
    'opc.phys.asciiCaseInsensitive': [I, '/Word/Document.xml and /word/document.xml resolve to the same part.', { owners: [OPC, ZIP], tests: [T_R30_SEC, T_ZIP_ORACLE] }],
    'opc.phys.mediaTypesStreamTerm': [I, 'The root [Content_Types].xml entry is parsed for defaults and overrides.', { tests: [T_OPC_ORACLE] }],
    'opc.phys.signaturePolicy': [P, 'OPC digital-signature markup is summarized by opcSecurity.ts; manifest transforms and policy are not enforced.', { owners: [OPC_SECURITY], tests: [T_W21C] }],
    'opc.phys.thumbnail': [U, 'The thumbnail relationship is not read; no shell preview is shown.', { kind: 'safe-ignore' }],
    'opc.phys.abstractToPhysicalMapping': [P, 'Logical streams are rebuilt for interleaved OpenXPS parts only; OOXML relies on simple ordering.', { tests: [T_R31_OOXML] }],
    'opc.phys.interleavedMediaTypes': [U, 'Interleaved [Content_Types] pieces are not concatenated before parsing.'],
    'opc.phys.logicalVsPhysicalAddress': [I, 'Relationship targets address logical part names, never .piece paths.', { tests: [T_OPC_ORACLE] }],
    'opc.phys.zipAsPrimaryFormat': info('Non-ZIP physical formats are out of scope; ZIP is the only one read.'),
    'opc.phys.thumbnailAndCorePropsFeatures': [P, 'Core properties are read beside the main document; thumbnails are not.', { owners: [DOCX_INDEX, OPC] }],
    'opc.phys.viewerPhysicalOpenOrder': [P, 'OpenXPS reassembles pieces before XML parsing; OOXML producers using interleaving would yield broken XML.', { tests: [T_R31_OOXML] }],
    'opc.phys.terminologyToClauses': info(),
  },
);

const OPC_IRI_SCHEME = rows(
  { owners: [OPC], tests: [T_SPEC], kind: 'safe-ignore' },
  {
    'opc.packIri.purpose': [U, NO_PACK_IRI],
    'opc.packIri.schemePrefix': [U, NO_PACK_IRI],
    'opc.packIri.packIriTerm': [U, NO_PACK_IRI],
    'opc.packIri.authorityRole': [U, NO_PACK_IRI],
    'opc.packIri.pathRole': [U, NO_PACK_IRI],
    'opc.packIri.missingPathMeansPackage': [U, NO_PACK_IRI],
    'opc.packIri.queryNotForPartPick': [I, 'Relationship targets have their query/fragment stripped, so only the path names the part.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.fragmentOnResolvedResource': [I, 'The fragment is dropped when resolving a relationship target to a part.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.noNestedPackageAuthority': [U, NO_PACK_IRI],
    'opc.packIri.authorityCharSet': [U, NO_PACK_IRI],
    'opc.packIri.embeddedLocatorColonEncoding': [U, NO_PACK_IRI],
    'opc.packIri.ianaRegistrationCaveat': info(),
    'opc.packIri.absoluteFromOutside': [U, NO_PACK_IRI],
    'opc.packIri.relativeFromInside': [P, 'Relative targets resolve against the source part (resolvePartTarget); there is no pack base IRI.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.pathSegmentShape': [P, 'Part-name segment shape is checkable through isValidPartName (exported, not enforced).', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.wholePackageSlashVariants': [U, NO_PACK_IRI],
    'opc.packIri.percentInPath': [P, 'Percent-encoded part-name segments are decoded when only the decoded spelling exists in the archive.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.syntaxOverview': [U, NO_PACK_IRI],
    'opc.packIri.commaPlaceholderForSlash': [U, NO_PACK_IRI],
  },
);

const OPC_IRI_RESOLUTION = rows(
  { owners: [OPC], tests: [T_SPEC], kind: 'safe-ignore' },
  {
    'opc.packIri.resolve.algorithm': [U, 'Unresolved pack: IRIs are not recognised, so none is treated as a broken link; ' + NO_PACK_IRI],
    'opc.packIri.resolve.parse': [U, NO_PACK_IRI],
    'opc.packIri.resolve.commasToSlashes': [U, NO_PACK_IRI],
    'opc.packIri.resolve.unescapeAuthority': [U, NO_PACK_IRI],
    'opc.packIri.resolve.validateOuterLocator': [U, NO_PACK_IRI],
    'opc.packIri.resolve.emptyPath': [U, NO_PACK_IRI],
    'opc.packIri.resolve.nonemptyPathMustBePartName': [P, 'Resolved relationship targets can be checked with isValidPartName (exported, not enforced).', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.resolve.partInPackage': [P, 'The part path is taken verbatim after normalization (resolvePartTarget) from an already-opened package; no outer-locator step.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.compose.algorithm': [U, NO_PACK_IRI],
    'opc.packIri.compose.dropFragment': [U, NO_PACK_IRI],
    'opc.packIri.compose.encodeReservedInLocator': [U, NO_PACK_IRI],
    'opc.packIri.compose.slashToComma': [U, NO_PACK_IRI],
    'opc.packIri.compose.packPrefixAndSlash': [U, NO_PACK_IRI],
    'opc.packIri.compose.mergePartName': [P, 'The relationship-target helper (resolvePartTarget) merges a relative reference with the source part name; there is no pack base.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.equiv.overview': [U, NO_PACK_IRI],
    'opc.packIri.equiv.schemeLowercase': [U, NO_PACK_IRI],
    'opc.packIri.equiv.authorityViaDecode': [U, NO_PACK_IRI],
    'opc.packIri.equiv.pathPartNames': [P, 'Part names compare ASCII case-insensitively (partNamesEquivalent).', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.equiv.withoutFullResolution': [P, 'Aliases are deduplicated by case-insensitive part-name comparison, not by pack IRI equivalence.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'opc.packIri.relativeToAbsolute': [P, 'Relative targets are made absolute part names; absolute pack IRIs are not produced.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
  },
);

// ---------------------------------------------------------------------------
// ECMA-376 conformance (strict document, application descriptions)
// ---------------------------------------------------------------------------

const NO_VALIDATOR = 'No Strict/Appendix A schema validation pipeline exists (ODV is a tolerant consumer).';

const CONFORMANCE_STRICT = rows(
  { owners: [MCE, OPC], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'ecma.conformance.strict.documentRole': [P, 'Strict packages open (Strict relationship types are normalized) and main parts survive MCE processing; schema validation does not run.', { tests: [T_R30_SEC], kind: 'unit-test' }],
    'ecma.conformance.strict.opcPrerequisite': [I, 'Packages are read through the OPC reader.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'ecma.conformance.strict.categoryTriad': [I, 'The document kind is detected from the main part content type (wordprocessingml / presentationml); spreadsheets are out of scope.', { owners: [`${CORE}/detect.ts`], tests: [T_R30_SEC], kind: 'unit-test' }],
    'ecma.conformance.strict.partTypeScopes': [U, NO_VALIDATOR],
    'ecma.conformance.strict.mceAllowed': [I, 'Markup Compatibility is processed on main parts.', { tests: [T_R30_SEC], kind: 'unit-test' }],
    'ecma.conformance.strict.mceStripThenValidate': [P, 'MCE stripping runs on DOCX/OXPS main parts; there is no subsequent XSD validation step.', { tests: [T_R30_SEC], kind: 'unit-test' }],
    'ecma.conformance.strict.aliasWml': info(),
    'ecma.conformance.strict.aliasSml': info('Spreadsheet class alias; spreadsheets are out of scope.'),
    'ecma.conformance.strict.aliasPml': info(),
    'ecma.conformance.strict.part1Constraints': [U, 'Semantic constraints beyond XSD are not validated.'],
    'ecma.conformance.strict.sharedMlParts': info(),
    'ecma.conformance.strict.hostPartTables': info(),
    'ecma.conformance.strict.appendixASchemas': [U, NO_VALIDATOR],
    'ecma.conformance.strict.mceProcessorRole': [I, 'preprocessMce acts as the MCE processor for the parts that use it.', { tests: [T_R30_SEC], kind: 'unit-test' }],
    'ecma.conformance.strict.transitionalDistinction': [U, 'The w:document/@w:conformance attribute is not read, so packages are not classified Strict vs Transitional.'],
    'ecma.conformance.strict.stConformanceStrictLiteral': [U, 'The "strict" ST_ConformanceClass literal is not read.'],
    'ecma.conformance.strict.stConformanceTransitionalLiteral': [U, 'The "transitional" ST_ConformanceClass literal is not read.'],
    'ecma.conformance.strict.workbookExampleSignal': info('Spreadsheet example; spreadsheets are out of scope.'),
    'ecma.conformance.strict.opcRelationshipIntegrity': [P, 'Relationship ids resolve against the owning part; dangling ids are tolerated rather than rejected.', { tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'ecma.conformance.strict.validatorPipeline': [P, 'MCE preprocessing runs, so Ignorable wrappers do not cause false failures; no validator follows.', { tests: [T_R30_SEC], kind: 'unit-test' }],
  },
);

const CONFORMANCE_APP = rows(
  { owners: [OPC], tests: [T_SPEC], kind: 'safe-ignore' },
  {
    'ecma.conformance.app.syntaxAndSemantics': [I, 'Handled elements are interpreted with standard semantics; unhandled ones are skipped rather than reinterpreted.'],
    'ecma.conformance.app.consumerNonRejection': [I, 'Consumers do not reject on non-conformance; the readers are tolerant and surface diagnostics.'],
    'ecma.conformance.app.producerCapability': info('Applies to producers; ODV only reads.'),
    'ecma.conformance.app.partialProcessingAllowed': [I, 'Parts not needed for viewing are skipped while handled markup keeps standard semantics.'],
    'ecma.conformance.app.viewerSemantics': [I, 'ODV is a viewer-class consumer: it interprets markup for display only.'],
    'ecma.conformance.app.editorSemantics': info('ODV is not an editor.'),
    'ecma.conformance.app.backendSemantics': info('ODV is not a back-end/batch processor.'),
    'ecma.conformance.app.classWmlStrict': info(),
    'ecma.conformance.app.classSmlStrict': info('Spreadsheet class; spreadsheets are out of scope.'),
    'ecma.conformance.app.classPmlStrict': info(),
    'ecma.conformance.app.descriptionOrthogonal': info(),
    'ecma.conformance.app.descriptionZeroOrMore': info(),
    'ecma.conformance.app.builtinBase': info(),
    'ecma.conformance.app.builtinFull': info(),
    'ecma.conformance.app.baseSemanticFloor': info(),
    'ecma.conformance.app.fullSemanticCeiling': info(),
    'ecma.conformance.app.descriptionInnovation': info(),
    'ecma.conformance.app.semanticUnderstandingDef': info(),
    'ecma.conformance.app.additionalDescriptions': info(),
    'ecma.conformance.app.descriptionsNotSubsets': info(),
    'ecma.conformance.app.customDescriptionSchema': info(),
    'ecma.conformance.app.noInDocumentMechanism': [I, 'Capability claims are never read from the package.'],
    'ecma.conformance.app.metadataRecommendation': info(),
    'ecma.conformance.app.accessibilityNote': info(),
  },
);

// ---------------------------------------------------------------------------
// ECMA-376 supporting ML / shared metadata (docProps, variants, relationships, custom XML)
// ---------------------------------------------------------------------------

const SUPPORTING_DRAWING = rows(
  { owners: [DOCX_DRAWING, DOCX_CHART, THEME, SMARTART], tests: [T_ECMA], kind: 'unit-test' },
  {
    'ecma.supportingMl.drawing.purpose': [I, 'Charts, shapes and themes in DOCX/PPTX arrive as DrawingML fragments in dedicated parts and are parsed from them.'],
    'ecma.supportingMl.drawing.locationAndAppearance': info(),
    'ecma.supportingMl.drawing.elementFamilies': [I, 'The graphicData URI selects chart, diagram, table or picture handling before a renderer path is chosen.', { owners: [DOCX_DRAWING] }],
    'ecma.supportingMl.drawing.shapeDefinition': info(),
    'ecma.supportingMl.drawing.pictureDefinition': info(),
    'ecma.supportingMl.drawing.tableDefinition': [I, 'DrawingML tables in PPTX use the table parser, separate from WordprocessingML tables.', { owners: [`${PPTX}/table.ts`] }],
    'ecma.supportingMl.drawing.rootSignalsPresence': info(),
    'ecma.supportingMl.drawing.chartRole': [I, 'The chart part is reached through the host relationship and its chartSpace root is parsed.', { owners: [DOCX_CHART], tests: [T_CHART_ORACLE] }],
    'ecma.supportingMl.drawing.chartVisualGoal': info(),
    'ecma.supportingMl.drawing.themeRole': [I, 'Theme colour references resolve through the theme part for shapes, charts and text.', { owners: [THEME], tests: [T_THEME_ORACLE] }],
    'ecma.supportingMl.drawing.diagramOverview': info(),
    'ecma.supportingMl.drawing.diagramDataPart': [I, 'The diagram data model part is loaded and its point types are interpreted.', { owners: [SMARTART], tests: [T_SMARTART] }],
    'ecma.supportingMl.drawing.diagramLayoutPart': [P, 'The layout definition part is located; the layout algorithm is not executed (the cached drawing is preferred).', { owners: [SMARTART], tests: [T_SMARTART] }],
    'ecma.supportingMl.drawing.diagramColorsPart': [I, 'Diagram colour definitions are parsed (parseSmartArtColorsDef).', { owners: [SMARTART], tests: [T_SMARTART] }],
    'ecma.supportingMl.drawing.diagramStylesPart': [P, 'The quick-style part is located; its style labels are only partly applied.', { owners: [SMARTART], tests: [T_SMARTART] }],
    'ecma.supportingMl.drawing.diagramFourPartModel': [P, 'All four diagram parts are collected by relationship; missing pieces fall back to the cached dsp drawing or the data model.', { owners: [SMARTART, DOCX_DRAWING], tests: [T_SMARTART] }],
    'ecma.supportingMl.drawing.hostEmbedding': [I, 'Drawing hosts (w:drawing, p:graphicFrame) embed DrawingML into the host document.'],
    'ecma.supportingMl.drawing.annexLPointer': info(),
    'ecma.supportingMl.drawing.informativeSection': info(),
    'ecma.supportingMl.drawing.chartVsShapePipeline': [I, 'A graphicFrame with a chart URI resolves the chart part before shape geometry is walked.', { owners: [DOCX_DRAWING, DOCX_CHART], tests: [T_CHART_ORACLE] }],
  },
);

const SUPPORTING_SHARED = rows(
  { owners: [DOCX_INDEX, DOCX_BIB, DOCX_MATH], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'ecma.supportingMl.customXml.role': [P, 'customXml item properties are read by the bibliography parser for sources; other solution-specific records are ignored.', { owners: [DOCX_BIB], tests: [T_W21B], kind: 'unit-test' }],
    'ecma.supportingMl.customXml.schemaCompanion': [U, 'customXml schema companion/schemaRefs are not read.'],
    'ecma.supportingMl.fileProps.corePurpose': [I, 'docProps/core.xml is read from the core-properties relationship regardless of host.', { owners: [DOCX_INDEX], tests: [T_ROUND4], kind: 'unit-test' }],
    'ecma.supportingMl.fileProps.coreHostAgnostic': [I, 'The same core reader serves DOCX and PPTX (via the /core-properties relationship).', { owners: [DOCX_INDEX, PPTX_INDEX], tests: [T_ROUND4], kind: 'unit-test' }],
    'ecma.supportingMl.fileProps.extendedPurpose': [P, 'docProps/app.xml Application and the numeric statistics are read; the remaining extended properties are not.', { owners: [DOCX_INDEX], tests: [T_R30_SEC], kind: 'unit-test' }],
    'ecma.supportingMl.fileProps.extendedWordExamples': [I, 'Pages, Words, Characters, CharactersWithSpaces, Lines, Paragraphs and TotalTime are exposed as cached metadata.statistics.', { owners: [DOCX_INDEX], tests: [T_R30_SEC], kind: 'unit-test' }],
    'ecma.supportingMl.fileProps.extendedSheetExamples': info('Spreadsheet statistics; spreadsheets are out of scope.'),
    'ecma.supportingMl.fileProps.extendedPresentationExamples': [U, 'Presentation statistics (Slides, Notes, HiddenSlides, MMClips) are not read.'],
    'ecma.supportingMl.fileProps.customDefinition': [I, 'docProps/custom.xml is read into a name → text map used by DOCPROPERTY fields.', { owners: [DOCX_INDEX], tests: [T_ROUND4], kind: 'unit-test' }],
    'ecma.supportingMl.fileProps.customTypedValues': [P, 'The first vt:* child text is kept as a string; values are not coerced by their stored type.', { owners: [DOCX_INDEX], tests: [T_ROUND4], kind: 'unit-test' }],
    'ecma.supportingMl.math.purpose': [I, 'Equations render through the OMML pipeline instead of ordinary runs.', { owners: [DOCX_MATH], tests: [T_MATH_ORACLE], kind: 'unit-test' }],
    'ecma.supportingMl.math.oMathRoot': [I, 'm:oMath is parsed as the inline equation root.', { owners: [DOCX_MATH], tests: [T_MATH_ORACLE], kind: 'unit-test' }],
    'ecma.supportingMl.math.oMathParaRoot': [I, 'm:oMathPara with several m:oMath children is parsed as a display block.', { owners: [DOCX_MATH], tests: [T_MATH_ORACLE], kind: 'unit-test' }],
    'ecma.supportingMl.math.outermostChoice': [I, 'Either root is accepted as the outermost math element.', { owners: [DOCX_MATH], tests: [T_MATH_ORACLE], kind: 'unit-test' }],
    'ecma.supportingMl.bibliography.purpose': [I, 'Bibliography sources are parsed from the bibliography custom XML part.', { owners: [DOCX_BIB], tests: [T_W21B], kind: 'unit-test' }],
    'ecma.supportingMl.bibliography.citationLink': [P, 'Citation tags resolve to source entries; author–year formatting by style is approximated.', { owners: [DOCX_BIB, DOCX_FIELDS], tests: [T_W21B], kind: 'unit-test' }],
    'ecma.supportingMl.bibliography.listAssembly': [P, 'A bibliography list is assembled from the sources; style-specific layout rules are partial.', { owners: [DOCX_BIB], tests: [T_W21B], kind: 'unit-test' }],
    'ecma.supportingMl.sharedVsHostMl': info(),
    'ecma.supportingMl.fileProps.threeTiers': [P, 'Core and extended properties are read and custom properties are read; the three tiers are not exposed as separate editable parts.', { owners: [DOCX_INDEX], tests: [T_ROUND4], kind: 'unit-test' }],
    'ecma.supportingMl.services.informativeBoundary': info(),
  },
);

const SHARED_PROPS = rows(
  { owners: [DOCX_INDEX], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'shared.ep.packagingPart': [I, 'The extended-properties part is found by relationship type suffix, with a path fallback.', { tests: [T_R30_SEC], kind: 'unit-test' }],
    'shared.ep.propertiesRoot': [I, 'Known children are read independently; unknown siblings are skipped.', { tests: [T_R30_SEC], kind: 'unit-test' }],
    'shared.ep.applicationAndVersion': [P, 'Application is read; AppVersion is not.', { tests: [T_R30_SEC], kind: 'unit-test' }],
    'shared.ep.docSecurity': [U, 'DocSecurity is not read, so read-only/comment-lock hints are not honoured.'],
    'shared.ep.headingPairs': [U, 'HeadingPairs vectors are not read.'],
    'shared.ep.titlesOfParts': [U, 'TitlesOfParts is not read.'],
    'shared.ep.headingTitlesContract': [U, 'HeadingPairs/TitlesOfParts grouping is not built.'],
    'shared.ep.hlinks': [U, 'HLinks vectors are not read.'],
    'shared.ep.digSig': [U, 'The legacy DigSig blob is ignored; OPC signature markup is summarized separately.', { kind: 'safe-ignore' }],
    'shared.ep.countStatistics': [I, 'Cached counts are surfaced as metadata.statistics without driving layout.', { tests: [T_R30_SEC], kind: 'unit-test' }],
    'shared.ep.booleanFlags': [U, 'HyperlinksChanged and SharedDoc flags are not read.'],
    'shared.ep.identityAndTime': [P, 'TotalTime is exposed as a cached statistic; HyperlinkBase is not read to resolve relative hyperlinks.', { tests: [T_R30_SEC], kind: 'unit-test' }],
    'shared.cp.packagingPart': [I, 'The custom-properties part is found by relationship type suffix, with a path fallback.', { tests: [T_ROUND4], kind: 'unit-test' }],
    'shared.cp.propertiesRoot': [P, 'Properties are keyed by name (later duplicates win rather than first); pid indexing is not done.', { tests: [T_ROUND4], kind: 'unit-test' }],
    'shared.cp.propertyAttributes': [P, 'The name attribute keys the dictionary; fmtid/pid/linkTarget are not read.', { tests: [T_ROUND4], kind: 'unit-test' }],
    'shared.cp.variantChild': [P, 'The single value child is read and its text kept; the datatype is not exposed.', { tests: [T_ROUND4], kind: 'unit-test' }],
    'shared.cp.linkTarget': [U, 'linkTarget (bookmark-linked properties) is not read; the cached child value is used.'],
    'shared.cp.oleFmtidPid': info('Authoring rule for emitting custom properties; ODV never writes them.'),
    'shared.ep.viewerChecklist': [P, 'Properties panel data (application, statistics, custom values) is surfaced; headings, hyperlinks and security flags are not.', { tests: [T_R30_SEC], kind: 'unit-test' }],
  },
);

const NO_TYPED_VT = 'Custom property values are kept as their text content; the vt: variant type is not decoded.';

const SHARED_VT = rows(
  { owners: [DOCX_INDEX], tests: [T_ROUND4], kind: 'unit-test' },
  {
    'shared.vt.namespace': [P, 'The value child is located by position; the variant vocabulary is not dispatched by local name.'],
    'shared.vt.signedIntegers': [P, NO_TYPED_VT],
    'shared.vt.unsignedIntegers': [P, NO_TYPED_VT],
    'shared.vt.realDecimalCurrency': [P, NO_TYPED_VT],
    'shared.vt.stringEscapes': [U, '_xHHHH_ escapes in vt strings are not decoded.', { tests: [T_SPEC], kind: 'spec-clause' }],
    'shared.vt.temporal': [P, NO_TYPED_VT],
    'shared.vt.sentinelsBoolErrorClsid': [P, NO_TYPED_VT],
    'shared.vt.binaryOle': [U, 'Binary vt types (blob, storage, stream) are not decoded.', { tests: [T_SPEC], kind: 'spec-clause' }],
    'shared.vt.vstreamAndCf': [U, 'vstream/cf variants are not decoded.', { tests: [T_SPEC], kind: 'spec-clause' }],
    'shared.vt.vector': [U, 'Vector variants (vt:vector) are not decoded.', { tests: [T_SPEC], kind: 'spec-clause' }],
    'shared.vt.array': [U, 'Array variants (vt:array bounds) are not decoded.', { tests: [T_SPEC], kind: 'spec-clause' }],
    'shared.vt.arrayIndexing': [U, 'Array cell indexing is not implemented.', { tests: [T_SPEC], kind: 'spec-clause' }],
    'shared.vt.variantWrapper': [U, 'vt:variant wrappers are not unwrapped.', { tests: [T_SPEC], kind: 'spec-clause' }],
    'shared.vt.cyAndErrorPatterns': [U, 'cy and error lexical patterns are not validated.', { tests: [T_SPEC], kind: 'spec-clause' }],
    'shared.rel.stRelationshipId': [I, 'r:id tokens look up the owning part rels; a missing id is a broken explicit relationship and other .rels are not searched.', { owners: [OPC], tests: [T_OPC_ORACLE] }],
    'shared.rel.resolveAgainstRels': [I, 'r:id and sibling attributes resolve only against the .rels of the containing part.', { owners: [OPC], tests: [T_OPC_ORACLE] }],
    'shared.rel.attributeCatalog': [I, 'r:id, r:embed, r:link, r:pict and similar attributes resolve through the same owning-part lookup.', { owners: [OPC], tests: [T_OPC_ORACLE] }],
    'shared.rel.contextTypedKind': [P, 'Consumers pick relationships by Type suffix (relsOfType/firstRelOfType) in many places; the Type is not verified against every parent element contract.', { owners: [OPC], tests: [T_OPC_ORACLE] }],
    'shared.rel.viewerChecklist': [P, 'The package graph is walked via relationships; value-side variant glue is not.', { owners: [OPC], tests: [T_OPC_ORACLE] }],
  },
);

const CUSTOMXML_SCHEMA_LIBRARY = rows(
  { owners: [DOCX_BIB, DOCX_INDEX], tests: [T_SPEC], kind: 'safe-ignore' },
  {
    'ecma.sl.chapterRole': info(),
    'ecma.sl.settingsPlacement': [U, 'The schemaLibrary in settings.xml is not read; display never depends on it.'],
    'ecma.sl.distinctFromDatastoreRefs': [U, 'Per-part schemaRefs and the settings library are both unread.'],
    'ecma.sl.schemaLibraryContainer': [U, 'The sl:schemaLibrary root is not enumerated; its absence is the same as its presence for rendering.'],
    'ecma.sl.oneEntryPerNamespace': [U, 'No library rows are read.'],
    'ecma.sl.schemaElementRole': [U, 'sl:schema attributes are not read.'],
    'ecma.sl.uriAttribute': [U, 'sl:schema @uri is not matched to custom XML roots.'],
    'ecma.sl.schemaLocationAttribute': [U, 'schemaLocation hints are not read or fetched (zero-server viewer).'],
    'ecma.sl.manifestLocationAttribute': [U, 'manifestLocation is not read or fetched.'],
    'ecma.sl.schemaLanguageAttribute': [U, 'schemaLanguage is not read; no validator is chosen.'],
    'ecma.sl.noMandatedSchemaLanguage': [I, 'Custom XML loads for display regardless of any schema language the library names.'],
    'ecma.sl.strictConformanceNote': info(),
    'ecma.sl.attachedSchemaContrast': [U, 'w:attachedSchema hints are not read.'],
    'ecma.sl.validationToggle': [I, 'doNotValidateAgainstSchema is moot: documents are never validated or failed on schema errors.'],
    'ecma.sl.informativeResolutionFlow': [I, 'Display-first rendering: custom XML renders even when schema files are missing; schema resolution never runs.'],
    'ecma.sl.relatedSaveFlags': [I, 'Save/validation flags are irrelevant: the viewer neither validates on open nor saves.'],
    'ecma.sl.complexTypeSchema': info(),
    'ecma.sl.complexTypeLibrary': info(),
    'ecma.sl.multiNamespaceExample': info(),
    'ecma.sl.viewerChecklist': info(),
  },
);

// ---------------------------------------------------------------------------
// MS-OE376 normative variations (Part 1) and customXml/signatures/math (word/PML relevant parts only)
// ---------------------------------------------------------------------------

const SML_OUT = 'Spreadsheet-only variation; spreadsheets are out of scope.';

const OE376_VARIATIONS = rows(
  { owners: [OPC, DOCX_INDEX], tests: [T_SPEC], kind: 'spec-clause' },
  {
    'ooxml.oe376.conf.atomicWhitespaceNormalization': [P, 'Text is not whitespace-collapsed (w:t is verbatim); atomic-value whitespace in attributes is tolerated.'],
    'ooxml.oe376.conf.floatNonFiniteRejected': [U, 'Non-finite float tokens (INF/NaN) are not specially rejected; numeric parsers simply fail to produce a finite value.'],
    'ooxml.oe376.conf.pmlCommentAuthorsPartModel': [I, 'Comment authors are read from the single authors part while comment text comes from the slide comment parts.', { owners: [PPTX_INDEX], tests: [T_PRES], kind: 'unit-test' }],
    'ooxml.oe376.conf.vmlShapeWithoutShapeData': [I, 'VML shape geometry is parsed from the shape children directly.', { owners: [DOCX_DRAWING, DOCX_TEXTBOX], tests: ['packages/core/tests/unit/docx-charts-textboxes-wave28.test.ts'], kind: 'unit-test' }],
    'ooxml.oe376.conf.mathOfficeRoots': [I, 'Both m:oMathPara (block) and m:oMath (inline) roots are accepted.', { owners: [DOCX_MATH], tests: [T_MATH_ORACLE], kind: 'unit-test' }],
    'ooxml.oe376.conf.signatureOfficeObjectId': [P, 'OPC signature manifests are summarized; idOfficeObject is not specially interpreted.', { owners: [OPC_SECURITY], tests: [T_W21C], kind: 'unit-test' }],
    'ooxml.oe376.conf.wordDocumentSettingDefinition': [I, 'Settings from settings.xml (tab stops, hyphenation, mirror margins, compat) are applied to layout.', { owners: [DOCX_INDEX, DOCX_SECTIONS], tests: [T_SECTIONS_ORACLE], kind: 'unit-test' }],
    'ooxml.oe376.conf.wordSupplementalParts': [P, 'Optional supplemental Word parts are recognized through relationships; only those needed for rendering are read.', { owners: [DOCX_INDEX, OPC] }],
    'ooxml.oe376.conf.wordMainDocumentContentType': [I, 'Both the document.main and macroEnabled/legacy main content types are accepted when classifying the main part.', { owners: [`${CORE}/detect.ts`, OPC], tests: [T_OPC_ORACLE], kind: 'unit-test' }],
    'ooxml.oe376.conf.smlToolbarAndCommentTargets': info(SML_OUT),
    'ooxml.oe376.conf.smlCustomPropertyOnWorksheet': info(SML_OUT),
    'ooxml.oe376.conf.smlDialogsheetPartRules': info(SML_OUT),
    'ooxml.oe376.conf.smlExternalLinkRoot': info(SML_OUT),
    'ooxml.oe376.conf.smlSortMapAndQueryOnTable': info(SML_OUT),
    'ooxml.oe376.conf.chartsheetVmlAndImages': info(SML_OUT),
    'ooxml.oe376.conf.customXmlMapInfoCasing': info(SML_OUT),
    'ooxml.oe376.conf.dialogsheetVmlAllowed': info(SML_OUT),
    'ooxml.oe376.conf.singleXmlCellsRoot': info(SML_OUT),
    'ooxml.oe376.conf.stylesPartNamespaceTypo': [U, 'The legacy misspelled styles namespace URI is not special-cased.'],
    'ooxml.oe376.conf.workbookContentTypeSuffix': info(SML_OUT),
    'ooxml.oe376.conf.worksheetImplicitSortAndQuery': info(SML_OUT),
  },
);

const NO_OE_PART = 'InfoPath/ActiveX/signature Office-specific part; not read or rendered by the viewer (parts are skipped safely).';

const OE376_CUSTOMXML = rows(
  { owners: [OPC_SECURITY, DRAWING_EXT, DOCX_MATH], tests: [T_SPEC], kind: 'safe-ignore' },
  {
    'ooxml.oe376.customxml.coverPageProperties': [U, 'Cover page customXml properties are not read.'],
    'ooxml.oe376.customxml.contentTypeSchemaPart': [U, NO_OE_PART],
    'ooxml.oe376.customxml.contentTypeMetadataAttributes': [U, NO_OE_PART],
    'ooxml.oe376.customxml.customPropertyEditorsPart': [U, NO_OE_PART],
    'ooxml.oe376.customxml.customXsnPart': [U, NO_OE_PART],
    'ooxml.oe376.customxml.longPropertiesPart': [U, NO_OE_PART],
    'ooxml.oe376.activex.ocxAndPropertyElements': [U, 'ActiveX control persistence is not instantiated in a browser viewer.'],
    'ooxml.oe376.activex.persistenceModes': [U, 'ActiveX persistence modes are not interpreted.'],
    'ooxml.oe376.activex.fontAndPictureObjects': [U, 'ActiveX font/picture property bags are not replayed.'],
    'ooxml.oe376.signature.setupAndVisualElements': [P, 'a15:signatureLine is parsed for display metadata; SetupID matching and valid/invalid images are not used.', { owners: [DRAWING_EXT], tests: [T_W19], kind: 'unit-test' }],
    'ooxml.oe376.signature.environmentElements': [U, 'Signing-environment fields are not surfaced.'],
    'ooxml.oe376.signature.providerAndDelegateElements': [U, 'Signature provider/delegate fields are not surfaced.'],
    'ooxml.oe376.signature.infoV1Root': [P, 'OPC signature XML is summarized by opcSecurity.ts; SignatureInfoV1 details are not interpreted.', { owners: [OPC_SECURITY], tests: [T_W21C], kind: 'unit-test' }],
    'ooxml.oe376.signature.simpleTypes': [U, 'Signature simple-type limits are not enforced.'],
    'ooxml.oe376.equation.xmlWrapperFormat': [U, 'The equationXml wrapper (Word 2003 equation payload) is not parsed; the picture fallback is used.'],
    'ooxml.oe376.equation.containmentRules': [P, 'm:oMath trees are read in full-document mode; the math-only vs faithful-copy modes are not distinguished.', { owners: [DOCX_MATH], tests: [T_MATH_ORACLE], kind: 'unit-test' }],
    'ooxml.oe376.equation.mathWord2003Interleaving': [P, 'argPr/ctrlPr order inside math arguments is preserved by the OMML parser; foreign-child interleaving is not modelled.', { owners: [DOCX_MATH], tests: [T_MATH_ORACLE], kind: 'unit-test' }],
    'ooxml.oe376.equation.wordLimitations': [P, 'A pict fallback inside an equation host is used when no recoverable m:oMath exists.', { owners: [DOCX_MATH, DOCX_DRAWING] }],
    'ooxml.oe376.simpleTypes.fractionMacroObjectIds': [U, 'Fraction-macro and object-id simple types are not decoded.'],
    'ooxml.oe376.simpleTypes.shapeTypeAndShapeId': [P, 'VML shape ids are preserved on drawing hosts; cluster-scoped id resolution is not done.', { owners: [DOCX_DRAWING], tests: [T_ECMA], kind: 'unit-test' }],
  },
);

// ---------------------------------------------------------------------------
// OLE2 / MS-CFB binary layout (archive/cfb.ts)
// ---------------------------------------------------------------------------

const CFB_ROWS = rows(
  { owners: [CFB], tests: [T_CFB], kind: 'unit-test' },
  {
    'cfb.layout.headerFieldOffsets': [I, 'The fixed header offsets (signature, versions, shifts, FAT/DIFAT/miniFAT counts) are read and cross-checked; unsupported shapes return null.'],
    'cfb.layout.sectorNumberingAndOffsets': [I, 'Sector n lives at (n + 1) × sectorSize; the +1 header shift is applied for v3 and v4 containers.'],
    'cfb.layout.rangeLockSectorV4': [U, 'The 0x7FFFFF00 range-lock sector of large v4 containers is not specially skipped.', { kind: 'spec-clause', tests: [T_SPEC] }],
    'cfb.layout.fatSlotCapacityAndSentinels': [I, 'ENDOFCHAIN, FREESECT, FATSECT and DIFSECT sentinels are recognised and never used as sector indices.'],
    'cfb.layout.difatOverflowChaining': [I, 'DIFAT chaining beyond the 109 header entries is followed with cycle and cap protection.'],
    'cfb.layout.miniFatAndMiniStreamAllocation': [I, 'The Root Entry MiniStream is loaded and mini-sector indices map to byte offsets.'],
    'cfb.layout.zeroLengthStreamAllocation': [I, 'Zero-length streams short-circuit without following a chain.'],
    'cfb.layout.directoryEntryByteOffsets': [I, 'Directory entry fields are read at their fixed offsets (name length, type, colour, siblings, child, CLSID, start sector, size).'],
    'cfb.layout.objectTypeValuesAndRootConstraints': [P, 'Storage, stream and root types are mapped and unknown types skipped; the single-root-at-entry-0 constraint is not enforced.'],
    'cfb.layout.directoryNameRules': [P, 'UTF-16 names are decoded using the stored length; forbidden characters and terminator rules are not enforced.'],
    'cfb.layout.redBlackTreeInvariants': [P, 'The sibling tree is walked with a visited set; comparator ordering and balance invariants are not verified.'],
    'cfb.layout.directorySectorPacking': [I, 'The directory is read by following its FAT chain rather than trusting a stored count.'],
    'cfb.layout.streamSizeVersionCompatibility': [I, 'v3 containers mask the stream size to 32 bits; v4 reads the full 64-bit value.'],
    'cfb.layout.timestampsAndStateBits': [U, 'Directory creation/modification FILETIMEs and state bits are not read.', { kind: 'spec-clause', tests: [T_SPEC] }],
    'cfb.layout.transactionSignatureAndSlackHygiene': [P, 'Stream reads are cut at StreamSize so slack bytes are not returned; the transaction signature is ignored.'],
    'cfb.layout.structuralIntegrityBounds': [P, 'Cycle detection and physical sector caps bound every chain; cross-stream sector aliasing is not detected.'],
    'cfb.layout.viewerChecklist': [P, 'Bounded v3/v4 reading with DIFAT, mini streams and cycle guards is implemented; range-lock, tree balance and FILETIME checks are not.'],
  },
);

// ---------------------------------------------------------------------------
// MS-ODRAWXML part structures and security
// ---------------------------------------------------------------------------

const DML_ODRAWXML = rows(
  { owners: [DRAWING_EXT, LOCKED_CANVAS], tests: [T_W19], kind: 'unit-test' },
  {
    'dml.odrawxml.chartStyleWrapper': [P, 'c14:style inside mc:AlternateContent is resolved by resolveC14ExtendedChartStyle (exported); both branches are read, but it is not wired into chart rendering.', { owners: [DRAWING_EXT, DOCX_CHART] }],
    'dml.odrawxml.chartStyleValueOffset': [I, 'An extended style value has 100 subtracted to recover the base style.', { owners: [DRAWING_EXT] }],
    'dml.odrawxml.inkContentPartTree': [P, 'Ink content-part Choices fall back to the stroke picture; ink traces are not replayed from the trace text.', { owners: [PPTX_SHAPES], tests: [T_W25B] }],
    'dml.odrawxml.inkRecognitionAlternatives': [U, 'Ink recognition alternatives are not read.', { tests: [T_SPEC], kind: 'spec-clause' }],
    'dml.odrawxml.presentationContentPartReference': [I, 'Without content-part support the Fallback picture (same shape id) is displayed.', { owners: [PPTX_SHAPES, LOCKED_CANVAS], tests: [T_W25B, T_W20] }],
    'dml.odrawxml.alternateContentRequiresPrefix': [I, 'The Choice is read first when its Requires prefix is understood; branches are never merged.', { owners: [MCE], tests: [T_R30_SEC] }],
    'dml.odrawxml.pictureImageLayerStructure': [P, 'Artistic-effect imgProps are parsed (parsePic14PictureExtensions, exported); the displayed bitmap renders from the blip and the layer source image is unused.', { owners: [DRAWING_EXT] }],
    'dml.odrawxml.pictureArtisticEffectVocabulary': [P, 'The artistic-effect wrapper names are recognised by the parser; effects are not re-applied.', { owners: [DRAWING_EXT] }],
    'dml.odrawxml.diagramDrawingSpTree': [I, 'The diagram is drawn from the dsp:drawing shape tree when present.', { owners: [SMARTART, DOCX_DRAWING], tests: [T_SMARTART] }],
    'dml.odrawxml.diagramRecolorFlag': [P, 'The recolor flag is parsed; theme recolouring of diagram images is not applied.', { owners: [DRAWING_EXT, SMARTART] }],
    'dml.odrawxml.mathAlternateEquation': [P, 'The AlternateContent picture fallback is used; math in the Choice branch is not routed to the OMML renderer.', { owners: [MCE, DOCX_MATH], tests: [T_R30_SEC] }],
    'dml.odrawxml.spreadsheetCameraTool': [U, 'Spreadsheet camera tool (cellRange picture); spreadsheets are out of scope.', { kind: 'safe-ignore' }],
    'dml.odrawxml.spreadsheetLegacyObjectWrapper': [U, 'Spreadsheet legacy object wrapper; spreadsheets are out of scope.', { kind: 'safe-ignore' }],
    'dml.odrawxml.wordGroupedGraphicalObjects': [P, 'Grouped diagram graphic frames are rendered from their data/drawing parts; the four diagram relIds are not enumerated separately.', { owners: [DOCX_DRAWING, SMARTART], tests: [T_SMARTART] }],
    'dml.odrawxml.wordCanvasContainer': [I, 'wpc canvas children lay out relative to the canvas container.', { owners: [`${DOCX}/drawingCanvas.ts`], tests: [T_W26B] }],
    'dml.odrawxml.wordLinkedTextStory': [P, 'Linked text-box chains are parsed (w14 linkedTxbx); text flows once into the source box rather than across linked boxes.', { owners: [DOCX_TEXTBOX, DOCX_WORDEXT], tests: [T_W26B] }],
    'dml.odrawxml.securityConsiderations': [I, 'No security-specific requirements; embedded images, ink and diagram parts are handled like any other untrusted package content (never executed, sanitized on render).', { owners: [DRAWING_EXT, OPC_SECURITY], kind: 'safe-ignore', tests: [T_SPEC] }],
    'dml.odrawxml.securityFields': info('The index lists no security fields.'),
  },
);

/** Fact ids that have a row in this module, grouped by fact set (the ledger test asserts every fact of these sets is covered). */
export const ROLLUP_REPLACED_SETS: Readonly<Record<string, readonly string[]>> = {
  'pml-pptx-sections-structure-example.json': Object.keys(PML_SECTIONS),
  'pml-pptx-slideshow-structure-example.json': Object.keys(PML_SLIDESHOW),
  'pml-pptx-media-structure-example.json': Object.keys(PML_MEDIA),
  'ecma-pml-slide-synchronization.json': Object.keys(PML_SYNC),
  'pml-pptx-slide-transition-structure-example.json': Object.keys(PML_TRANSITION),
  'pml-pptx-transitions-media-extensions.json': Object.keys(PML_TRANSITIONS_MEDIA_EXT),
  'pml-pptx-part-extensions-registry.json': Object.keys(PML_EXT_REGISTRY),
  'ecma-wml-paragraphs-rich-formatting.json': Object.keys(WML_PARAGRAPHS),
  'ecma-wml-main-story-structure.json': Object.keys(WML_MAIN_STORY),
  'ecma-wml-document-background.json': Object.keys(WML_BACKGROUND),
  'wml-docx-glow-stylistic-structure-examples.json': Object.keys(WML_GLOW_STYLISTIC),
  'opc-abstract-package-vocabulary.json': Object.keys(OPC_ABSTRACT),
  'opc-physical-package-vocabulary.json': Object.keys(OPC_PHYSICAL),
  'opc-pack-iri-scheme.json': Object.keys(OPC_IRI_SCHEME),
  'opc-pack-iri-resolution.json': Object.keys(OPC_IRI_RESOLUTION),
  'ecma-conformance-document-strict.json': Object.keys(CONFORMANCE_STRICT),
  'ecma-conformance-application-descriptions.json': Object.keys(CONFORMANCE_APP),
  'ecma-supporting-ml-drawing.json': Object.keys(SUPPORTING_DRAWING),
  'ecma-supporting-ml-shared-services.json': Object.keys(SUPPORTING_SHARED),
  'shared-extended-custom-properties.json': Object.keys(SHARED_PROPS),
  'shared-variant-types-relationships.json': Object.keys(SHARED_VT),
  'ecma-customxml-schema-library.json': Object.keys(CUSTOMXML_SCHEMA_LIBRARY),
  'ooxml-oe376-normative-variations-part1.json': Object.keys(OE376_VARIATIONS),
  'ooxml-oe376-customxml-signatures-math.json': Object.keys(OE376_CUSTOMXML),
  'ole2-cfb-binary-layout.json': Object.keys(CFB_ROWS),
  'dml-odrawxml-part-structures-security.json': Object.keys(DML_ODRAWXML),
};

export const ROLLUP_FACT_OVERRIDES: Readonly<Record<string, FactCoverageSpec>> = {
  ...PML_SECTIONS,
  ...PML_SLIDESHOW,
  ...PML_MEDIA,
  ...PML_SYNC,
  ...PML_TRANSITION,
  ...PML_TRANSITIONS_MEDIA_EXT,
  ...PML_EXT_REGISTRY,
  ...WML_PARAGRAPHS,
  ...WML_MAIN_STORY,
  ...WML_BACKGROUND,
  ...WML_GLOW_STYLISTIC,
  ...OPC_ABSTRACT,
  ...OPC_PHYSICAL,
  ...OPC_IRI_SCHEME,
  ...OPC_IRI_RESOLUTION,
  ...CONFORMANCE_STRICT,
  ...CONFORMANCE_APP,
  ...SUPPORTING_DRAWING,
  ...SUPPORTING_SHARED,
  ...SHARED_PROPS,
  ...SHARED_VT,
  ...CUSTOMXML_SCHEMA_LIBRARY,
  ...OE376_VARIATIONS,
  ...OE376_CUSTOMXML,
  ...CFB_ROWS,
  ...DML_ODRAWXML,
};
