import { firstRelOfType, parseContentTypes, readRelationships } from './archive/opc.js';
import { getPartText, hasPart, type Archive } from './archive/zip.js';
import { DocumentParseError } from './errors.js';
import { detectIworkApp } from './formats/iwork/container.js';
import { isMacroEnabledContentType } from './formats/ooxml/security.js';

export type PackageKind = 'docx' | 'pptx' | 'xlsx' | 'odf' | 'odp' | 'pdf' | 'oxps' | 'pages' | 'key' | 'unknown';

/** Identifies the package family from `[Content_Types].xml` / root relationships, falling back to well-known part names. */
export function detectPackageKind(archive: Archive): PackageKind {
  if (hasPart(archive, 'mimetype') && !hasPart(archive, '[Content_Types].xml')) {
    return isOdfPresentation(archive) ? 'odp' : 'odf';
  }
  if (hasPart(archive, '[Content_Types].xml')) {
    const rootRels = readRelationships(archive, '');
    const fixedRep =
      firstRelOfType(rootRels, 'http://schemas.openxps.org/oxps/v1.0/fixedrepresentation') ??
      firstRelOfType(rootRels, 'http://schemas.microsoft.com/xps/2005/06/fixedrepresentation') ??
      firstRelOfType(rootRels, '/fixedrepresentation');
    if (fixedRep !== undefined) return 'oxps';
    const mainPath = firstRelOfType(rootRels, '/officeDocument')?.partPath;
    if (mainPath !== undefined) {
      const type = parseContentTypes(archive).contentTypeOf(mainPath) ?? '';
      if (type.includes('wordprocessingml') || type.includes('ms-word')) return 'docx';
      if (type.includes('presentationml') || type.includes('ms-powerpoint')) return 'pptx';
      if (type.includes('spreadsheetml') || type.includes('ms-excel')) return 'xlsx';
      if (type.includes('oxps-fixeddocumentsequence') || type.includes('ms-package.xps-fixeddocumentsequence')) {
        return 'oxps';
      }
    }
    if (hasPart(archive, 'word/document.xml')) return 'docx';
    if (hasPart(archive, 'ppt/presentation.xml')) return 'pptx';
    if (hasPart(archive, 'xl/workbook.xml')) return 'xlsx';
    if (hasPart(archive, 'FixedDocumentSequence.fdseq') || hasPart(archive, 'FixedDocSeq.fdseq')) return 'oxps';
  }
  const iworkApp = detectIworkApp(archive);
  if (iworkApp === 'pages' || iworkApp === 'key') return iworkApp;
  return 'unknown';
}

/**
 * `true` when the package carries macro content: a macro-enabled main content type (`.docm`, `.pptm`, `.xlsm`, …),
 * a macro-enabled override in `[Content_Types].xml`, or a `vbaProject.bin` part anywhere in the package.
 * Macros are never executed; this only supports reporting. Malformed content types or root relationships yield `false`.
 */
export function detectMacroEnabled(archive: Archive): boolean {
  for (const name of archive.parts.keys()) {
    if (name.slice(name.lastIndexOf('/') + 1).toLowerCase() === 'vbaproject.bin') return true;
  }
  if (!hasPart(archive, '[Content_Types].xml')) return false;
  try {
    const contentTypes = parseContentTypes(archive);
    for (const contentType of contentTypes.overrides.values()) {
      if (isMacroEnabledContentType(contentType)) return true;
    }
    const mainPath = firstRelOfType(readRelationships(archive, ''), '/officeDocument')?.partPath;
    if (mainPath !== undefined && isMacroEnabledContentType(contentTypes.contentTypeOf(mainPath) ?? '')) return true;
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    return false;
  }
  return false;
}

/** An OpenDocument package is a presentation by its `mimetype`, or by `<office:presentation>` in `content.xml`. */
function isOdfPresentation(archive: Archive): boolean {
  const mime = getPartText(archive, 'mimetype').trim();
  if (mime.startsWith('application/vnd.oasis.opendocument.presentation')) return true;
  if (mime.startsWith('application/vnd.oasis.opendocument.text')) return false;
  if (!hasPart(archive, 'content.xml')) return false;
  return /<office:presentation[\s>/]/.test(getPartText(archive, 'content.xml'));
}

/**
 * `true` when `bytes` carries the `%PDF-` header within the first 1024 bytes (ISO 32000-1 §7.5.2; leading BOM,
 * whitespace or junk before the header is tolerated).
 */
export function isPdfBytes(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, 1024 + 5) - 5;
  for (let i = 0; i <= end; i += 1) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 && bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2d) return true;
  }
  return false;
}

/** Identifies the document family of raw bytes: `'pdf'` by magic header, otherwise `'unknown'` (archives need `detectPackageKind`). */
export function detectBytesKind(bytes: Uint8Array): 'pdf' | 'unknown' {
  return isPdfBytes(bytes) ? 'pdf' : 'unknown';
}
