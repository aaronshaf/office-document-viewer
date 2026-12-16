import { getPartBytes, hasPart, type Archive } from '../../archive/zip.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import type { AssetEntry, FontDescriptor } from '../../ir/types.js';
import { resolveOxpsUri } from './parts.js';

const GUID_STEM_RE = /^\{?([0-9a-fA-F]{8})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{12})\}?$/;

/**
 * Extracts the 32-hex-digit GUID from an `.odttf` / `.odttc` URI's filename stem.
 * Returns `null` if the filename stem does not encode a valid 16-byte GUID.
 */
function extractGuidHex(fontUri: string): string | null {
  const hash = fontUri.indexOf('#');
  let clean = hash === -1 ? fontUri : fontUri.slice(0, hash);
  const query = clean.indexOf('?');
  if (query !== -1) clean = clean.slice(0, query);
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const fileName = slash === -1 ? clean : clean.slice(slash + 1);
  if (fileName === '') return null;
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const match = GUID_STEM_RE.exec(stem);
  if (match === null) return null;
  return `${match[1]}${match[2]}${match[3]}${match[4]}${match[5]}`;
}

/**
 * De-obfuscates an `.odttf` / `.odttc` font stream per ECMA-388 §12.2.2 (§9.1.7.3) and MS-XPS 1.0 §2.1.7.3:
 * extracts the 32-hex-digit GUID from `fontUri`'s filename stem as 16 big-endian bytes, reverses the byte order
 * to `[b15..b0]`, and XORs bytes `0..15` and `16..31` of a copy of `bytes` with those reversed 16 bytes.
 * Returns `null` if `fontUri` lacks a valid GUID or `bytes` is empty.
 */
export function deobfuscateOdttf(bytes: Uint8Array, fontUri: string): Uint8Array | null {
  if (bytes.length === 0) return null;
  const hex = extractGuidHex(fontUri);
  if (hex === null) return null;

  const reversedKey = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    reversedKey[15 - i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  const out = bytes.slice();
  const limit = Math.min(32, out.length);
  for (let i = 0; i < limit; i += 1) {
    out[i] = (out[i] as number) ^ (reversedKey[i % 16] as number);
  }
  return out;
}

export function detectOxpsFontMime(bytes: Uint8Array): 'font/otf' | 'font/ttf' {
  if (bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x54 && bytes[2] === 0x54 && bytes[3] === 0x4f) {
    return 'font/otf';
  }
  return 'font/ttf';
}

function tagCode(s: string): number {
  return (s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3);
}

const TAG_HEAD = tagCode('head');
const TAG_MAXP = tagCode('maxp');
const TAG_HHEA = tagCode('hhea');
const TAG_HMTX = tagCode('hmtx');
const TAG_CMAP = tagCode('cmap');
const TAG_NAME = tagCode('name');
const TAG_OS2 = tagCode('OS/2');
const TAG_TTCF = tagCode('ttcf');

export interface OxpsFontMetrics {
  readonly familyName?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly unitsPerEm: number;
  readonly numGlyphs: number;
  readonly cmap: ReadonlyMap<number, number>;
  advanceWidthForGid(gid: number): number | undefined;
}

interface TableSlice {
  readonly offset: number;
  readonly length: number;
}

function locateSfntDirectoryOffset(dv: DataView, byteLength: number, faceIndex: number): number | undefined {
  if (byteLength < 12) return undefined;
  const tag = dv.getUint32(0);
  if (tag === TAG_TTCF) {
    if (byteLength < 16) return undefined;
    const numFonts = dv.getUint32(8);
    if (faceIndex < 0 || faceIndex >= numFonts) return undefined;
    const offPos = 12 + faceIndex * 4;
    if (offPos + 4 > byteLength) return undefined;
    return dv.getUint32(offPos);
  }
  return 0;
}

function readSfntTableMap(bytes: Uint8Array, faceIndex: number): Map<number, TableSlice> | undefined {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = locateSfntDirectoryOffset(dv, bytes.length, faceIndex);
  if (base === undefined || base + 12 > bytes.length) return undefined;
  const version = dv.getUint32(base);
  if (version !== 0x0001_0000 && version !== 0x4f54544f && version !== 0x74727565) return undefined;
  const numTables = dv.getUint16(base + 4);
  if (numTables < 1 || numTables > 128) return undefined;
  const map = new Map<number, TableSlice>();
  for (let i = 0; i < numTables; i += 1) {
    const rec = base + 12 + i * 16;
    if (rec + 16 > bytes.length) break;
    const tag = dv.getUint32(rec);
    const offset = dv.getUint32(rec + 8);
    const length = dv.getUint32(rec + 12);
    if (offset + length <= bytes.length) {
      map.set(tag, { offset, length });
    }
  }
  return map;
}

function readNameTableFamily(bytes: Uint8Array, slice: TableSlice | undefined): string | undefined {
  if (slice === undefined || slice.length < 6) return undefined;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + slice.offset, slice.length);
  const count = dv.getUint16(2);
  const storageOffset = dv.getUint16(4);
  if (storageOffset >= slice.length) return undefined;

  let fallbackName: string | undefined;
  for (const targetNameId of [16, 1]) {
    for (let i = 0; i < count; i += 1) {
      const rec = 6 + i * 12;
      if (rec + 12 > slice.length) break;
      const platformId = dv.getUint16(rec);
      const encodingId = dv.getUint16(rec + 2);
      const nameId = dv.getUint16(rec + 6);
      if (nameId !== targetNameId) continue;
      const len = dv.getUint16(rec + 8);
      const off = storageOffset + dv.getUint16(rec + 10);
      if (off + len > slice.length || len === 0) continue;
      const raw = bytes.subarray(slice.offset + off, slice.offset + off + len);
      if (platformId === 3 || platformId === 0) {
        const decoded = new TextDecoder('utf-16be').decode(raw).trim();
        if (decoded !== '') return decoded;
      } else if (platformId === 1 && encodingId === 0 && fallbackName === undefined) {
        const decoded = new TextDecoder('latin1').decode(raw).trim();
        if (decoded !== '') fallbackName = decoded;
      }
    }
  }
  return fallbackName;
}

function parseCmapSubtableInto(
  bytes: Uint8Array,
  tableOffset: number,
  tableLength: number,
  subRelOffset: number,
  out: Map<number, number>,
): void {
  if (subRelOffset + 4 > tableLength) return;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + tableOffset, tableLength);
  const format = dv.getUint16(subRelOffset);
  if (format === 0) {
    if (subRelOffset + 262 > tableLength) return;
    for (let c = 0; c < 256; c += 1) {
      const gid = dv.getUint8(subRelOffset + 6 + c);
      if (gid > 0) out.set(c, gid);
    }
  } else if (format === 4) {
    if (subRelOffset + 14 > tableLength) return;
    const len = dv.getUint16(subRelOffset + 2);
    if (subRelOffset + len > tableLength) return;
    const segCountX2 = dv.getUint16(subRelOffset + 6);
    const segCount = segCountX2 / 2;
    const endCodes = subRelOffset + 14;
    const startCodes = endCodes + segCountX2 + 2;
    const idDeltas = startCodes + segCountX2;
    const idRangeOffs = idDeltas + segCountX2;
    const glyphIds = idRangeOffs + segCountX2;
    if (glyphIds > tableLength) return;
    for (let i = 0; i < segCount; i += 1) {
      const endCode = dv.getUint16(endCodes + i * 2);
      if (endCode === 0xffff) break;
      const startCode = dv.getUint16(startCodes + i * 2);
      const idDelta = dv.getUint16(idDeltas + i * 2);
      const idRangeOffset = dv.getUint16(idRangeOffs + i * 2);
      for (let c = startCode; c <= endCode; c += 1) {
        let gid: number;
        if (idRangeOffset === 0) {
          gid = (c + idDelta) & 0xffff;
        } else {
          const idx = idRangeOffset / 2 + (c - startCode) + (i - segCount);
          const gOff = glyphIds + idx * 2;
          if (gOff + 2 > tableLength) continue;
          gid = dv.getUint16(gOff);
          if (gid !== 0) gid = (gid + idDelta) & 0xffff;
        }
        if (gid > 0 && !out.has(c)) out.set(c, gid);
      }
    }
  } else if (format === 6) {
    if (subRelOffset + 10 > tableLength) return;
    const first = dv.getUint16(subRelOffset + 6);
    const count = dv.getUint16(subRelOffset + 8);
    if (subRelOffset + 10 + count * 2 > tableLength) return;
    for (let i = 0; i < count; i += 1) {
      const gid = dv.getUint16(subRelOffset + 10 + i * 2);
      if (gid > 0 && !out.has(first + i)) out.set(first + i, gid);
    }
  } else if (format === 12) {
    if (subRelOffset + 16 > tableLength) return;
    const numGroups = Math.min(dv.getUint32(subRelOffset + 12), 65536);
    if (subRelOffset + 16 + numGroups * 12 > tableLength) return;
    for (let i = 0; i < numGroups; i += 1) {
      const gOff = subRelOffset + 16 + i * 12;
      const start = dv.getUint32(gOff);
      const end = Math.min(dv.getUint32(gOff + 4), start + 65535);
      const startGid = dv.getUint32(gOff + 8);
      for (let c = start; c <= end; c += 1) {
        const gid = startGid + (c - start);
        if (gid > 0 && !out.has(c)) out.set(c, gid);
      }
    }
  }
}

function readCmap(bytes: Uint8Array, slice: TableSlice | undefined): Map<number, number> {
  const out = new Map<number, number>();
  if (slice === undefined || slice.length < 4) return out;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + slice.offset, slice.length);
  const numSubtables = dv.getUint16(2);
  const candidates: Array<{ priority: number; offset: number }> = [];
  for (let i = 0; i < numSubtables; i += 1) {
    const rec = 4 + i * 8;
    if (rec + 8 > slice.length) break;
    const platformId = dv.getUint16(rec);
    const encodingId = dv.getUint16(rec + 2);
    const offset = dv.getUint32(rec + 4);
    let priority = 99;
    if (platformId === 3 && encodingId === 10) priority = 1;
    else if (platformId === 3 && encodingId === 1) priority = 2;
    else if (platformId === 3 && (encodingId >= 2 && encodingId <= 5)) priority = 3;
    else if (platformId === 3 && encodingId === 0) priority = 4;
    else if (platformId === 0) priority = 5;
    else if (platformId === 1 && encodingId === 0) priority = 6;
    candidates.push({ priority, offset });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  for (const c of candidates) {
    parseCmapSubtableInto(bytes, slice.offset, slice.length, c.offset, out);
  }
  return out;
}

/**
 * Extracts minimal OpenType/TrueType metrics (family name, style flags, `unitsPerEm`, `cmap`, `hmtx`)
 * for accurate `Glyphs` run width calculation and `FontDescriptor` generation.
 */
export function parseOxpsFontMetrics(bytes: Uint8Array, faceIndex = 0): OxpsFontMetrics | undefined {
  const tables = readSfntTableMap(bytes, faceIndex);
  if (tables === undefined) return undefined;

  const head = tables.get(TAG_HEAD);
  let unitsPerEm = 1000;
  let headBold = false;
  let headItalic = false;
  if (head !== undefined && head.length >= 46) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + head.offset, head.length);
    const upm = dv.getUint16(18);
    if (upm > 0) unitsPerEm = upm;
    const macStyle = dv.getUint16(44);
    headBold = (macStyle & 0x01) !== 0;
    headItalic = (macStyle & 0x02) !== 0;
  }

  const os2 = tables.get(TAG_OS2);
  let os2Bold = false;
  let os2Italic = false;
  if (os2 !== undefined && os2.length >= 64) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + os2.offset, os2.length);
    const fsSelection = dv.getUint16(62);
    os2Italic = (fsSelection & 0x01) !== 0;
    os2Bold = (fsSelection & 0x20) !== 0;
  }

  const maxp = tables.get(TAG_MAXP);
  const numGlyphs =
    maxp !== undefined && maxp.length >= 6
      ? new DataView(bytes.buffer, bytes.byteOffset + maxp.offset, maxp.length).getUint16(4)
      : 0;

  const hhea = tables.get(TAG_HHEA);
  const numHMetrics =
    hhea !== undefined && hhea.length >= 36
      ? new DataView(bytes.buffer, bytes.byteOffset + hhea.offset, hhea.length).getUint16(34)
      : 0;

  const hmtx = tables.get(TAG_HMTX);
  const familyName = readNameTableFamily(bytes, tables.get(TAG_NAME));
  const cmap = readCmap(bytes, tables.get(TAG_CMAP));

  const hmtxDv =
    hmtx !== undefined ? new DataView(bytes.buffer, bytes.byteOffset + hmtx.offset, hmtx.length) : undefined;

  const bold = os2Bold || headBold;
  const italic = os2Italic || headItalic;

  return {
    ...(familyName !== undefined ? { familyName } : {}),
    ...(bold ? { bold: true } : {}),
    ...(italic ? { italic: true } : {}),
    unitsPerEm,
    numGlyphs,
    cmap,
    advanceWidthForGid(gid: number): number | undefined {
      if (hmtx === undefined || hmtxDv === undefined || numHMetrics === 0 || gid < 0) return undefined;
      const idx = gid < numHMetrics ? gid : numHMetrics - 1;
      const off = idx * 4;
      if (off + 2 > hmtx.length) return undefined;
      return hmtxDv.getUint16(off);
    },
  };
}

export interface RegisteredOxpsFont {
  readonly assetId: string;
  readonly fontFamily: string;
  readonly metrics: OxpsFontMetrics | undefined;
}

/**
 * Manages de-obfuscation, deduplication, and registration of embedded OXPS/XPS fonts into `assets` and `fonts`.
 */
export class OxpsFontRegistry {
  private readonly byKey = new Map<string, RegisteredOxpsFont>();
  private readonly assetsRecord: Record<string, AssetEntry> = {};
  private readonly fontDescriptors: FontDescriptor[] = [];
  private nextId = 1;

  constructor(
    private readonly archive: Archive,
    private readonly diagnostics: DiagnosticCollector,
    private readonly extractEmbeddedFonts: boolean,
  ) {}

  resolveFont(
    sourcePart: string,
    rawFontUri: string,
    deviceFontName?: string,
  ): RegisteredOxpsFont | undefined {
    const hash = rawFontUri.indexOf('#');
    const faceIndex =
      hash === -1 ? 0 : Math.max(0, Number.parseInt(rawFontUri.slice(hash + 1), 10) || 0);
    const partPath = resolveOxpsUri(this.archive, sourcePart, rawFontUri);
    if (partPath === undefined || !hasPart(this.archive, partPath)) {
      this.diagnostics.warn('MISSING_FONT', sourcePart, `Embedded font part not found: ${rawFontUri}`);
      return undefined;
    }

    const cacheKey = `${partPath.toLowerCase()}#${faceIndex}`;
    const cached = this.byKey.get(cacheKey);
    if (cached !== undefined) return cached;

    const rawBytes = getPartBytes(this.archive, partPath);
    const lowerPath = partPath.toLowerCase();
    const isObfuscated = lowerPath.endsWith('.odttf') || lowerPath.endsWith('.odttc');
    let fontBytes = rawBytes;
    if (isObfuscated) {
      const decoded = deobfuscateOdttf(rawBytes, partPath);
      if (decoded === null) {
        this.diagnostics.warn(
          'INVALID_ODTTF_GUID',
          partPath,
          `Could not de-obfuscate font ${partPath}: filename does not contain a valid GUID`,
        );
      } else {
        fontBytes = decoded;
      }
    }

    const metrics = parseOxpsFontMetrics(fontBytes, faceIndex);
    const fileName = partPath.slice(partPath.lastIndexOf('/') + 1);
    const stem = fileName.includes('.') ? fileName.slice(0, fileName.lastIndexOf('.')) : fileName;
    const fontFamily = metrics?.familyName ?? deviceFontName ?? `oxps-font-${this.nextId}`;

    const assetId = `oxps-font-${this.nextId}`;
    this.nextId += 1;

    if (this.extractEmbeddedFonts) {
      const mimeType = detectOxpsFontMime(fontBytes);
      const cleanName = isObfuscated ? `${stem}.${mimeType === 'font/otf' ? 'otf' : 'ttf'}` : fileName;
      this.assetsRecord[assetId] = {
        id: assetId,
        mimeType,
        bytes: fontBytes,
        fileName: cleanName,
      };
      this.fontDescriptors.push({
        name: fontFamily,
        embedded: { regularAssetId: assetId },
      });
    } else {
      this.fontDescriptors.push({ name: fontFamily });
    }

    const entry: RegisteredOxpsFont = { assetId, fontFamily, metrics };
    this.byKey.set(cacheKey, entry);
    return entry;
  }

  get assets(): Readonly<Record<string, AssetEntry>> {
    return this.assetsRecord;
  }

  get fonts(): readonly FontDescriptor[] {
    return this.fontDescriptors;
  }
}
