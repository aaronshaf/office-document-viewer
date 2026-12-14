import { DocumentParseError } from '../errors.js';
import { NS } from '../xml/namespaces.js';
import { childElements, getAttr, parseXml, type XmlElement } from '../xml/parser.js';
import { getPartText, hasPart, type Archive } from './zip.js';

// ---------------------------------------------------------------------------
// Content types
// ---------------------------------------------------------------------------

export interface ContentTypes {
  /** Lowercased extension -> content type. */
  readonly defaults: ReadonlyMap<string, string>;
  /** Part path (no leading slash) -> content type. */
  readonly overrides: ReadonlyMap<string, string>;
  contentTypeOf(partPath: string): string | undefined;
}

export const CONTENT_TYPES_PART = '[Content_Types].xml';

/**
 * Validates an OPC part name per ECMA-376 Part 2 §9.1.1.1 (Round 18 strict profile):
 * starts with `/`, has at least one non-empty segment, no trailing `/` or `//`, no `.` or `..` segments,
 * no segment ending with `.`, no spaces, backslashes or control characters, only well-formed percent-encoding,
 * and no percent-encoded `/` or `\` (`%2F`, `%5C`, in either case).
 */
export function isValidPartName(name: string): boolean {
  if (!name.startsWith('/')) return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f || c === 0x5c) return false; // control chars, space, backslash
    if (c === 0x25) {
      // '%' must introduce exactly two hex digits
      const hex = name.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return false;
      const upper = hex.toUpperCase();
      if (upper === '2F' || upper === '5C') return false;
      i += 2;
    }
  }
  return name
    .slice(1)
    .split('/')
    .every((seg) => seg.length > 0 && seg !== '.' && seg !== '..' && !seg.endsWith('.'));
}

const lowercaseOverrideCache = new WeakMap<ReadonlyMap<string, string>, Map<string, string>>();

function lowercaseOverrides(overrides: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  let cached = lowercaseOverrideCache.get(overrides);
  if (cached === undefined || cached.size > overrides.size) {
    cached = new Map();
    for (const [key, value] of overrides) {
      const k = (key.startsWith('/') ? key.slice(1) : key).toLowerCase();
      if (!cached.has(k)) cached.set(k, value);
    }
    lowercaseOverrideCache.set(overrides, cached);
  }
  return cached;
}

/**
 * Resolves the content type of an OPC part (ECMA-376 Part 2 §10.1.2.2.3): a case-insensitive `Override` match
 * on the part name wins; otherwise the `Default` for the lower-cased extension after the LAST `.` of the final
 * segment (a dotfile such as `/_rels/.rels` has extension `rels`).
 */
export function resolveContentType(contentTypes: ContentTypes, partName: string): string | undefined {
  const normalized = (partName.startsWith('/') ? partName : `/${partName}`).toLowerCase();
  const override = lowercaseOverrides(contentTypes.overrides).get(normalized.slice(1));
  if (override !== undefined) return override;
  const lastSlash = normalized.lastIndexOf('/');
  const segment = normalized.slice(lastSlash + 1);
  const dot = segment.lastIndexOf('.');
  if (dot === -1 || dot === segment.length - 1) return undefined;
  return contentTypes.defaults.get(segment.slice(dot + 1));
}

/** ASCII case-insensitive OPC part-name equivalence (ECMA-376 Part 2 §9.1.1.1). */
export function partNamesEquivalent(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function parseContentTypes(archive: Archive): ContentTypes {
  const root = parseXml(getPartText(archive, CONTENT_TYPES_PART), CONTENT_TYPES_PART);
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const el of childElements(root, NS.ct)) {
    const contentType = getAttr(el, null, 'ContentType');
    if (contentType === undefined) continue;
    if (el.localName === 'Default') {
      const ext = getAttr(el, null, 'Extension');
      if (ext !== undefined) defaults.set(ext.toLowerCase(), contentType);
    } else if (el.localName === 'Override') {
      const name = getAttr(el, null, 'PartName');
      if (name !== undefined) overrides.set(name.startsWith('/') ? name.slice(1) : name, contentType);
    }
  }
  return {
    defaults,
    overrides,
    contentTypeOf(partPath: string): string | undefined {
      const p = partPath.startsWith('/') ? partPath.slice(1) : partPath;
      const override = overrides.get(p);
      if (override !== undefined) return override;
      const dot = p.lastIndexOf('.');
      return dot === -1 ? undefined : defaults.get(p.slice(dot + 1).toLowerCase());
    },
  };
}

// ---------------------------------------------------------------------------
// Relationships
// ---------------------------------------------------------------------------

export interface Relationship {
  readonly id: string;
  readonly type: string;
  /** Raw `Target` attribute. */
  readonly target: string;
  readonly targetMode: 'Internal' | 'External';
  /** Resolved absolute part path (no leading slash) for internal targets; `undefined` for external or unresolvable ones. */
  readonly partPath?: string;
}

export interface RelationshipSet {
  /** The part owning these relationships; `''` for the package root. */
  readonly sourcePart: string;
  readonly byId: ReadonlyMap<string, Relationship>;
  readonly all: readonly Relationship[];
}

export const EMPTY_RELATIONSHIPS: RelationshipSet = { sourcePart: '', byId: new Map(), all: [] };

/** `word/document.xml` -> `word/_rels/document.xml.rels`; `''` -> `_rels/.rels`. */
export function relsPathFor(partPath: string): string {
  if (partPath === '') return '_rels/.rels';
  const slash = partPath.lastIndexOf('/');
  const dir = slash === -1 ? '' : partPath.slice(0, slash + 1);
  const base = slash === -1 ? partPath : partPath.slice(slash + 1);
  return `${dir}_rels/${base}.rels`;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Resolves a relationship target relative to its source part, per OPC rules.
 * `/word/styles.xml` is absolute; `media/a.png` and `../media/a.png` are relative to the source directory.
 * Throws `UNSAFE_PATH` if the result would escape the package root or contains NUL.
 */
export function resolvePartTarget(sourcePart: string, target: string): string {
  if (target.includes('\0')) {
    throw new DocumentParseError('UNSAFE_PATH', 'Relationship target contains a NUL byte');
  }
  // Strip query/fragment; they are not part names.
  let t = target.replace(/\\/g, '/');
  const hash = t.indexOf('#');
  if (hash !== -1) t = t.slice(0, hash);

  const segments: string[] = [];
  let base: string[];
  if (t.startsWith('/')) {
    base = [];
    t = t.slice(1);
  } else {
    const slash = sourcePart.lastIndexOf('/');
    base = slash === -1 ? [] : sourcePart.slice(0, slash).split('/');
  }
  segments.push(...base);
  for (const seg of t.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (segments.length === 0) {
        throw new DocumentParseError('UNSAFE_PATH', `Relationship target escapes the package root: ${JSON.stringify(target)}`, {
          part: sourcePart,
        });
      }
      segments.pop();
    } else {
      segments.push(seg);
    }
  }
  return segments.join('/');
}

/**
 * Defense in depth for a percent-decoded part path: `resolvePartTarget` already normalized the raw spelling, but
 * decoding can reintroduce what it removed (`%2e%2e`, `%2f`, `%00`, `%5c`). Such a spelling is never looked up.
 */
function isSafeDecodedPath(decoded: string): boolean {
  const path = decoded.replace(/\\/g, '/');
  return !decoded.includes('\0') && !path.startsWith('/') && !/^[a-zA-Z]:/.test(path) && !path.split('/').includes('..');
}

/** Resolves a target and prefers the percent-decoded spelling if only that exists in the archive. */
export function resolvePartTargetInArchive(archive: Archive, sourcePart: string, target: string): string {
  const raw = resolvePartTarget(sourcePart, target);
  if (hasPart(archive, raw)) return raw;
  const decoded = safeDecode(raw);
  if (decoded !== raw && isSafeDecodedPath(decoded) && hasPart(archive, decoded)) return decoded;
  return raw;
}

const STRICT_REL_PREFIX = 'http://purl.oclc.org/ooxml/officeDocument/relationships/';
const TRANSITIONAL_REL_PREFIX = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';

/** Normalizes ISO/IEC 29500 Strict relationship types to their ECMA-376 Transitional spelling. */
export function normalizeRelationshipType(type: string): string {
  return type.startsWith(STRICT_REL_PREFIX) ? TRANSITIONAL_REL_PREFIX + type.slice(STRICT_REL_PREFIX.length) : type;
}

/** Reads the relationships of `partPath` (`''` for the package root). Missing `.rels` yields an empty set. */
export function readRelationships(archive: Archive, partPath: string): RelationshipSet {
  const relsPath = relsPathFor(partPath);
  if (!hasPart(archive, relsPath)) return { sourcePart: partPath, byId: new Map(), all: [] };

  const root = parseXml(getPartText(archive, relsPath), relsPath);
  const byId = new Map<string, Relationship>();
  const all: Relationship[] = [];
  for (const el of childElements(root, NS.rel, 'Relationship')) {
    const id = getAttr(el, null, 'Id');
    const rawType = getAttr(el, null, 'Type');
    const type = rawType === undefined ? undefined : normalizeRelationshipType(rawType);
    const target = getAttr(el, null, 'Target');
    if (id === undefined || type === undefined || target === undefined) continue;
    const external = (getAttr(el, null, 'TargetMode') ?? 'Internal').toLowerCase() === 'external';
    let partTarget: string | undefined;
    if (!external) {
      try {
        partTarget = resolvePartTargetInArchive(archive, partPath, target);
      } catch (error) {
        if (!(error instanceof DocumentParseError)) throw error;
        partTarget = undefined; // unsafe target: left unresolved, never followed
      }
    }
    const rel: Relationship = {
      id,
      type,
      target,
      targetMode: external ? 'External' : 'Internal',
      ...(partTarget !== undefined ? { partPath: partTarget } : {}),
    };
    if (!byId.has(id)) byId.set(id, rel);
    all.push(rel);
  }
  return { sourcePart: partPath, byId, all };
}

/** Relationships whose type URI ends with `typeSuffix` (e.g. `/styles`). */
export function relsOfType(set: RelationshipSet, typeSuffix: string): Relationship[] {
  return set.all.filter((r) => r.type.endsWith(typeSuffix));
}

export function firstRelOfType(set: RelationshipSet, typeSuffix: string): Relationship | undefined {
  return set.all.find((r) => r.type.endsWith(typeSuffix));
}

// ---------------------------------------------------------------------------
// ODF package header and manifest
// ---------------------------------------------------------------------------

export interface OdfMimetypeCheck {
  readonly valid: boolean;
  /** The media type stored in the `mimetype` entry, when the header is valid. */
  readonly mimetype?: string;
  readonly reason?: string;
}

const ZIP_LOCAL_HEADER_SIGNATURE: readonly number[] = [0x50, 0x4b, 0x03, 0x04];
const ODF_MIMETYPE_NAME = 'mimetype';
/** Byte offset of the first entry's name (fixed 30-byte local file header). */
const ZIP_LOCAL_NAME_OFFSET = 30;
/** Byte offset of the stored `mimetype` payload: the name (8 bytes) follows the fixed header. */
const ODF_MIMETYPE_PAYLOAD_OFFSET = ZIP_LOCAL_NAME_OFFSET + ODF_MIMETYPE_NAME.length;

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i] as number);
  return out;
}

/**
 * Verifies the ODF packaging rules for ZIP entry 0 (OASIS ODF 1.3 Part 2 §3.3): the first local file header is
 * `PK\x03\x04` with compression method 0 (stored) and extra field length 0, its name is `mimetype` at byte 30, and
 * the payload starts at byte 38 as exact ASCII media-type bytes with no trailing newline or whitespace.
 */
export function validateOdfMimetypeZipHeader(bytes: Uint8Array): OdfMimetypeCheck {
  const invalid = (reason: string): OdfMimetypeCheck => ({ valid: false, reason });
  if (bytes.length < ZIP_LOCAL_NAME_OFFSET) return invalid('ZIP local file header is truncated');
  if (ZIP_LOCAL_HEADER_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return invalid('first ZIP entry is not a local file header (PK\\x03\\x04)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const method = view.getUint16(8, true);
  if (method !== 0) return invalid(`mimetype entry must be stored uncompressed (method ${method})`);
  const compressedSize = view.getUint32(18, true);
  const uncompressedSize = view.getUint32(22, true);
  const nameLength = view.getUint16(26, true);
  const extraLength = view.getUint16(28, true);
  if (extraLength !== 0) return invalid(`mimetype entry must have no extra field (length ${extraLength})`);
  if (nameLength !== ODF_MIMETYPE_NAME.length || asciiSlice(bytes, ZIP_LOCAL_NAME_OFFSET, ODF_MIMETYPE_PAYLOAD_OFFSET) !== ODF_MIMETYPE_NAME) {
    return invalid('first ZIP entry is not named "mimetype"');
  }
  if (compressedSize !== uncompressedSize) return invalid('mimetype entry size fields disagree');
  if (bytes.length < ODF_MIMETYPE_PAYLOAD_OFFSET + compressedSize) return invalid('mimetype payload is truncated');
  const mimetype = asciiSlice(bytes, ODF_MIMETYPE_PAYLOAD_OFFSET, ODF_MIMETYPE_PAYLOAD_OFFSET + compressedSize);
  if (!/^[\x21-\x7e]+$/.test(mimetype)) {
    return invalid('mimetype payload must be a single ASCII media type with no whitespace or trailing newline');
  }
  return { valid: true, mimetype };
}

const ODF_MANIFEST_NS = 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0';

/**
 * Reads the `manifest:version` attribute of `META-INF/manifest.xml` (ODF 1.2+). Returns `undefined` for malformed XML,
 * a non-manifest root, or a missing or empty version.
 */
export function parseOdfManifestVersion(manifestXml: string): string | undefined {
  let root: XmlElement;
  try {
    root = parseXml(manifestXml, 'META-INF/manifest.xml');
  } catch (error) {
    if (error instanceof DocumentParseError) return undefined;
    throw error;
  }
  if (root.localName !== 'manifest' || root.ns !== ODF_MANIFEST_NS) return undefined;
  const version = getAttr(root, ODF_MANIFEST_NS, 'version')?.trim();
  return version === undefined || version === '' ? undefined : version;
}

// ---------------------------------------------------------------------------
// Interleaved part pieces (ECMA-376 Part 2 §10.1.3.1)
// ---------------------------------------------------------------------------

/** Upper bound on pieces considered for one part, so a hostile package cannot force unbounded work. */
const MAX_INTERLEAVED_PIECES = 4096;

const PIECE_NAME = /^\[(0|[1-9][0-9]{0,6})\](\.last)?\.piece$/i;

/**
 * Reassembles a physical-package part stored as interleaved pieces: `<part>/[0].piece`, `<part>/[1].piece`, ...,
 * `<part>/[n].last.piece` (0-based decimal indices without leading zeros, case-insensitive). Pieces are
 * concatenated in ascending index order.
 *
 * Returns `undefined` when the part has no pieces, or when the sequence is not usable: a gap in the indices,
 * a missing or misplaced `.last` terminal piece, a duplicate index, or more than {@link MAX_INTERLEAVED_PIECES} pieces.
 */
export function reassembleInterleavedPart(archive: Archive, partPath: string): Uint8Array | undefined {
  const base = (partPath.startsWith('/') ? partPath.slice(1) : partPath).replace(/\/+$/, '');
  if (base === '') return undefined;
  const prefix = `${base.toLowerCase()}/`;
  const pieces = new Map<number, Uint8Array>();
  let lastIndex: number | undefined;
  for (const [name, bytes] of archive.parts) {
    const lower = name.toLowerCase();
    if (!lower.startsWith(prefix)) continue;
    const match = PIECE_NAME.exec(name.slice(prefix.length));
    if (match === null) continue;
    const index = Number(match[1]);
    if (pieces.has(index) || pieces.size >= MAX_INTERLEAVED_PIECES) return undefined;
    if (match[2] !== undefined) {
      if (lastIndex !== undefined) return undefined; // two terminal pieces
      lastIndex = index;
    }
    pieces.set(index, bytes);
  }
  if (pieces.size === 0 || lastIndex === undefined || pieces.size !== lastIndex + 1) return undefined;
  let total = 0;
  for (let i = 0; i <= lastIndex; i++) {
    const piece = pieces.get(i);
    if (piece === undefined) return undefined; // gap (also catches pieces beyond the terminal one)
    total += piece.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i <= lastIndex; i++) {
    const piece = pieces.get(i) as Uint8Array;
    out.set(piece, offset);
    offset += piece.length;
  }
  return out;
}
