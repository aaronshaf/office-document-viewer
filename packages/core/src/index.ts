import { readArchive, type Archive } from './archive/zip.js';
import { detectPackageKind, isPdfBytes, type PackageKind } from './detect.js';
import { DocumentParseError } from './errors.js';
import { parseDocxArchive, type ParseOptions } from './formats/docx/index.js';
import { decryptOdfArchive, isEncryptedOdfArchive, type WasmCryptoModule } from './formats/odf/decrypt.js';
import { isFlatOdfXml, parseFlatOdf, parseOdpArchive, parseOdtArchive } from './formats/odf/index.js';
import { decryptOoxmlCfbf } from './formats/ooxml/decrypt.js';
import { isCfbfEncryptedContainer } from './formats/ooxml/security.js';
import { parsePptxArchive } from './formats/pptx/index.js';
import { parsePdf, type PdfParseOptions } from './formats/pdf/index.js';
import { parseOxpsArchive } from './formats/oxps/index.js';
import { inspectIworkArchive, parseKeynoteArchive, parsePagesArchive } from './formats/iwork/index.js';
import type { OfficeDocumentIR } from './ir/types.js';
import { upgradeLegacyMediaAssets, type WasmMediaModuleLike } from './formats/media/wasmMedia.js';

export * from './ir/types.js';
export {
  mapTextVerticalAlignToCss,
  naturalFontLineFactor,
  pdfVisualLineHeightPt,
  resolveDmlEffectiveLinePct,
  resolveOdfEffectiveLineHeightPt,
  resolveWmlAutoLineHeightWithInlineTwips,
  resolveWmlEmptyParaHeightTwips,
  resolveWmlExactBaselineYTwips,
  snapLineHeightToGridPt,
} from './ir/lineHeight.js';
export { collectIRViolations, IRValidationError, validateDocumentIR } from './ir/validate.js';
export {
  computeDocumentIntegrity,
  type DocumentCounts,
  type DocumentIntegrityReport,
  type FontIntegritySummary,
  type IntegrityGrade,
} from './ir/integrity.js';
export {
  collectDocumentFontUsage,
  type DocumentFontUsage,
  type DocumentFontUsageEntry,
} from './ir/fontUsage.js';

export const CORE_VERSION = '2.0.0-alpha.0';

export { DEFAULT_PAGE_SETUP } from './defaults.js';
export * from './formats/ooxml/smartArtExtensions.js';
export * from './formats/ooxml/drawingExtensions.js';
export * from './formats/ooxml/lockedCanvasAndContentParts.js';
export { DiagnosticCollector } from './diagnostics.js';
export { DocumentParseError, type DocumentParseErrorCode } from './errors.js';
export { detectBytesKind, detectMacroEnabled, detectPackageKind, isPdfBytes, type PackageKind } from './detect.js';

// Archive / OPC
export {
  DEFAULT_ZIP_LIMITS,
  getPartBytes,
  getPartText,
  hasPart,
  normalizeEntryName,
  readArchive,
  tryGetPartText,
  type Archive,
  type ZipLimits,
} from './archive/zip.js';
export {
  EMPTY_RELATIONSHIPS,
  firstRelOfType,
  isValidPartName,
  parseContentTypes,
  parseOdfManifestVersion,
  partNamesEquivalent,
  readRelationships,
  reassembleInterleavedPart,
  relsOfType,
  relsPathFor,
  resolveContentType,
  resolvePartTarget,
  validateOdfMimetypeZipHeader,
  type ContentTypes,
  type OdfMimetypeCheck,
  type Relationship,
  type RelationshipSet,
} from './archive/opc.js';
export {
  formatOleEmbedLabel,
  formatOle2Clsid,
  identifyOle2Clsid,
  inspectOleEmbedPackage,
  isOle2Cfb,
  parseOle10NativeInfo,
  parseOle2CfbSummary,
  readOle2Stream,
  type Ole10NativeInfo,
  type Ole2CfbHeader,
  type Ole2CfbSummary,
  type Ole2DirectoryEntry,
  type OleEmbedPackageSummary,
  type Ole2KnownClsidInfo,
  type Ole2KnownClsidKind,
  type Ole2ObjectTypeName,
} from './archive/cfb.js';

// XML
export { NS, REL_TYPE_PREFIX } from './xml/namespaces.js';
export {
  childElements,
  decodeXmlEntities,
  findDescendant,
  firstChild,
  getAttr,
  getAttrLocal,
  parseXml,
  textContent,
  type XmlAttr,
  type XmlElement,
  type XmlNode,
  type XmlText,
} from './xml/parser.js';

// Security
export { sanitizeCssColor, sanitizeHref } from './security/sanitize.js';

// OOXML shared
export {
  clampBorderEighths,
  dmlAngleToDeg,
  dmlFixedPercentToRatio,
  eighthsOfPointToPt,
  emuToPt,
  halfPointsToPt,
  hundredthPtToPt,
  parseIntAttr,
  parseOnOffToken,
  parseSignedTwipPt,
  parseToggleAttr,
  parseWmlTblWidth,
  twipsToPt,
  type ToggleValue,
  type WmlTblWidth,
} from './formats/ooxml/units.js';
export {
  applyShade,
  applyTint,
  dmlResolvedToCss,
  firstDmlColorEl,
  parseTheme,
  PRESET_COLORS,
  resolveColor,
  resolveDmlColor,
  resolveDmlFill,
  resolveFmtSchemeFill,
  SYS_COLOR_FALLBACKS,
  type DmlFillResult,
  type Theme,
  type ThemeFmtScheme,
  type ThemeFonts,
} from './formats/ooxml/theme.js';
export {
  MCE_NS,
  preprocessMce,
  UNDERSTOOD_EXTENSION_NAMESPACES,
  type MceOptions,
} from './formats/ooxml/mce.js';
export {
  DANGEROUS_FIELD_INSTRUCTIONS,
  isCfbfEncryptedContainer,
  isExternalOrDdeField,
  isMacroEnabledContentType,
  parseWmlProtection,
  type WmlProtection,
} from './formats/ooxml/security.js';
export {
  isValidW14ParaId,
  normalizeStoreItemGuid,
  resolveTrackedFormatValue,
  storeItemGuidsMatch,
} from './formats/docx/modern.js';
export { hasEmfPlusSignature, upgradeLegacyMediaAssets, type WasmMediaModuleLike } from './formats/media/wasmMedia.js';
export { decryptOoxmlCfbf, readCfbfStreams } from './formats/ooxml/decrypt.js';
export { decryptOdfArchive, isEncryptedOdfArchive, type WasmCryptoModule } from './formats/odf/decrypt.js';
export { deobfuscateOdttf, parseFontTable, type FontTableResult } from './formats/ooxml/fonts.js';
export {
  clampAutofitFontScale,
  clampPresentationOutlineLevel,
  isHeaderFooterEnabled,
  isSlideHidden,
  odfListDepthToLevel,
  resolveFormCheckbox,
  resolveFormDropdown,
  resolveFormTextValue,
  resolveOdfCheckboxState,
  resolvePresentationBullet,
  resolveSdtLock,
  scaleAutofitHundredthPt,
  type OdfCheckboxState,
  type PresentationBulletKind,
  type SdtLockPermissions,
} from './formats/ooxml/formControls.js';
export {
  DEFAULT_KIOSK_RESTART_MS,
  filterCustomShowSlides,
  lookupSlideCommentAuthor,
  resolveShowLoop,
  resolveShowMode,
  resolveSlideRange,
  SHOW_MODE_COUNT,
  type ShowMode,
} from './formats/ooxml/presentationShows.js';
export {
  connectorEndpointsValid,
  DEFAULT_LINE_WIDTH_EMU,
  hasArrowMarker,
  MAX_LINE_WIDTH_EMU,
  normalizeArrowMarker,
  odfConnectorToOoxml,
  odfConnectorToRoute,
  odfMarkerToArrowKind,
  ooxmlCapToSvg,
  ooxmlConnectorToOdf,
  ooxmlConnectorToRoute,
  prstDashToArray,
  resolveLineWidthEmu,
  svgCapToOoxml,
} from './formats/ooxml/connectorsLines.js';
export {
  applyAlphaModFix,
  clampAlphaModFixAmt,
  dmlBuiltinGuides,
  evalDmlGuide,
} from './formats/ooxml/dmlGuides.js';
export {
  blipBiLevelFilterSvg,
  blipClrChangeFilterSvg,
  blipDuotoneFilterSvg,
  blipEffectsToSvgFilter,
  blipGrayscaleFilterSvg,
  blipLumFilterSvg,
  glowFilterSvg,
  innerShadowFilterSvg,
  outerShadowFilterSvg,
  reflectionOpacityGradient,
  softEdgeFilterSvg,
} from './formats/ooxml/dmlEffects.js';
export {
  animationTotalDurationMs,
  buildAnimationTimeline,
  isClickTriggeredNodeType,
  parseOdpAnimBuildSteps,
  parsePptxTiming,
  staticFinalFrameVisible,
  staticInitialFrameVisible,
  type AnimationTimeline,
  type SlideBuildStep,
} from './formats/ooxml/animations.js';
export {
  isSemanticSmartArtPtType,
  loadSmartArtPartsFromGraphicData,
  parseSmartArtDiagram,
  registerSmartArtSvgAsset,
  resolveSmartArtRenderSource,
  type SmartArtDiagramResult,
} from './formats/ooxml/smartArt.js';
export {
  blipRefCandidates,
  DML_MODERN_EXT_NAMESPACES,
  findLineSketchStyleProps,
  findModel3D,
  isModernDmlExtNamespace,
  LINE_SKETCH_TYPES,
  looksLikeSvg,
  MODEL3D_TRANSFORM_PIPELINE,
  parseAnimationProperties,
  parseLineSketchStyleProps,
  parseModel3D,
  parsePositiveRatio,
  parseUniversalTimeOffsetMs,
  perturbSvgPathSketchy,
  readBlobRef,
  resolveSvgBlipRef,
  type AmbientLight,
  type AnimationProperties,
  type BlipRelRef,
  type DirectionalLight,
  type DmlColorRef,
  type EmbeddedAnimation,
  type LineSketchStyleProps,
  type LineSketchType,
  type Model3D,
  type Model3DCamera,
  type Model3DLight,
  type Model3DProjection,
  type Model3DRaster,
  type Model3DTransform,
  type Model3DTransformStep,
  type Model3DViewport,
  type Point3D,
  type PointLight,
  type PosterFrame,
  type SpotLight,
  type SvgBlipRef,
  type UnknownLight,
  type Vector3D,
} from './formats/ooxml/model3dAndSketchy.js';
export {
  DML_INK_EXT_NAMESPACES,
  flattenCtxNodes,
  himetricToPt,
  INK_EFFECTS_TYPES,
  KNOWN_CTX_NODE_TYPES,
  KNOWN_SEMANTIC_TYPES,
  parseCtxNode,
  parseExtendedBrushProperties,
  parseGuid,
  parseHimetricPoint,
  parseHimetricPoints,
  parseInkActions,
  parseInkContextTree,
  RESERVED_ACTION_TYPES,
  RESERVED_DATA_NAMES,
  type CtxLink,
  type CtxLinkRef,
  type CtxNode,
  type CtxNodeTypeKind,
  type CtxProperty,
  type ExtendedBrushProperties,
  type HimetricPoint,
  type InkAction,
  type InkActionData,
  type InkActionDataGroup,
  type InkActionGroup,
  type InkActionProperty,
  type InkActions,
  type InkActionTrace,
  type InkContextTree,
  type InkEffectsType,
  type InkTraceGroupContext,
  type KnownCtxNodeType,
  type KnownSemanticType,
  type ReservedActionType,
  type SemanticTypeValue,
} from './formats/ooxml/inkExtensions.js';

// DOCX
export { parseDocx, parseDocxArchive, type ParseOptions } from './formats/docx/index.js';
export {
  applyW14TextEffectsToStyle,
  applyWordExtensionMarkup,
  computeMsoCrc32,
  computeMsoCrc32Base64,
  decodeSymExChar,
  formatLongHex8,
  isCanonicalStGuid,
  isValidDurableLongHexRange,
  isValidW14LongHexRange,
  parseAnchorIdAndNoSpellErr,
  parseCommentEntityInfo,
  parseCommentsExtensibleRoot,
  parseDocxSettingsExtensions,
  parseLongHexNumber,
  parseNumberingDurableId,
  parseRichTextBindingFragment,
  parseSdtExtensions,
  parseStGuid,
  parseW14DocId,
  parseW14TextEffects,
  parseW16ExtLst,
  resolveCalendarType,
  resolveRevisionDate,
  shouldApplyDefaultImageDpi,
  ST_COMPOUND_LINE,
  ST_GUID_RE,
  ST_LINE_CAP,
  ST_PEN_ALIGNMENT,
  ST_RECT_ALIGNMENT,
  ST_SDT_APPEARANCE,
  storeItemChecksumMatches,
  umAlQuraFallbackCalendar,
  unescapeRichTextDataBinding,
  validateCompoundLine,
  validateLineCap,
  validatePenAlignment,
  validateRectAlignment,
  W16_REACTIONS_URI,
  type AnchorIdAndNoSpellErr,
  type CommentEntityInfo,
  type CommentExtensible,
  type CommentReaction,
  type CommentsExtensiblePart,
  type DocxSettingsExtensions,
  type HyphenationTrackBottom,
  type OpaqueExtNode,
  type SdtCheckboxExt,
  type SdtDataBindingExt,
  type SdtExtensions,
  type SdtRepeatingSection,
  type STCompoundLine,
  type STLineCap,
  type STPenAlignment,
  type STRectAlignment,
  type STSdtAppearance,
  type W14Bevel,
  type W14Color,
  type W14Fill,
  type W14Glow,
  type W14GradientStop,
  type W14Props3d,
  type W14Reflection,
  type W14Scene3d,
  type W14Shadow,
  type W14TextEffects,
  type W14TextOutline,
  type W16Extension,
  type W16ExtLst,
} from './formats/docx/wordExtensions.js';
export {
  canvasAcceptsChild,
  collectWordprocessingShapes,
  DEFAULT_WP14_PAGE,
  editIdAfterObjectChange,
  groupAcceptsChild,
  isWmlDrawExtNamespace,
  parseStEditId,
  parseWordprocessingCanvas,
  parseWordprocessingGroup,
  parseWordprocessingShape,
  parseWp14AnchorExtensions,
  resolveGroupChildProperty,
  resolveLinkedTextBoxChain,
  resolveWp14PctOffsetFraction,
  resolveWp14RelativeSizePt,
  shapeAcceptsDrawingChild,
  ST_SIZE_REL_FROM_H,
  ST_SIZE_REL_FROM_V,
  WML_DRAW_EXT_NAMESPACES,
  type LinkedTextBoxStory,
  type NonVisualDrawingProps,
  type STSizeRelFromH,
  type STSizeRelFromV,
  type WordprocessingCanvas,
  type WordprocessingDrawingChild,
  type WordprocessingGroup,
  type WordprocessingGraphicFrame,
  type WordprocessingLinkedTextbox,
  type WordprocessingShape,
  type WordprocessingTextboxInfo,
  type Wp14AnchorExtensions,
  type Wp14PageMetrics,
  type Wp14SizeRelH,
  type Wp14SizeRelV,
} from './formats/docx/drawingCanvas.js';
export {
  DML_CHART16_EXT_NAMESPACES,
  indexForUniqueId,
  isChart16ExtNamespace,
  isChartNaError,
  multiLvlStrLitInnermostLevel,
  parseBooleanFalse,
  parseChart16Extensions,
  parseChartBoolean,
  parseChartUniqueId,
  pivotExpandCollapseButtonsVisible,
  type Chart16CategoryFilterException,
  type Chart16DataDisplayOptions,
  type Chart16Datalist,
  type Chart16Extensions,
  type Chart16NumDim,
  type Chart16PivotOptions,
  type Chart16StrDim,
} from './formats/docx/chartExtensions.js';

// ODF (.odt, .odp, .fodt, .fodp)
export {
  isFlatOdfXml,
  parseFlatOdf,
  parseOdfAngleDeg,
  parseOdfBorder,
  parseOdfLengthPt,
  parseOdp,
  parseOdpArchive,
  parseOdt,
  parseOdtArchive,
} from './formats/odf/index.js';
export { parseOdfChart } from './formats/odf/chart.js';
export {
  evalOdfEquation,
  evalOdfEquations,
  expandOdfEnhancedPath,
  isExplicitOdfViewBox,
  ODF_DEFAULT_VIEWBOX,
  odfTextAreaInsetsPt,
  parseOdfModifiers,
  resolveOdfPathToken,
  resolveOdfViewBox,
  type OdfEquationDef,
  type OdfEquationEnv,
  type OdfPathEnv,
  type OdfTextInsets,
  type OdfViewBox,
} from './formats/odf/enhancedGeometry.js';
export { parseOdfStarWeights } from './formats/odf/units.js';

// PDF (ISO 32000-1 / 32000-2)
export {
  getPdfLineRoleModel,
  getPdfSeqLineRoleModel,
  setPdfLineRoleModel,
  setPdfSeqLineRoleModel,
  type PdfLineRoleModelInfo,
} from './formats/pdf/lineRoleModelRegistry.js';
export { parsePdf, type PdfA11yMode, type PdfParseOptions } from './formats/pdf/index.js';
export {
  evaluatePdfSimpleCalc,
  isFieldLockedByMdp,
  parseAfSimpleCalculate,
} from './formats/pdf/interactive.js';
export {
  detectPdfShadowAttackRisk,
  parsePdfDssSummary,
  sha1Bytes,
  verifyPdfSignatureCryptoAsync,
} from './formats/pdf/signatures.js';
export { saveFilledPdf, type PdfFormFieldValues } from './formats/pdf/formSave.js';
export * from './formats/pdf/specHelpers.js';

// PPTX (.pptx)
export { parsePptx, parsePptxArchive } from './formats/pptx/index.js';
export {
  effectiveTableStyle,
  emptyStyleSheet,
  headingLevelOf,
  mergeParaProps,
  mergeRunProps,
  parseParagraphProps,
  parseRunProps,
  parseStyles,
  resolveParagraphProps,
  resolveRunProps,
  resolveRunStyle,
  resolveStyleChain,
  toParagraphStyle,
  toRunStyle,
  type ParaProps,
  type ResolvedRun,
  type RunProps,
  type StyleDef,
  type StyleSheet,
  type TableLayer,
  type Toggle,
} from './formats/docx/styles.js';
export {
  EMPTY_NUMBERING,
  NumberingState,
  formatNumber,
  normalizeBullet,
  parseNumbering,
  toLetters,
  toRoman,
  type ListMarker,
  type NumberingDefinitions,
} from './formats/docx/numbering.js';
export { parseTable } from './formats/docx/table.js';
export { parseChartPart, resolveChartAutoTitle } from './formats/docx/chart.js';
export {
  parseDocumentBackground,
  parseSectPr,
  resolveColsCount,
  resolveColsGutterTwips,
  type ParsedSection,
  type SectPrExtras,
} from './formats/docx/sections.js';
export { parseFieldInstruction } from './formats/docx/fields.js';
export { detectImageMime } from './formats/docx/drawing.js';
export { ScriptDetector, scriptOf } from './text/scripts.js';

// Worker coordination
export {
  DocumentLoadCoordinator,
  type AbortSignalLike,
  type DocumentLoader,
  type LoadOutcome,
  type LoadState,
} from './worker/coordinator.js';

// Export & Diff
export {
  exportDocumentToMarkdown,
  exportGridToMarkdownTable,
  type MarkdownExportOptions,
  type RevisionViewMode,
} from './export/markdown.js';
export {
  diffFlowDocuments,
  exportDiffToHtmlReport,
  type DiffBlock,
  type DiffHtmlReportOptions,
  type DiffTableRow,
  type DiffToken,
  type DocumentDiff,
  type DocumentDiffResult,
  type DocumentDiffStats,
} from './diff/diffDocuments.js';

// Metafile transcoding, math verbalization
export { transcodeMetafileToSvg } from './formats/ooxml/metafileToSvg.js';
export { mathMlToLatex, mathMlToSpeech } from './formats/docx/mathLatex.js';

// OpenXPS / XPS 1.0 (ECMA-388)
export {
  deobfuscateOdttf as deobfuscateOxpsOdttf,
  parseOxps,
  parseOxpsArchive,
  parseOxpsColor,
  parseOxpsGlyphIndices,
  parseOxpsMatrix,
  parseOxpsPathData,
  type OxpsGlyphIndexEntry,
  type ParseOxpsOptions,
} from './formats/oxps/index.js';

// Apple iWork (.pages, .key — modern IWA & legacy '05–'09 XML/APXL)
export {
  DEFAULT_SNAPPY_MAX_OUTPUT_BYTES,
  decodeIwaStream,
  decodeSnappyBlock,
  detectIworkApp,
  inspectIworkArchive,
  IWORK_MESSAGE_TYPES,
  loadIworkGraph,
  parseKeynote,
  parseKeynoteArchive,
  parsePages,
  parsePagesArchive,
  type IwaArchiveObject,
  type IwaMessage,
  type IworkApp,
  type IworkArchiveInspection,
  type IworkEra,
  type IworkGraph,
  type IworkMediaAsset,
} from './formats/iwork/index.js';

// Wave 21 spec-fact parsers (Bibliography/CustomXML, PDF XMP/Geo, OPC/OFFCRYPTO, ODF 1.4, PML Modern)
export {
  BIBLIOGRAPHY_NS,
  parseAdditionalCharacteristics,
  parseBibliographySources,
  parseCustomXmlItemProps,
  type AdditionalCharacteristic,
  type BibliographySource,
  type CustomXmlItemProps,
} from './formats/docx/bibliography.js';
export {
  inspectExtGStatePrintControls,
  parsePdfCollectionAndThreads,
  parsePdfViewportsAndMeasure,
  parseXmpProperties,
  type ExtGStatePrintControls,
  type PdfCollectionAndThreadsSummary,
  type PdfCollectionSummary,
  type PdfThreadsSummary,
  type PdfViewportSummary,
} from './formats/pdf/xmpAndGeo.js';
export {
  inspectOffcryptoEncryptionInfo,
  parseMsipSensitivityLabels,
  parseOpcDigitalSignatures,
  validateOpcRelationshipsTransform,
  type MsipSensitivityLabel,
  type OffcryptoEncryptionInspection,
  type OpcDigitalSignaturePartSummary,
  type OpcDigitalSignatureSummary,
  type OpcRelationshipsTransformTarget,
  type OpcSignatureReferenceSummary,
} from './formats/ooxml/opcSecurity.js';
export {
  parseOdf14PackageAudit,
  type Odf14EncryptionAudit,
  type Odf14LinkedSection,
  type Odf14PackageAudit,
  type Odf14RdfGraph,
  type Odf14RdfPart,
  type Odf14SignatureSummary,
} from './formats/odf/odf14Metadata.js';
export {
  parseChartStyleAndColorStyle,
  parsePmlModernComments,
  parsePmlZoomAndTracks,
  type Chart2012Extensions,
  type ChartColorMethod,
  type ChartColorToken,
  type ChartDatalabelsRange,
  type ChartStyleAndColorStyle,
  type ChartStyleEntry,
  type ChartStyleSlot,
  type PmlCommentRelationship,
  type PmlCommentStatus,
  type PmlModernComment,
  type PmlModernReply,
  type PmlReaction,
  type PmlRevisionTrack,
  type PmlSectionZoom,
  type PmlSlideZoom,
  type PmlSummaryTile,
  type PmlSummaryZoom,
  type PmlTaskAssignment,
  type PmlZoomAndTracks,
} from './formats/pptx/modern.js';

/** A coarse progress notification emitted while a document is being opened. `fraction` is monotonic in [0, 1]. */
export interface ParseProgressEvent {
  readonly phase: 'unzip' | 'detect' | 'parse' | 'complete';
  readonly fraction: number;
  readonly detail?: string;
}

function parseArchiveByKind(archive: Archive, kind: PackageKind, options: ParseOptions): OfficeDocumentIR {
  switch (kind) {
    case 'docx':
      return parseDocxArchive(archive, options);
    case 'odf':
      return parseOdtArchive(archive, options);
    case 'odp':
      return parseOdpArchive(archive, options);
    case 'pptx':
      return parsePptxArchive(archive, options);
    case 'oxps':
      return parseOxpsArchive(archive, options);
    case 'pages':
      return parsePagesArchive(archive, options);
    case 'key':
      return parseKeynoteArchive(archive, options);
    case 'pdf':
      throw new DocumentParseError('UNSUPPORTED_FORMAT', 'PDF input is not a package archive');
    case 'xlsx':
      throw new DocumentParseError('UNSUPPORTED_FORMAT', `The ${kind} format is not supported yet`);
    default: {
      if (inspectIworkArchive(archive).encrypted) {
        throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Document is password-protected or encrypted (iWork)');
      }
      throw new DocumentParseError('UNSUPPORTED_FORMAT', 'Unrecognized document format');
    }
  }
}

export interface AsyncParseOptions extends ParseOptions, Pick<PdfParseOptions, 'pdfA11y' | 'pdfA11yOptions'> {
  /** Optional password used to decrypt password-protected OOXML (CFBF Agile) or ODF 1.2–1.4 packages locally via WASM. */
  readonly password?: string;
  /** Optional pre-loaded `@office-document-viewer/wasm-crypto` instance (defaults to lazy `loadWasmCrypto()` only when encrypted). */
  readonly crypto?: WasmCryptoModule;
  /** Optional pre-loaded media decoder (TIFF -> PNG, EMF+ -> SVG); defaults to lazy loading only when such assets exist. */
  readonly wasmMedia?: WasmMediaModuleLike;
  readonly wasmMediaLoader?: () => Promise<WasmMediaModuleLike>;
  /** Set to `false` to skip upgrading TIFF/EMF+ assets (default `true`). */
  readonly decodeLegacyMedia?: boolean;
}

/**
 * Asynchronous version of {@link parseDocument} that supports client-side decryption of password-protected
 * OOXML (CFBF Agile) and ODF (1.2/1.3/1.4 Argon2id, Blowfish CFB, AES-CBC/GCM) packages via the lazy
 * `@office-document-viewer/wasm-crypto` WASM island. Unencrypted documents never load WASM.
 */
export async function parseDocumentAsync(
  bytes: Uint8Array,
  options: AsyncParseOptions = {},
): Promise<OfficeDocumentIR> {
  if (isPdfBytes(bytes)) return parsePdf(bytes, options);
  let workingBytes = bytes;
  if (isCfbfEncryptedContainer(workingBytes)) {
    if (options.password === undefined || options.password === '') {
      throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Document is password-protected (CFBF encrypted container)');
    }
    workingBytes = await decryptOoxmlCfbf(workingBytes, options.password, options.crypto);
  }
  const finish = async (doc: OfficeDocumentIR): Promise<OfficeDocumentIR> =>
    options.decodeLegacyMedia === false ? doc : upgradeLegacyMediaAssets(doc, options);
  if (isFlatOdfXml(workingBytes)) {
    return finish(parseFlatOdf(workingBytes, options));
  }
  let archive = readArchive(workingBytes, options.limits);
  const kind = detectPackageKind(archive);
  if ((kind === 'odf' || kind === 'odp') && isEncryptedOdfArchive(archive)) {
    if (options.password === undefined || options.password === '') {
      throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Document is password-protected (encrypted ODF manifest)');
    }
    archive = await decryptOdfArchive(archive, options.password, options.crypto);
  }
  return finish(parseArchiveByKind(archive, detectPackageKind(archive), options));
}

/**
 * Parses any supported Office document, auto-detecting the format from the package structure.
 * Supports `.docx`, `.odt`, `.odp`, `.pptx`, `.pdf`, `.oxps`, `.pages` and `.key`; other recognized formats throw `UNSUPPORTED_FORMAT`.
 */
export function parseDocument(
  bytes: Uint8Array,
  options: ParseOptions & Pick<PdfParseOptions, 'pdfA11y' | 'pdfA11yOptions'> = {},
): OfficeDocumentIR {
  if (isPdfBytes(bytes)) return parsePdf(bytes, options);
  if (isCfbfEncryptedContainer(bytes)) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Document is an encrypted or legacy OLE compound container (CFBF)');
  }
  if (isFlatOdfXml(bytes)) {
    return parseFlatOdf(bytes, options);
  }
  const archive = readArchive(bytes, options.limits);
  return parseArchiveByKind(archive, detectPackageKind(archive), options);
}

/**
 * Like {@link parseDocument}, but reports coarse progress through `onProgress` (`unzip` → `detect` → `parse` →
 * `complete`). Parsing itself is synchronous, so the callback fires between stages; a throwing callback never aborts the
 * parse. On failure no `complete` event is emitted and the original error propagates.
 */
export function parseDocumentWithProgress(
  bytes: Uint8Array,
  options: ParseOptions & Pick<PdfParseOptions, 'pdfA11y' | 'pdfA11yOptions'> = {},
  onProgress?: (event: ParseProgressEvent) => void,
): OfficeDocumentIR {
  const report = (event: ParseProgressEvent): void => {
    if (onProgress === undefined) return;
    try {
      onProgress(event);
    } catch {
      // Progress observers must never break parsing.
    }
  };
  report({ phase: 'unzip', fraction: 0, detail: `Reading ${bytes.length} bytes` });
  if (isPdfBytes(bytes)) {
    report({ phase: 'detect', fraction: 0.3, detail: 'pdf' });
    report({ phase: 'parse', fraction: 0.35, detail: 'Parsing pdf' });
    const document = parsePdf(bytes, options);
    report({ phase: 'parse', fraction: 0.95, detail: 'Parsed pdf' });
    report({ phase: 'complete', fraction: 1 });
    return document;
  }
  if (isCfbfEncryptedContainer(bytes)) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Document is an encrypted or legacy OLE compound container (CFBF)');
  }
  if (isFlatOdfXml(bytes)) {
    report({ phase: 'detect', fraction: 0.3, detail: 'flat-odf' });
    report({ phase: 'parse', fraction: 0.35, detail: 'Parsing flat ODF' });
    const document = parseFlatOdf(bytes, options);
    report({ phase: 'parse', fraction: 0.95, detail: 'Parsed flat ODF' });
    report({ phase: 'complete', fraction: 1 });
    return document;
  }
  const archive = readArchive(bytes, options.limits);
  report({ phase: 'unzip', fraction: 0.2, detail: 'Archive read' });
  report({ phase: 'detect', fraction: 0.25, detail: 'Detecting document format' });
  const kind = detectPackageKind(archive);
  report({ phase: 'detect', fraction: 0.3, detail: kind });
  report({ phase: 'parse', fraction: 0.35, detail: `Parsing ${kind}` });
  const document = parseArchiveByKind(archive, kind, options);
  report({ phase: 'parse', fraction: 0.95, detail: `Parsed ${kind}` });
  report({ phase: 'complete', fraction: 1 });
  return document;
}
