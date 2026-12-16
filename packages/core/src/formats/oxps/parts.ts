import { strFromU8 } from 'fflate';
import {
  firstRelOfType,
  parseContentTypes,
  readRelationships,
  reassembleInterleavedPart,
  resolvePartTarget,
  type ContentTypes,
  type RelationshipSet,
} from '../../archive/opc.js';
import { getPartBytes, hasPart, type Archive } from '../../archive/zip.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import type { DocumentMetadata } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { firstChild, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import { MCE_NS, preprocessMce } from '../ooxml/mce.js';

export const OXPS_NS = 'http://schemas.openxps.org/oxps/v1.0';
export const XPS_NS = 'http://schemas.microsoft.com/xps/2005/06';

export const OXPS_KEY_NS = 'http://schemas.openxps.org/oxps/v1.0/resourcedictionary-key';
export const XPS_KEY_NS = 'http://schemas.microsoft.com/xps/2005/06/resourcedictionary-key';
export const XAML_KEY_NS = 'http://schemas.microsoft.com/winfx/2006/xaml';

export const OXPS_DOCSTRUCT_NS = 'http://schemas.openxps.org/oxps/v1.0/documentstructure';
export const XPS_DOCSTRUCT_NS = 'http://schemas.microsoft.com/xps/2005/06/documentstructure';

export const OXPS_DISCARD_NS = 'http://schemas.openxps.org/oxps/v1.0/discardcontrol';
export const XPS_DISCARD_NS = 'http://schemas.microsoft.com/xps/2005/06/discard-control';

export const OXPS_SIGDEF_NS = 'http://schemas.openxps.org/oxps/v1.0/signature-definitions';
export const XPS_SIGDEF_NS = 'http://schemas.microsoft.com/xps/2005/06/signature-definitions';

export const OXPS_3D_NS = 'http://schemas.openxps.org/oxps-3d/v1.0';

export const OXPS_UNDERSTOOD_URIS: ReadonlySet<string> = new Set([
  NS.xml,
  NS.xmlns,
  MCE_NS,
  OXPS_NS,
  XPS_NS,
  OXPS_KEY_NS,
  XPS_KEY_NS,
  XAML_KEY_NS,
  OXPS_DOCSTRUCT_NS,
  XPS_DOCSTRUCT_NS,
  OXPS_DISCARD_NS,
  XPS_DISCARD_NS,
  OXPS_SIGDEF_NS,
  XPS_SIGDEF_NS,
  NS.rel,
  NS.ct,
  NS.cp,
  NS.dc,
  NS.dcterms,
  'http://www.w3.org/2001/XMLSchema-instance',
]);

/** Physical-to-logical scale: 96 DPI logical XPS units -> 72 DPI PostScript points (`72 / 96 = 0.75`). */
export const XPS_TO_PT = 0.75;

const INTERLEAVED_PIECE_RE = /^(.+)\/\[(0|[1-9][0-9]{0,6})\](?:\.last)?\.piece$/i;

/**
 * Reassembles any OPC interleaved parts (`{part}/[0].piece`..`{part}/[N].last.piece`) into a unified `Archive` view
 * so standard OPC helpers (`parseContentTypes`, `readRelationships`, `getPartBytes`, `hasPart`) work transparently.
 */
export function materializeInterleavedArchive(archive: Archive): Archive {
  const candidates = new Map<string, string>();
  for (const name of archive.parts.keys()) {
    const m = INTERLEAVED_PIECE_RE.exec(name);
    if (m === null) continue;
    const base = m[1] as string;
    const lower = base.toLowerCase();
    if (!candidates.has(lower)) candidates.set(lower, base);
  }
  if (candidates.size === 0) return archive;

  const parts = new Map(archive.parts);
  const lowerIndex = new Map(archive.lowerIndex);
  let totalBytes = archive.totalBytes;

  for (const [lower, base] of candidates) {
    if (hasPart(archive, base)) continue;
    const assembled = reassembleInterleavedPart(archive, base);
    if (assembled === undefined) continue;
    parts.set(base, assembled);
    if (!lowerIndex.has(lower)) lowerIndex.set(lower, base);
    totalBytes += assembled.length;
  }

  return { parts, totalBytes, lowerIndex };
}

/**
 * Decodes UTF-8 or UTF-16 (LE/BE BOM) XML bytes into a string per ECMA-388 §9.3.1.
 */
export function decodeOxpsXmlBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return strFromU8(bytes.subarray(3));
  }
  return strFromU8(bytes);
}

/**
 * Checks that an XML prolog does not declare a DTD (`<!DOCTYPE`), per ECMA-388 §9.3.1 entity-expansion defense.
 */
function assertNoDtdProlog(xml: string, part: string): void {
  let i = 0;
  const len = xml.length;
  while (i < len) {
    const ch = xml.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d || ch === 0xfeff) {
      i += 1;
      continue;
    }
    if (ch !== 0x3c /* < */) break;
    if (xml.startsWith('<?', i)) {
      const end = xml.indexOf('?>', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (xml.startsWith('<!--', i)) {
      const end = xml.indexOf('-->', i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<!DOCTYPE', i) || xml.startsWith('<!doctype', i)) {
      throw new DocumentParseError('MALFORMED_XML', 'DTD declarations are prohibited in OXPS/XPS XML parts', { part });
    }
    break;
  }
}

/**
 * Reads, DTD-checks, parses, and MCE-preprocesses an OXPS/XPS XML part.
 */
export function parseOxpsXmlPart(archive: Archive, partPath: string): XmlElement {
  const raw = decodeOxpsXmlBytes(getPartBytes(archive, partPath));
  assertNoDtdProlog(raw, partPath);
  const parsed = parseXml(raw, partPath);
  return preprocessMce(parsed, { understoodUris: OXPS_UNDERSTOOD_URIS, strictIgnorable: false });
}

export type OxpsVariant = 'oxps-1.0' | 'xps-1.0';

/**
 * Detects whether an archive is OpenXPS (ECMA-388) or Microsoft XPS 1.0 from root relationships,
 * `[Content_Types].xml`, and root markup namespaces.
 */
export function detectOxpsVariant(
  rootRels: RelationshipSet,
  contentTypes: ContentTypes | undefined,
  fdseqRoot: XmlElement | undefined,
): OxpsVariant {
  const fixedRep = firstRelOfType(rootRels, '/fixedrepresentation');
  if (fixedRep !== undefined) {
    if (fixedRep.type === `${OXPS_NS}/fixedrepresentation`) return 'oxps-1.0';
    if (fixedRep.type === `${XPS_NS}/fixedrepresentation`) return 'xps-1.0';
  }
  if (fdseqRoot?.ns === OXPS_NS) return 'oxps-1.0';
  if (fdseqRoot?.ns === XPS_NS) return 'xps-1.0';
  if (contentTypes !== undefined) {
    for (const ct of contentTypes.defaults.values()) {
      if (ct === 'application/oxps') return 'oxps-1.0';
      if (ct === 'application/vnd.ms-xpsdocument') return 'xps-1.0';
    }
    if (contentTypes.defaults.has('oxps')) return 'oxps-1.0';
  }
  return 'xps-1.0';
}

/**
 * Resolves an internal package URI relative to `sourcePart`, tolerating both OpenXPS relative URIs
 * and MS-XPS 1.0 package-rooted `/...` URIs as well as percent-encoding. Returns `undefined` for unsafe/external URIs.
 */
export function resolveOxpsUri(archive: Archive, sourcePart: string, rawUri: string): string | undefined {
  const trimmed = rawUri.trim();
  if (trimmed === '') return undefined;
  const hash = trimmed.indexOf('#');
  const withoutFrag = hash === -1 ? trimmed : trimmed.slice(0, hash);
  if (withoutFrag === '') return sourcePart;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(withoutFrag)) return undefined;
  try {
    const resolved = resolvePartTarget(sourcePart, withoutFrag);
    if (hasPart(archive, resolved)) return resolved;
    try {
      const decoded = decodeURIComponent(resolved);
      if (decoded !== resolved && !decoded.includes('..') && !decoded.includes('\0') && hasPart(archive, decoded)) {
        return decoded;
      }
    } catch {
      // ignore invalid percent encoding
    }
    return resolved;
  } catch (error) {
    if (error instanceof DocumentParseError) return undefined;
    throw error;
  }
}

/**
 * Locates the FixedDocumentSequence root part path via `/_rels/.rels` StartPart relationship,
 * `[Content_Types].xml`, or standard fallback names.
 */
export function findFixedDocumentSequencePath(
  archive: Archive,
  rootRels: RelationshipSet,
  contentTypes: ContentTypes | undefined,
): string {
  const fixedRep =
    firstRelOfType(rootRels, `${OXPS_NS}/fixedrepresentation`) ??
    firstRelOfType(rootRels, `${XPS_NS}/fixedrepresentation`) ??
    firstRelOfType(rootRels, '/fixedrepresentation');
  if (fixedRep?.partPath !== undefined && hasPart(archive, fixedRep.partPath)) {
    return fixedRep.partPath;
  }

  if (contentTypes !== undefined) {
    for (const [partPath, ct] of contentTypes.overrides) {
      if (
        (ct === 'application/vnd.ms-package.xps-fixeddocumentsequence+xml' ||
          ct.includes('xps-fixeddocumentsequence')) &&
        hasPart(archive, partPath)
      ) {
        return partPath;
      }
    }
  }

  for (const fallback of ['FixedDocumentSequence.fdseq', 'FixedDocSeq.fdseq']) {
    if (hasPart(archive, fallback)) return fallback;
  }

  for (const partPath of archive.parts.keys()) {
    if (partPath.toLowerCase().endsWith('.fdseq')) return partPath;
  }

  throw new DocumentParseError('MISSING_PART', 'OXPS/XPS package is missing a FixedDocumentSequence root part');
}

/**
 * Safely parses `ContentTypes` if `[Content_Types].xml` is present; records a warning otherwise.
 */
export function tryParseContentTypes(archive: Archive, diagnostics: DiagnosticCollector): ContentTypes | undefined {
  if (!hasPart(archive, '[Content_Types].xml')) return undefined;
  try {
    return parseContentTypes(archive);
  } catch (error) {
    if (error instanceof DocumentParseError) {
      diagnostics.warn(error.code, '[Content_Types].xml', `Content types could not be parsed: ${error.message}`);
      return undefined;
    }
    throw error;
  }
}

/**
 * Reads `docProps/core.xml` (or `metadata/core-properties` relationship) into `DocumentMetadata`.
 */
export function readOxpsCoreProperties(
  archive: Archive,
  rootRels: RelationshipSet,
  diagnostics: DiagnosticCollector,
): DocumentMetadata {
  const rel = firstRelOfType(rootRels, '/core-properties');
  const path =
    rel?.partPath !== undefined && hasPart(archive, rel.partPath)
      ? rel.partPath
      : hasPart(archive, 'docProps/core.xml')
        ? 'docProps/core.xml'
        : undefined;
  if (path === undefined) return {};

  try {
    const root = parseOxpsXmlPart(archive, path);
    const read = (ns: string, localName: string): string | undefined => {
      const el = firstChild(root, ns, localName);
      const val = el === undefined ? undefined : textContent(el).trim();
      return val === undefined || val === '' ? undefined : val;
    };
    const title = read(NS.dc, 'title');
    const author = read(NS.dc, 'creator');
    const subject = read(NS.dc, 'subject');
    const createdAt = read(NS.dcterms, 'created');
    const modifiedAt = read(NS.dcterms, 'modified');
    const language = read(NS.dc, 'language');
    return {
      ...(title !== undefined ? { title } : {}),
      ...(author !== undefined ? { author } : {}),
      ...(subject !== undefined ? { subject } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(modifiedAt !== undefined ? { modifiedAt } : {}),
      ...(language !== undefined ? { language } : {}),
    };
  } catch (error) {
    if (error instanceof DocumentParseError) {
      diagnostics.warn(error.code, path, `Core properties could not be parsed: ${error.message}`);
      return {};
    }
    throw error;
  }
}

/**
 * Validates and tolerates an optional package-level `DiscardControl` part without aborting parsing.
 */
export function readDiscardControlSafe(
  archive: Archive,
  rootRels: RelationshipSet,
  diagnostics: DiagnosticCollector,
): void {
  const rel =
    firstRelOfType(rootRels, '/discard-control') ??
    firstRelOfType(rootRels, '/discardcontrol');
  const path = rel?.partPath;
  if (path === undefined || !hasPart(archive, path)) return;
  try {
    parseOxpsXmlPart(archive, path);
  } catch (error) {
    if (error instanceof DocumentParseError) {
      diagnostics.warn(error.code, path, `DiscardControl part could not be parsed: ${error.message}`);
      return;
    }
    throw error;
  }
}

/**
 * Safely reads relationships for a part; malformed `.rels` records a warning instead of crashing.
 */
export function readOxpsRelationshipsSafe(
  archive: Archive,
  partPath: string,
  diagnostics: DiagnosticCollector,
): RelationshipSet {
  try {
    return readRelationships(archive, partPath);
  } catch (error) {
    if (error instanceof DocumentParseError) {
      diagnostics.warn(error.code, partPath || '_rels/.rels', `Relationships could not be parsed: ${error.message}`);
      return { sourcePart: partPath, byId: new Map(), all: [] };
    }
    throw error;
  }
}
