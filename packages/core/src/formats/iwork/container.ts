import { gunzipSync, strFromU8 } from 'fflate';
import { readArchive, type Archive, type ZipLimits } from '../../archive/zip.js';
import { DocumentParseError } from '../../errors.js';
import type { DocumentMetadata } from '../../ir/types.js';
import { detectImageMime } from '../media/mime.js';
import {
  decodeProtoFields,
  getString,
  getUint,
  parseIwaArchives,
  type IwaArchiveObject,
} from './protobuf.js';
import { decodeIwaStream } from './snappy.js';

export type IworkEra = 'iwork-13-iwa' | 'iwork-18-indexzip' | 'iwork-09-xml' | 'unknown';
export type IworkApp = 'pages' | 'key' | 'numbers' | 'unknown';

export interface IworkMediaAsset {
  readonly fileName: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface IworkArchiveInspection {
  readonly era: IworkEra;
  readonly app: IworkApp;
  readonly encrypted: boolean;
  readonly packagePrefix: string;
  readonly hasIndexZip: boolean;
  readonly iwaPaths: readonly string[];
  readonly xmlIndexPath?: string;
}

export interface IworkGraph {
  readonly era: IworkEra;
  readonly app: IworkApp;
  readonly objects: Map<number, IwaArchiveObject>;
  readonly byType: Map<number, IwaArchiveObject[]>;
  readonly rootId: number | undefined;
  readonly mediaById: Map<number, IworkMediaAsset>;
  readonly mediaByName: Map<string, Uint8Array>;
  readonly metadata: DocumentMetadata;
  readonly previewImage?: { readonly bytes: Uint8Array; readonly mimeType: string };
  readonly previewPdf?: Uint8Array;
  readonly xmlIndexText?: string;
}

const PACKAGE_PREFIX_RE = /^([^/]+\.(?:pages|key|numbers))\//i;

const EXTRA_MEDIA_MIME: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  aac: 'audio/aac',
  caf: 'audio/x-caf',
  m4v: 'video/mp4',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  heic: 'image/heic',
};

function detectIworkMediaMime(bytes: Uint8Array, fileName: string): string {
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return 'application/pdf';
  }
  const imgMime = detectImageMime(bytes, fileName);
  if (imgMime !== 'application/octet-stream') return imgMime;
  const dot = fileName.lastIndexOf('.');
  const ext = dot === -1 ? '' : fileName.slice(dot + 1).toLowerCase();
  return EXTRA_MEDIA_MIME[ext] ?? 'application/octet-stream';
}

function detectPackagePrefix(partNames: Iterable<string>): string {
  let commonPrefix: string | undefined;
  for (const rawName of partNames) {
    const name = rawName.startsWith('/') ? rawName.slice(1) : rawName;
    if (name === '') continue;
    const match = PACKAGE_PREFIX_RE.exec(name);
    if (!match) return '';
    const prefix = `${match[1]!}/`;
    if (commonPrefix === undefined) {
      commonPrefix = prefix;
    } else if (commonPrefix.toLowerCase() !== prefix.toLowerCase()) {
      return '';
    }
  }
  return commonPrefix ?? '';
}

function buildLogicalMap(archive: Archive, packagePrefix: string): Map<string, { logical: string; bytes: Uint8Array }> {
  const map = new Map<string, { logical: string; bytes: Uint8Array }>();
  const prefixLen = packagePrefix.length;
  for (const [rawKey, bytes] of archive.parts) {
    const logical = prefixLen > 0 && rawKey.toLowerCase().startsWith(packagePrefix.toLowerCase())
      ? rawKey.slice(prefixLen)
      : rawKey;
    const lower = logical.toLowerCase();
    if (!map.has(lower)) {
      map.set(lower, { logical, bytes });
    }
  }
  return map;
}

function inferAppFromPrefix(packagePrefix: string): IworkApp {
  const lower = packagePrefix.toLowerCase();
  if (lower.endsWith('.pages/')) return 'pages';
  if (lower.endsWith('.key/')) return 'key';
  if (lower.endsWith('.numbers/')) return 'numbers';
  return 'unknown';
}

function inferAppFromXmlText(xmlText: string): IworkApp {
  const head = xmlText.slice(0, 2048);
  if (/<sl:document[\s>]/i.test(head)) return 'pages';
  if (/<key:presentation[\s>]/i.test(head)) return 'key';
  if (/<ls:document[\s>]/i.test(head)) return 'numbers';
  return 'unknown';
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseXmlPlistDict(xml: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const pairRe = /<key>([\s\S]*?)<\/key>\s*(?:<(string|date|integer|real)>([\s\S]*?)<\/\2>|<(true|false)\s*\/>)/gi;
  let match: RegExpExecArray | null;
  while ((match = pairRe.exec(xml)) !== null) {
    const key = decodeXmlEntities(match[1]!.trim());
    if (match[4] !== undefined) {
      result[key] = match[4].toLowerCase() === 'true';
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const tag = match[2].toLowerCase();
      const rawVal = decodeXmlEntities(match[3].trim());
      if (tag === 'integer' || tag === 'real') {
        const num = Number(rawVal);
        result[key] = Number.isFinite(num) ? num : rawVal;
      } else {
        result[key] = rawVal;
      }
    }
  }
  return result;
}

function parseXmlPlistStringArray(xml: string): string[] {
  const items: string[] = [];
  const strRe = /<string>([\s\S]*?)<\/string>/gi;
  let match: RegExpExecArray | null;
  while ((match = strRe.exec(xml)) !== null) {
    items.push(decodeXmlEntities(match[1]!.trim()));
  }
  return items;
}

function readBigEndianUint(bytes: Uint8Array, offset: number, size: number): number {
  let val = 0;
  for (let i = 0; i < size; i++) {
    val = val * 256 + bytes[offset + i]!;
  }
  return val;
}

function parseBinaryPlist(bytes: Uint8Array): unknown {
  if (bytes.length < 40) return undefined;
  if (strFromU8(bytes.subarray(0, 8)) !== 'bplist00') return undefined;

  const trailerOffset = bytes.length - 32;
  const offsetIntSize = bytes[trailerOffset + 6]!;
  const objectRefSize = bytes[trailerOffset + 7]!;
  const numObjects = readBigEndianUint(bytes, trailerOffset + 8, 8);
  const topObject = readBigEndianUint(bytes, trailerOffset + 16, 8);
  const offsetTableOffset = readBigEndianUint(bytes, trailerOffset + 24, 8);

  if (
    offsetIntSize < 1 ||
    offsetIntSize > 8 ||
    objectRefSize < 1 ||
    objectRefSize > 8 ||
    numObjects <= 0 ||
    numObjects > 100_000 ||
    topObject >= numObjects ||
    offsetTableOffset + numObjects * offsetIntSize > trailerOffset
  ) {
    return undefined;
  }

  const offsets = new Array<number>(numObjects);
  for (let i = 0; i < numObjects; i++) {
    offsets[i] = readBigEndianUint(bytes, offsetTableOffset + i * offsetIntSize, offsetIntSize);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const visiting = new Set<number>();

  const readIntSize = (markerLow: number, pos: number): { count: number; nextPos: number } => {
    if (markerLow !== 0x0f) return { count: markerLow, nextPos: pos };
    if (pos >= offsetTableOffset) return { count: 0, nextPos: pos };
    const intMarker = bytes[pos++]!;
    if ((intMarker & 0xf0) !== 0x10) return { count: 0, nextPos: pos };
    const byteLen = 1 << (intMarker & 0x0f);
    if (pos + byteLen > offsetTableOffset) return { count: 0, nextPos: pos };
    return { count: readBigEndianUint(bytes, pos, byteLen), nextPos: pos + byteLen };
  };

  const readObject = (idx: number): unknown => {
    if (idx < 0 || idx >= numObjects || visiting.has(idx)) return undefined;
    const objOffset = offsets[idx]!;
    if (objOffset >= offsetTableOffset) return undefined;
    visiting.add(idx);
    try {
      const marker = bytes[objOffset]!;
      const kind = marker >> 4;
      const low = marker & 0x0f;
      let pos = objOffset + 1;

      if (kind === 0x0) {
        if (low === 0x08) return false;
        if (low === 0x09) return true;
        return null;
      }
      if (kind === 0x1) {
        const byteLen = 1 << low;
        if (pos + byteLen > offsetTableOffset) return undefined;
        if (byteLen === 8) return Number(view.getBigInt64(pos, false));
        return readBigEndianUint(bytes, pos, byteLen);
      }
      if (kind === 0x2) {
        const byteLen = 1 << low;
        if (pos + byteLen > offsetTableOffset) return undefined;
        if (byteLen === 4) return view.getFloat32(pos, false);
        if (byteLen === 8) return view.getFloat64(pos, false);
        return undefined;
      }
      if (kind === 0x3 && low === 0x3) {
        if (pos + 8 > offsetTableOffset) return undefined;
        const appleSec = view.getFloat64(pos, false);
        return new Date((appleSec + 978307200) * 1000).toISOString();
      }
      if (kind === 0x4) {
        const sz = readIntSize(low, pos);
        if (sz.nextPos + sz.count > offsetTableOffset) return undefined;
        return bytes.subarray(sz.nextPos, sz.nextPos + sz.count);
      }
      if (kind === 0x5) {
        const sz = readIntSize(low, pos);
        if (sz.nextPos + sz.count > offsetTableOffset) return undefined;
        return strFromU8(bytes.subarray(sz.nextPos, sz.nextPos + sz.count));
      }
      if (kind === 0x6) {
        const sz = readIntSize(low, pos);
        const byteLen = sz.count * 2;
        if (sz.nextPos + byteLen > offsetTableOffset) return undefined;
        let out = '';
        for (let i = 0; i < byteLen; i += 2) {
          out += String.fromCharCode(view.getUint16(sz.nextPos + i, false));
        }
        return out;
      }
      if (kind === 0xa) {
        const sz = readIntSize(low, pos);
        if (sz.nextPos + sz.count * objectRefSize > offsetTableOffset) return undefined;
        const arr: unknown[] = [];
        for (let i = 0; i < sz.count; i++) {
          const ref = readBigEndianUint(bytes, sz.nextPos + i * objectRefSize, objectRefSize);
          arr.push(readObject(ref));
        }
        return arr;
      }
      if (kind === 0xd) {
        const sz = readIntSize(low, pos);
        if (sz.nextPos + sz.count * 2 * objectRefSize > offsetTableOffset) return undefined;
        const dict: Record<string, unknown> = {};
        for (let i = 0; i < sz.count; i++) {
          const keyRef = readBigEndianUint(bytes, sz.nextPos + i * objectRefSize, objectRefSize);
          const valRef = readBigEndianUint(
            bytes,
            sz.nextPos + (sz.count + i) * objectRefSize,
            objectRefSize,
          );
          const k = readObject(keyRef);
          if (typeof k === 'string') {
            dict[k] = readObject(valRef);
          }
        }
        return dict;
      }
      return undefined;
    } finally {
      visiting.delete(idx);
    }
  };

  return readObject(topObject);
}

function parsePlistRecord(bytes: Uint8Array): Record<string, unknown> | undefined {
  if (bytes.length >= 8 && strFromU8(bytes.subarray(0, 8)) === 'bplist00') {
    const parsed = parseBinaryPlist(bytes);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  }
  const text = strFromU8(bytes);
  if (text.includes('<plist') || text.includes('<dict')) {
    return parseXmlPlistDict(text);
  }
  return undefined;
}

function parsePlistArray(bytes: Uint8Array): string[] {
  if (bytes.length >= 8 && strFromU8(bytes.subarray(0, 8)) === 'bplist00') {
    const parsed = parseBinaryPlist(bytes);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  }
  return parseXmlPlistStringArray(strFromU8(bytes));
}

function hasEncryptionMarkerPath(logicalPaths: Iterable<string>): boolean {
  for (const p of logicalPaths) {
    const lower = p.toLowerCase();
    if (lower.endsWith('.iwph') || lower.includes('iwencrypt')) return true;
  }
  return false;
}

function readXmlIndexBytes(logicalMap: Map<string, { logical: string; bytes: Uint8Array }>): {
  path: string;
  text: string;
} | undefined {
  const xmlEntry = logicalMap.get('index.xml');
  if (xmlEntry) {
    return { path: xmlEntry.logical, text: strFromU8(xmlEntry.bytes) };
  }
  const apxlEntry = logicalMap.get('index.apxl');
  if (apxlEntry) {
    return { path: apxlEntry.logical, text: strFromU8(apxlEntry.bytes) };
  }
  const gzEntry = logicalMap.get('index.apxl.gz');
  if (gzEntry) {
    try {
      return { path: gzEntry.logical, text: strFromU8(gunzipSync(gzEntry.bytes)) };
    } catch {
      return { path: gzEntry.logical, text: '' };
    }
  }
  return undefined;
}

/**
 * Inspects an unzipped iWork package to determine its container era, application hint,
 * encryption status, optional `.pages`/`.key`/`.numbers` bundle prefix, and index paths.
 */
export function inspectIworkArchive(archive: Archive): IworkArchiveInspection {
  const packagePrefix = detectPackagePrefix(archive.parts.keys());
  const logicalMap = buildLogicalMap(archive, packagePrefix);

  const iwaPaths: string[] = [];
  let hasIndexZip = false;
  let hasDocumentIwa = false;
  let hasSlideIwa = false;
  let hasDocumentIdentifier = false;

  for (const [lower, entry] of logicalMap) {
    if (lower === 'index.zip') {
      hasIndexZip = true;
    } else if (lower.endsWith('.iwa')) {
      iwaPaths.push(entry.logical);
      if (lower === 'index/document.iwa' || lower === 'document.iwa') {
        hasDocumentIwa = true;
      }
      if (/^index\/(?:master)?slide[^/]*\.iwa$/i.test(lower)) {
        hasSlideIwa = true;
      }
    } else if (lower === 'metadata/documentidentifier') {
      hasDocumentIdentifier = true;
    }
  }

  let era: IworkEra = 'unknown';
  let xmlIndexPath: string | undefined;
  let xmlText: string | undefined;

  if (hasIndexZip) {
    era = 'iwork-18-indexzip';
  } else if (iwaPaths.length > 0) {
    era = 'iwork-13-iwa';
  } else {
    const xmlEntry = readXmlIndexBytes(logicalMap);
    if (xmlEntry !== undefined) {
      era = 'iwork-09-xml';
      xmlIndexPath = xmlEntry.path;
      xmlText = xmlEntry.text;
    }
  }

  let encrypted = hasEncryptionMarkerPath(logicalMap.keys());
  const propsEntry = logicalMap.get('metadata/properties.plist');
  if (!encrypted && propsEntry !== undefined) {
    const props = parsePlistRecord(propsEntry.bytes);
    if (props?.['hasPassword'] === true) {
      encrypted = true;
    }
  }
  if (!encrypted && era === 'iwork-13-iwa' && hasDocumentIdentifier && !hasDocumentIwa) {
    encrypted = true;
  }
  if (!encrypted && era === 'unknown' && hasDocumentIdentifier) {
    encrypted = true;
  }
  if (!encrypted && era === 'iwork-09-xml') {
    if (xmlText === undefined || xmlText.trim() === '' || /<sf:encrypted\b|sf:encrypted\s*=/i.test(xmlText)) {
      encrypted = true;
    }
  }

  let app = inferAppFromPrefix(packagePrefix);
  if (app === 'unknown') {
    if (hasSlideIwa) {
      app = 'key';
    } else if (xmlIndexPath?.toLowerCase().startsWith('index.apxl')) {
      app = 'key';
    } else if (xmlText !== undefined) {
      app = inferAppFromXmlText(xmlText);
    }
  }

  return {
    era,
    app,
    encrypted,
    packagePrefix,
    hasIndexZip,
    iwaPaths,
    ...(xmlIndexPath !== undefined ? { xmlIndexPath } : {}),
  };
}

/**
 * Fast iWork application detector that inspects container metadata and, when needed,
 * decodes only `Index/Document.iwa` (or inspects `Index.zip` entry names) to distinguish
 * Pages (`'pages'`), Keynote (`'key'`), and Numbers (`'numbers'`).
 */
export function detectIworkApp(archive: Archive, limits: Partial<ZipLimits> = {}): IworkApp {
  const inspection = inspectIworkArchive(archive);
  if (inspection.era === 'unknown') return 'unknown';
  if (inspection.app !== 'unknown') return inspection.app;
  if (inspection.encrypted) return 'unknown';

  const logicalMap = buildLogicalMap(archive, inspection.packagePrefix);
  let docIwaBytes: Uint8Array | undefined =
    logicalMap.get('index/document.iwa')?.bytes ?? logicalMap.get('document.iwa')?.bytes;

  if (docIwaBytes === undefined && inspection.hasIndexZip) {
    const indexZipEntry = logicalMap.get('index.zip');
    if (indexZipEntry !== undefined) {
      try {
        const innerArchive = readArchive(indexZipEntry.bytes, limits);
        for (const [innerPath, innerBytes] of innerArchive.parts) {
          const lower = innerPath.toLowerCase();
          if (/(?:^|\/)(?:master)?slide[^/]*\.iwa$/i.test(lower)) {
            return 'key';
          }
          if (lower === 'index/document.iwa' || lower === 'document.iwa') {
            docIwaBytes = innerBytes;
          }
        }
      } catch {
        return 'unknown';
      }
    }
  }

  if (docIwaBytes === undefined) return 'unknown';

  try {
    const uncompressed = decodeIwaStream(docIwaBytes, limits.maxTotalBytes);
    const objects = parseIwaArchives(uncompressed);
    const byType = new Map<number, IwaArchiveObject[]>();
    for (const obj of objects) {
      for (const msg of obj.messages) {
        let bucket = byType.get(msg.type);
        if (bucket === undefined) {
          bucket = [];
          byType.set(msg.type, bucket);
        }
        bucket.push(obj);
      }
    }
    return detectAppFromGraph(inspection.app, byType, inspection.iwaPaths);
  } catch {
    return 'unknown';
  }
}

function buildMetadata(logicalMap: Map<string, { logical: string; bytes: Uint8Array }>): DocumentMetadata {
  const mutable: { -readonly [K in keyof DocumentMetadata]: DocumentMetadata[K] } = {};
  const customProperties: Record<string, string> = {};

  const propsEntry = logicalMap.get('metadata/properties.plist');
  if (propsEntry !== undefined) {
    const props = parsePlistRecord(propsEntry.bytes);
    if (props) {
      if (typeof props['fileFormatVersion'] === 'string') {
        mutable.officeVersion = props['fileFormatVersion'];
      }
      if (typeof props['title'] === 'string') mutable.title = props['title'];
      if (typeof props['author'] === 'string') mutable.author = props['author'];
      if (typeof props['created'] === 'string') mutable.createdAt = props['created'];
      if (typeof props['modified'] === 'string') mutable.modifiedAt = props['modified'];
      for (const [k, v] of Object.entries(props)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          customProperties[k] = String(v);
        }
      }
    }
  }

  const buildHistoryEntry =
    logicalMap.get('metadata/buildversionhistory.plist') ?? logicalMap.get('buildversionhistory.plist');
  if (buildHistoryEntry !== undefined) {
    const builds = parsePlistArray(buildHistoryEntry.bytes);
    if (builds.length > 0) {
      mutable.application = builds[builds.length - 1]!;
    }
  }

  if (Object.keys(customProperties).length > 0) {
    mutable.customProperties = customProperties;
  }

  return mutable;
}

function findPreviewImage(
  logicalMap: Map<string, { logical: string; bytes: Uint8Array }>,
): { readonly bytes: Uint8Array; readonly mimeType: string } | undefined {
  const candidates = [
    'preview.jpg',
    'preview-web.jpg',
    'quicklook/thumbnail.jpg',
    'preview.png',
    'preview-web.png',
    'quicklook/thumbnail.png',
    'preview-micro.jpg',
  ];
  for (const key of candidates) {
    const entry = logicalMap.get(key);
    if (entry !== undefined && entry.bytes.length > 0) {
      return {
        bytes: entry.bytes,
        mimeType: detectIworkMediaMime(entry.bytes, entry.logical),
      };
    }
  }
  return undefined;
}

function detectAppFromGraph(
  hint: IworkApp,
  byType: Map<number, IwaArchiveObject[]>,
  iwaPaths: readonly string[],
): IworkApp {
  if (byType.has(10000)) return 'pages';
  if (byType.has(5) || byType.has(4)) return 'key';
  for (const p of iwaPaths) {
    if (/(?:^|\/)(?:master)?slide[^/]*\.iwa$/i.test(p)) return 'key';
  }
  if (byType.has(2) || byType.has(12006) || byType.has(12009)) return 'numbers';
  return hint;
}

/**
 * Loads the complete iWork object graph, media lookup maps, metadata plists,
 * and QuickLook/preview fallbacks from an `Archive`.
 */
export function loadIworkGraph(archive: Archive, limits: Partial<ZipLimits> = {}): IworkGraph {
  const inspection = inspectIworkArchive(archive);
  if (inspection.encrypted) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Document is password-protected or encrypted');
  }
  if (inspection.era === 'unknown') {
    throw new DocumentParseError('UNSUPPORTED_FORMAT', 'Archive is not a recognized iWork document');
  }

  const logicalMap = buildLogicalMap(archive, inspection.packagePrefix);
  const hasDocumentIdentifier = logicalMap.has('metadata/documentidentifier');

  // Unpack nested Index.zip when present (iWork '18+ package layout).
  const allIwaEntries: { logical: string; bytes: Uint8Array }[] = [];
  for (const p of inspection.iwaPaths) {
    const entry = logicalMap.get(p.toLowerCase());
    if (entry) allIwaEntries.push(entry);
  }

  if (inspection.hasIndexZip) {
    const indexZipEntry = logicalMap.get('index.zip');
    if (indexZipEntry === undefined) {
      throw new DocumentParseError('MISSING_PART', 'Missing Index.zip part', { part: 'Index.zip' });
    }
    let innerArchive: Archive;
    try {
      innerArchive = readArchive(indexZipEntry.bytes, limits);
    } catch (error) {
      if (hasDocumentIdentifier && error instanceof DocumentParseError && error.code === 'INVALID_ZIP') {
        throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Encrypted iWork Index.zip cannot be opened', {
          part: indexZipEntry.logical,
          cause: error,
        });
      }
      throw error;
    }
    for (const [innerPath, innerBytes] of innerArchive.parts) {
      if (innerPath.toLowerCase().endsWith('.iwa')) {
        allIwaEntries.push({ logical: innerPath, bytes: innerBytes });
      }
    }
  }

  const metadata = buildMetadata(logicalMap);
  const previewImage = findPreviewImage(logicalMap);
  const previewPdf = logicalMap.get('quicklook/preview.pdf')?.bytes;

  if (inspection.era === 'iwork-09-xml') {
    const xmlEntry = readXmlIndexBytes(logicalMap);
    return {
      era: inspection.era,
      app: inspection.app,
      objects: new Map(),
      byType: new Map(),
      rootId: undefined,
      mediaById: new Map(),
      mediaByName: new Map(),
      metadata,
      ...(previewImage !== undefined ? { previewImage } : {}),
      ...(previewPdf !== undefined ? { previewPdf } : {}),
      ...(xmlEntry !== undefined ? { xmlIndexText: xmlEntry.text } : {}),
    };
  }

  const docIwa = allIwaEntries.find((e) => {
    const l = e.logical.toLowerCase();
    return l === 'index/document.iwa' || l === 'document.iwa';
  });
  if (docIwa === undefined) {
    if (hasDocumentIdentifier) {
      throw new DocumentParseError(
        'ENCRYPTED_DOCUMENT',
        'iWork package has Metadata/DocumentIdentifier without readable Index/Document.iwa',
      );
    }
    throw new DocumentParseError('MISSING_PART', 'Missing Index/Document.iwa', { part: 'Index/Document.iwa' });
  }

  const objects = new Map<number, IwaArchiveObject>();
  const byType = new Map<number, IwaArchiveObject[]>();
  const maxIwaBytes = limits.maxTotalBytes;

  for (const entry of allIwaEntries) {
    let uncompressed: Uint8Array;
    try {
      uncompressed = decodeIwaStream(entry.bytes, maxIwaBytes);
    } catch (error) {
      if (
        hasDocumentIdentifier &&
        (entry === docIwa || entry.logical.toLowerCase().endsWith('metadata.iwa')) &&
        error instanceof DocumentParseError &&
        error.code === 'CORRUPT_ARCHIVE'
      ) {
        throw new DocumentParseError(
          'ENCRYPTED_DOCUMENT',
          `Encrypted or unreadable IWA stream: ${entry.logical}`,
          { part: entry.logical, cause: error },
        );
      }
      throw error;
    }

    const parsedObjects = parseIwaArchives(uncompressed);
    for (const obj of parsedObjects) {
      objects.set(obj.identifier, obj);
      for (const msg of obj.messages) {
        let bucket = byType.get(msg.type);
        if (bucket === undefined) {
          bucket = [];
          byType.set(msg.type, bucket);
        }
        bucket.push(obj);
      }
    }
  }

  // Index Data/* media entries and resolve TSP.DataInfo from Index/Metadata.iwa.
  const mediaByName = new Map<string, Uint8Array>();
  const dataLowerMap = new Map<string, { logical: string; bytes: Uint8Array }>();
  for (const [lower, entry] of logicalMap) {
    if (lower.startsWith('data/') && lower.length > 5) {
      mediaByName.set(entry.logical, entry.bytes);
      dataLowerMap.set(lower, entry);
      const base = lower.slice(5);
      if (!dataLowerMap.has(base)) {
        dataLowerMap.set(base, entry);
      }
    }
  }

  const mediaById = new Map<number, IworkMediaAsset>();
  const pkgMetaObj = byType.get(11006)?.[0] ?? objects.get(2);
  if (pkgMetaObj !== undefined) {
    const pkgMsg = pkgMetaObj.messages.find((m) => m.type === 11006) ?? pkgMetaObj.messages[0];
    if (pkgMsg !== undefined) {
      for (const field of pkgMsg.fields) {
        if (field.fieldNumber !== 4 || field.wireType !== 2 || field.bytes === undefined) continue;
        const df = decodeProtoFields(field.bytes);
        const id = getUint(df, 1);
        if (id === undefined) continue;
        const preferredName = getString(df, 3);
        const fileName = getString(df, 4);
        const matched =
          (fileName !== undefined
            ? (dataLowerMap.get(`data/${fileName.toLowerCase()}`) ?? dataLowerMap.get(fileName.toLowerCase()))
            : undefined) ??
          (preferredName !== undefined
            ? (dataLowerMap.get(`data/${preferredName.toLowerCase()}`) ??
              dataLowerMap.get(preferredName.toLowerCase()))
            : undefined);
        if (matched !== undefined) {
          const resolvedName = fileName ?? preferredName ?? matched.logical;
          mediaById.set(id, {
            fileName: resolvedName,
            mimeType: detectIworkMediaMime(matched.bytes, resolvedName),
            bytes: matched.bytes,
          });
        }
      }
    }
  }

  const rootId = objects.has(1)
    ? 1
    : (byType.get(10000)?.[0]?.identifier ?? byType.get(1)?.[0]?.identifier);
  const app = detectAppFromGraph(
    inspection.app,
    byType,
    allIwaEntries.map((e) => e.logical),
  );

  return {
    era: inspection.era,
    app,
    objects,
    byType,
    rootId,
    mediaById,
    mediaByName,
    metadata,
    ...(previewImage !== undefined ? { previewImage } : {}),
    ...(previewPdf !== undefined ? { previewPdf } : {}),
  };
}
