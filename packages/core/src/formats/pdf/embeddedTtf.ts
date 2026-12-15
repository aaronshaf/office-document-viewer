/**
 * OTS-compliant synthesis of embedded symbolic TrueType /FontFile2 programs (ISO 32000-1 §9.6.6.4, §9.9).
 */
import { isDict, isName, type PdfDict, type PdfObj } from './lexer.js';
import type { PdfReader } from './xref.js';
import type { CMap } from './fonts.js';

const TAG = (s: string): number =>
  (s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3);

interface SfntTable {
  readonly tag: number;
  readonly data: Uint8Array;
}

function readU16(dv: DataView, off: number): number {
  return dv.getUint16(off);
}
function readU32(dv: DataView, off: number): number {
  return dv.getUint32(off);
}

function parseSfntTables(ttf: Uint8Array): SfntTable[] | undefined {
  if (ttf.length < 12) return undefined;
  const dv = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  const sfnt = readU32(dv, 0);
  if (sfnt !== 0x0001_0000 && sfnt !== 0x74727565 && sfnt !== 0x4f54544f) return undefined;
  const numTables = readU16(dv, 4);
  if (numTables < 1 || numTables > 64) return undefined;
  const tables: SfntTable[] = [];
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    if (rec + 16 > ttf.length) return undefined;
    const tag = readU32(dv, rec);
    const offset = readU32(dv, rec + 8);
    const length = readU32(dv, rec + 12);
    if (offset + length > ttf.length) return undefined;
    tables.push({ tag, data: ttf.subarray(offset, offset + length) });
  }
  return tables;
}

function parseCmapSubtable(
  dv: DataView,
  base: number,
  out: Map<number, number>,
): void {
  if (base + 14 > dv.byteLength) return;
  const format = readU16(dv, base);
  if (format === 0) {
    if (base + 262 > dv.byteLength) return;
    for (let i = 0; i < 256; i += 1) {
      const gid = dv.getUint8(base + 6 + i);
      if (gid > 0) out.set(i, gid);
    }
    return;
  }
  if (format === 4) {
    const length = readU16(dv, base + 2);
    if (base + length > dv.byteLength) return;
    const segCountX2 = readU16(dv, base + 6);
    const segCount = segCountX2 / 2;
    const endCodesBase = base + 14;
    const startCodesBase = endCodesBase + segCountX2 + 2;
    const idDeltaBase = startCodesBase + segCountX2;
    const idRangeOffBase = idDeltaBase + segCountX2;
    const glyphIdArrayBase = idRangeOffBase + segCountX2;
    for (let i = 0; i < segCount; i += 1) {
      const endCode = readU16(dv, endCodesBase + i * 2);
      const startCode = readU16(dv, startCodesBase + i * 2);
      const idDelta = readU16(dv, idDeltaBase + i * 2);
      const idRangeOffset = readU16(dv, idRangeOffBase + i * 2);
      if (endCode === 0xffff) break;
      for (let c = startCode; c <= endCode; c += 1) {
        let gid: number;
        if (idRangeOffset === 0) {
          gid = (c + idDelta) & 0xffff;
        } else {
          const idx = idRangeOffset / 2 + (c - startCode) + (i - segCount);
          const gOff = glyphIdArrayBase + idx * 2;
          if (gOff + 2 > dv.byteLength) continue;
          gid = readU16(dv, gOff);
          if (gid !== 0) gid = (gid + idDelta) & 0xffff;
        }
        if (gid > 0) out.set(c, gid);
      }
    }
    return;
  }
  if (format === 6) {
    const firstCode = readU16(dv, base + 6);
    const entryCount = readU16(dv, base + 8);
    const arrBase = base + 10;
    if (arrBase + entryCount * 2 > dv.byteLength) return;
    for (let i = 0; i < entryCount; i += 1) {
      const gid = readU16(dv, arrBase + i * 2);
      if (gid > 0) out.set(firstCode + i, gid);
    }
  }
}

/** Extracts byte-code → GID mappings from (platform 1, encoding 0) or (3, encoding 0) cmap subtables. */
export function extractMacintoshOrSymbolCmap(ttf: Uint8Array): Map<number, number> | undefined {
  const tables = parseSfntTables(ttf);
  if (tables === undefined) return undefined;
  const cmapRec = tables.find((t) => t.tag === TAG('cmap'));
  if (cmapRec === undefined) return undefined;
  const cmap = cmapRec.data;
  if (cmap.length < 4) return undefined;
  const dv = new DataView(cmap.buffer, cmap.byteOffset, cmap.byteLength);
  const numSub = readU16(dv, 2);
  const out = new Map<number, number>();
  for (let i = 0; i < numSub; i += 1) {
    const off = 4 + i * 8;
    if (off + 8 > cmap.length) break;
    const platformId = readU16(dv, off);
    const encodingId = readU16(dv, off + 2);
    const subOff = readU32(dv, off + 4);
    if ((platformId === 1 && encodingId === 0) || (platformId === 3 && encodingId === 0)) {
      parseCmapSubtable(dv, subOff, out);
    }
  }
  return out.size > 0 ? out : undefined;
}

function tableChecksum(data: Uint8Array): number {
  const paddedLen = (data.length + 3) & ~3;
  let sum = 0;
  for (let i = 0; i < paddedLen; i += 4) {
    let v = 0;
    for (let j = 0; j < 4; j += 1) {
      v = (v << 8) | (data[i + j] ?? 0);
    }
    sum = (sum + v) >>> 0;
  }
  return sum >>> 0;
}

function pad4(data: Uint8Array): Uint8Array {
  const rem = data.length % 4;
  if (rem === 0) return data;
  const out = new Uint8Array(data.length + (4 - rem));
  out.set(data);
  return out;
}

function buildFormat4Cmap31(byteToGid: Map<number, number>): Uint8Array {
  const pairs: Array<{ unicode: number; gid: number }> = [];
  for (const [code, gid] of byteToGid) {
    if (code >= 0 && code <= 255 && gid > 0) {
      pairs.push({ unicode: 0xe000 + code, gid });
    }
  }
  pairs.sort((a, b) => a.unicode - b.unicode);
  if (pairs.length === 0) pairs.push({ unicode: 0xe000, gid: 1 });

  // Group into segments with constant idDelta when gids track unicode linearly; else idRangeOffset glyphs.
  type Seg = { start: number; end: number; glyphs: number[] };
  const segments: Seg[] = [];
  let i = 0;
  while (i < pairs.length) {
    const start = pairs[i]!.unicode;
    const glyphs = [pairs[i]!.gid];
    let end = start;
    let j = i + 1;
    while (j < pairs.length && pairs[j]!.unicode === end + 1) {
      end = pairs[j]!.unicode;
      glyphs.push(pairs[j]!.gid);
      j += 1;
    }
    segments.push({ start, end, glyphs });
    i = j;
  }
  // Sentinel segment 0xFFFF.
  segments.push({ start: 0xffff, end: 0xffff, glyphs: [0] });

  const segCount = segments.length;
  const segCountX2 = segCount * 2;
  const endCodes = segments.map((s) => s.end);
  const startCodes = segments.map((s) => s.start);
  const idDelta: number[] = new Array(segCount).fill(0);
  const idRangeOffset: number[] = new Array(segCount).fill(0);
  const glyphIds: number[] = [];

  for (let si = 0; si < segCount - 1; si += 1) {
    const seg = segments[si]!;
    const span = seg.end - seg.start + 1;
    let useDelta = span > 0;
    for (let k = 0; k < span; k += 1) {
      const expected = seg.glyphs[0]! + k;
      if (seg.glyphs[k] !== expected) {
        useDelta = false;
        break;
      }
    }
    if (useDelta && span > 0) {
      idDelta[si] = (seg.glyphs[0]! - seg.start) & 0xffff;
    } else {
      const gStart = glyphIds.length;
      idRangeOffset[si] = 2 * (gStart - si + segCount);
      for (const g of seg.glyphs) glyphIds.push(g);
    }
  }

  // OpenType cmap format 4 sentinel segment (0xFFFF..0xFFFF): idDelta = 1 maps 0xFFFF → (0xFFFF + 1) & 0xFFFF = 0 (.notdef).
  idDelta[segCount - 1] = 1;

  const entrySelector = Math.floor(Math.log2(segCount));
  const searchRange = (2 ** entrySelector) * 2;
  const rangeShift = segCountX2 - searchRange;

  const subLen = 16 + segCountX2 * 4 + glyphIds.length * 2;
  const cmapLen = 4 + 8 + subLen;
  const buf = new Uint8Array(cmapLen);
  const dv = new DataView(buf.buffer);
  let o = 0;
  dv.setUint16(o, 0); o += 2; // version
  dv.setUint16(o, 1); o += 2; // numTables
  dv.setUint16(o, 3); o += 2; // platform 3
  dv.setUint16(o, 1); o += 2; // encoding 1
  dv.setUint32(o, 12); o += 4; // offset to subtable
  dv.setUint16(o, 4); o += 2; // format 4
  dv.setUint16(o, subLen); o += 2;
  dv.setUint16(o, 0); o += 2; // language
  dv.setUint16(o, segCountX2); o += 2;
  dv.setUint16(o, searchRange); o += 2;
  dv.setUint16(o, entrySelector); o += 2;
  dv.setUint16(o, rangeShift); o += 2;
  for (const ec of endCodes) {
    dv.setUint16(o, ec); o += 2;
  }
  dv.setUint16(o, 0); o += 2; // reservedPad
  for (const sc of startCodes) {
    dv.setUint16(o, sc); o += 2;
  }
  for (const d of idDelta) {
    dv.setUint16(o, d); o += 2;
  }
  for (const r of idRangeOffset) {
    dv.setUint16(o, r); o += 2;
  }
  for (const g of glyphIds) {
    dv.setUint16(o, g); o += 2;
  }
  return buf;
}

function readHeadMetrics(ttf: Uint8Array): { ascender: number; descender: number; unitsPerEm: number } {
  const tables = parseSfntTables(ttf);
  const defaultM = { ascender: 800, descender: -200, unitsPerEm: 1000 };
  if (tables === undefined) return defaultM;
  const hhea = tables.find((t) => t.tag === TAG('hhea'));
  const head = tables.find((t) => t.tag === TAG('head'));
  if (hhea === undefined || hhea.data.length < 36) return defaultM;
  const hdv = new DataView(hhea.data.buffer, hhea.data.byteOffset, hhea.data.byteLength);
  const ascender = hdv.getInt16(4);
  const descender = hdv.getInt16(6);
  let unitsPerEm = 1000;
  if (head !== undefined && head.data.length >= 18) {
    const headDv = new DataView(head.data.buffer, head.data.byteOffset, head.data.byteLength);
    unitsPerEm = headDv.getUint16(18);
  }
  return { ascender, descender, unitsPerEm };
}

function synthesizeOs2(headMetrics: ReturnType<typeof readHeadMetrics>, bold: boolean): Uint8Array {
  const buf = new Uint8Array(78);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 0); // version
  dv.setInt16(2, Math.round(headMetrics.ascender * 0.7)); // xAvgCharWidth
  dv.setUint16(4, bold ? 700 : 400); // usWeightClass
  dv.setUint16(6, 5); // usWidthClass
  dv.setUint16(62, 0x0040); // fsSelection Regular
  dv.setInt16(68, headMetrics.ascender); // sTypoAscender
  dv.setInt16(70, headMetrics.descender); // sTypoDescender
  dv.setUint16(72, Math.max(0, headMetrics.ascender)); // usWinAscent
  dv.setUint16(74, Math.max(0, -headMetrics.descender)); // usWinDescent
  dv.setUint16(64, 0xe000); // usFirstCharIndex
  dv.setUint16(66, 0xe0ff); // usLastCharIndex
  return buf;
}

function synthesizePostV3(): Uint8Array {
  const buf = new Uint8Array(32);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x0003_0000);
  return buf;
}

function rebuildSfnt(original: Uint8Array, byteToGid: Map<number, number>, bold: boolean): Uint8Array | undefined {
  const parsed = parseSfntTables(original);
  if (parsed === undefined) return undefined;

  const byTag = new Map<number, Uint8Array>();
  for (const t of parsed) byTag.set(t.tag, t.data);

  const newCmap = buildFormat4Cmap31(byteToGid);
  byTag.set(TAG('cmap'), newCmap);
  if (!byTag.has(TAG('post'))) byTag.set(TAG('post'), synthesizePostV3());
  if (!byTag.has(TAG('OS/2'))) {
    byTag.set(TAG('OS/2'), synthesizeOs2(readHeadMetrics(original), bold));
  }

  const tags = [...byTag.keys()].sort((a, b) => a - b);
  const numTables = tags.length;
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (2 ** entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;

  let offset = 12 + numTables * 16;
  const tableRecords: Array<{ tag: number; data: Uint8Array; offset: number }> = [];
  for (const tag of tags) {
    const data = pad4(byTag.get(tag)!);
    tableRecords.push({ tag, data, offset });
    offset += data.length;
  }

  const out = new Uint8Array(offset);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x0001_0000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, rangeShift);

  let recOff = 12;
  for (const rec of tableRecords) {
    dv.setUint32(recOff, rec.tag);
    dv.setUint32(recOff + 4, tableChecksum(rec.data));
    dv.setUint32(recOff + 8, rec.offset);
    dv.setUint32(recOff + 12, rec.data.length);
    recOff += 16;
    out.set(rec.data, rec.offset);
  }

  // head.checkSumAdjustment
  const headIdx = tableRecords.findIndex((r) => r.tag === TAG('head'));
  if (headIdx >= 0) {
    const headRec = tableRecords[headIdx]!;
    let total = 0;
    for (const rec of tableRecords) {
      total = (total + tableChecksum(rec.data)) >>> 0;
    }
    total = (total + tableChecksum(out.subarray(0, 12))) >>> 0;
    for (let i = 0; i < numTables; i += 1) {
      const ro = 12 + i * 16;
      total = (total + tableChecksum(out.subarray(ro, ro + 16))) >>> 0;
    }
    const adjustment = (0xb1b0afba - total) >>> 0;
    const headOff = headRec.offset + 8;
    dv.setUint32(headOff, adjustment);
  }

  return out;
}

export function isEmptyToUnicode(cmap: CMap | undefined): boolean {
  return cmap === undefined || cmap.size === 0;
}

export function fontDictHasEncoding(reader: PdfReader, dict: PdfDict): boolean {
  if (!dict.m.has('Encoding')) return false;
  const enc = reader.resolve(dict.m.get('Encoding') ?? null);
  return enc !== null && enc !== undefined;
}

/** True for symbolic TrueType with empty /ToUnicode, no /Encoding, and /FontFile2. */
export function isSymbolicEmbeddedTrueType(
  reader: PdfReader,
  dict: PdfDict,
  subtype: string,
  toUnicode: CMap | undefined,
): boolean {
  if (subtype !== 'TrueType') return false;
  const desc = reader.dict(dict.m.get('FontDescriptor'));
  if (desc === undefined || !desc.m.has('FontFile2')) return false;
  const flags = reader.num(desc.m.get('Flags'));
  if (flags === undefined || (flags & 4) === 0) return false;
  if (fontDictHasEncoding(reader, dict)) return false;
  if (!isEmptyToUnicode(toUnicode)) return false;
  return true;
}

let nextSymFontId = 0;

export interface SymbolicFontRegistration {
  readonly cssFamily: string;
  readonly assetId: string;
}

/** Builds an OTS-valid TTF with (3,1) PUA cmap and registers it in `assets`. */
export function registerSymbolicEmbeddedTrueType(
  reader: PdfReader,
  dict: PdfDict,
  assets: Record<string, import('../../ir/types.js').AssetEntry>,
  bold: boolean,
): SymbolicFontRegistration | undefined {
  const desc = reader.dict(dict.m.get('FontDescriptor'));
  if (desc === undefined) return undefined;
  const stream = reader.stream(desc.m.get('FontFile2'));
  if (stream === undefined) return undefined;
  const raw = reader.decoded(stream);
  const byteToGid = extractMacintoshOrSymbolCmap(raw);
  if (byteToGid === undefined) return undefined;
  const rebuilt = rebuildSfnt(raw, byteToGid, bold);
  if (rebuilt === undefined) return undefined;

  nextSymFontId += 1;
  const assetId = `pdf-font-${nextSymFontId}`;
  const cssFamily = `odv-pdf-sym-${nextSymFontId}`;
  assets[assetId] = {
    id: assetId,
    mimeType: 'font/ttf',
    bytes: rebuilt,
    fileName: `${cssFamily}.ttf`,
  };
  return { cssFamily, assetId };
}

/** Reset counter for deterministic tests. */
export function resetSymbolicFontIdCounter(): void {
  nextSymFontId = 0;
}

export function decodeSymbolicByte(code: number): string {
  if (code < 0 || code > 255) return '';
  return String.fromCodePoint(0xe000 + code);
}