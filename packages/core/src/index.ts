import { readArchive } from './archive/zip.js';
import { detectPackageKind } from './detect.js';
import { DocumentParseError } from './errors.js';
import { parseDocxArchive, type ParseOptions } from './formats/docx/index.js';
import { parseOdpArchive, parseOdtArchive } from './formats/odf/index.js';
import { parsePptxArchive } from './formats/pptx/index.js';
import type { OfficeDocumentIR } from './ir/types.js';

export * from './ir/types.js';
export { collectIRViolations, IRValidationError, validateDocumentIR } from './ir/validate.js';
export {
  computeDocumentIntegrity,
  type DocumentCounts,
  type DocumentIntegrityReport,
  type FontIntegritySummary,
  type IntegrityGrade,
} from './ir/integrity.js';

export const CORE_VERSION = '2.0.0-alpha.0';

export { DEFAULT_PAGE_SETUP } from './defaults.js';
export { DiagnosticCollector } from './diagnostics.js';
export { DocumentParseError, type DocumentParseErrorCode } from './errors.js';
export { detectPackageKind, type PackageKind } from './detect.js';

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
  partNamesEquivalent,
  readRelationships,
  relsOfType,
  relsPathFor,
  resolvePartTarget,
  type ContentTypes,
  type Relationship,
  type RelationshipSet,
} from './archive/opc.js';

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
  eighthsOfPointToPt,
  emuToPt,
  halfPointsToPt,
  parseIntAttr,
  parseOnOffToken,
  parseToggleAttr,
  twipsToPt,
  type ToggleValue,
} from './formats/ooxml/units.js';
export { applyShade, applyTint, parseTheme, resolveColor, type Theme, type ThemeFonts } from './formats/ooxml/theme.js';
export { deobfuscateOdttf, parseFontTable, type FontTableResult } from './formats/ooxml/fonts.js';

// DOCX
export { parseDocx, parseDocxArchive, type ParseOptions } from './formats/docx/index.js';

// ODF (.odt, .odp)
export { parseOdfBorder, parseOdfLengthPt, parseOdp, parseOdpArchive, parseOdt, parseOdtArchive } from './formats/odf/index.js';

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
export { parseChartPart } from './formats/docx/chart.js';
export { parseDocumentBackground, parseSectPr, type ParsedSection, type SectPrExtras } from './formats/docx/sections.js';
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
  type DiffBlock,
  type DiffToken,
  type DocumentDiff,
  type DocumentDiffStats,
} from './diff/diffDocuments.js';

/**
 * Parses any supported Office document, auto-detecting the format from the package structure.
 * Supports `.docx`, `.odt`, `.odp`, and `.pptx`; other recognized formats throw `UNSUPPORTED_FORMAT`.
 */
export function parseDocument(bytes: Uint8Array, options: ParseOptions = {}): OfficeDocumentIR {
  const archive = readArchive(bytes, options.limits);
  const kind = detectPackageKind(archive);
  switch (kind) {
    case 'docx':
      return parseDocxArchive(archive, options);
    case 'odf':
      return parseOdtArchive(archive, options);
    case 'odp':
      return parseOdpArchive(archive, options);
    case 'pptx':
      return parsePptxArchive(archive, options);
    case 'xlsx':
      throw new DocumentParseError('UNSUPPORTED_FORMAT', `The ${kind} format is not supported yet`);
    default:
      throw new DocumentParseError('UNSUPPORTED_FORMAT', 'Unrecognized document format');
  }
}
