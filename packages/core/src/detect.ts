import { firstRelOfType, parseContentTypes, readRelationships } from './archive/opc.js';
import { getPartText, hasPart, type Archive } from './archive/zip.js';

export type PackageKind = 'docx' | 'pptx' | 'xlsx' | 'odf' | 'odp' | 'unknown';

/** Identifies the package family from `[Content_Types].xml` / root relationships, falling back to well-known part names. */
export function detectPackageKind(archive: Archive): PackageKind {
  if (hasPart(archive, 'mimetype') && !hasPart(archive, '[Content_Types].xml')) {
    return isOdfPresentation(archive) ? 'odp' : 'odf';
  }
  if (hasPart(archive, '[Content_Types].xml')) {
    const mainPath = firstRelOfType(readRelationships(archive, ''), '/officeDocument')?.partPath;
    if (mainPath !== undefined) {
      const type = parseContentTypes(archive).contentTypeOf(mainPath) ?? '';
      if (type.includes('wordprocessingml') || type.includes('ms-word')) return 'docx';
      if (type.includes('presentationml') || type.includes('ms-powerpoint')) return 'pptx';
      if (type.includes('spreadsheetml') || type.includes('ms-excel')) return 'xlsx';
    }
    if (hasPart(archive, 'word/document.xml')) return 'docx';
    if (hasPart(archive, 'ppt/presentation.xml')) return 'pptx';
    if (hasPart(archive, 'xl/workbook.xml')) return 'xlsx';
  }
  return 'unknown';
}

/** An OpenDocument package is a presentation by its `mimetype`, or by `<office:presentation>` in `content.xml`. */
function isOdfPresentation(archive: Archive): boolean {
  const mime = getPartText(archive, 'mimetype').trim();
  if (mime.startsWith('application/vnd.oasis.opendocument.presentation')) return true;
  if (mime.startsWith('application/vnd.oasis.opendocument.text')) return false;
  if (!hasPart(archive, 'content.xml')) return false;
  return /<office:presentation[\s>/]/.test(getPartText(archive, 'content.xml'));
}
