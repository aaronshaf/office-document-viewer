/**
 * OTS-compliant synthesis and repair of embedded TrueType/OpenType font programs (ISO 32000-1 §9.6.6.4, §9.9).
 */
import type { PdfDict } from './lexer.js';
import type { PdfReader } from './xref.js';
import type { CMap } from './fonts.js';

export const MAX_EMBEDDED_FONT_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_EMBEDDED_FONT_BYTES = 24 * 1024 * 1024;

export const TAG = (s: string): number =>
  (s.charCodeAt(0) << 24) | (s.charCodeAt(1) << 16) | (s.charCodeAt(2) << 8) | s.charCodeAt(3);

export interface SfntTable {
  readonly tag: number;
  readonly data: Uint8Array;
}

export interface TtfCodepointMapping {
  readonly codepoint: number;
  readonly gid: number;
}

export interface NonSymbolicTtfMeta {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly ascender?: number;
  readonly descender?: number;
  readonly familyName?: string;
}

function readU16(dv: DataView, off: number): number {
  return dv.getUint16(off);
}
function readU32(dv: DataView, off: number): number {
  return dv.getUint32(off);
}

export function parseSfntTables(ttf: Uint8Array): { readonly sfntVersion: number; readonly tables: SfntTable[] } | undefined {
  if (ttf.length < 12 || ttf.length > MAX_EMBEDDED_FONT_BYTES) return undefined;
  const dv = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  const sfntVersion = readU32(dv, 0);
  if (sfntVersion !== 0x0001_0000 && sfntVersion !== 0x74727565 && sfntVersion !== 0x4f54544f) return undefined;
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
  return { sfntVersion, tables };
}

export function readTtfNumGlyphs(ttf: Uint8Array): number | undefined {
  const parsed = parseSfntTables(ttf);
  if (parsed === undefined) return undefined;
  const maxp = parsed.tables.find((t) => t.tag === TAG('maxp'));
  if (maxp === undefined || maxp.data.length < 6) return undefined;
  const dv = new DataView(maxp.data.buffer, maxp.data.byteOffset, maxp.data.byteLength);
  return dv.getUint16(4);
}

function parseCmapSubtable(
  dv: DataView,
  base: number,
  out: Map<number, number>,
): void {
  if (base + 4 > dv.byteLength) return;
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
    if (base + 14 > dv.byteLength) return;
    const length = readU16(dv, base + 2);
    if (base + length > dv.byteLength) return;
    const segCountX2 = readU16(dv, base + 6);
    const segCount = segCountX2 / 2;
    const endCodesBase = base + 14;
    const startCodesBase = endCodesBase + segCountX2 + 2;
    const idDeltaBase = startCodesBase + segCountX2;
    const idRangeOffBase = idDeltaBase + segCountX2;
    const glyphIdArrayBase = idRangeOffBase + segCountX2;
    if (glyphIdArrayBase > dv.byteLength) return;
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
    if (base + 10 > dv.byteLength) return;
    const firstCode = readU16(dv, base + 6);
    const entryCount = readU16(dv, base + 8);
    const arrBase = base + 10;
    if (arrBase + entryCount * 2 > dv.byteLength) return;
    for (let i = 0; i < entryCount; i += 1) {
      const gid = readU16(dv, arrBase + i * 2);
      if (gid > 0) out.set(firstCode + i, gid);
    }
    return;
  }
  if (format === 12) {
    if (base + 16 > dv.byteLength) return;
    const numGroups = Math.min(readU32(dv, base + 12), 65536);
    const groupsBase = base + 16;
    if (groupsBase + numGroups * 12 > dv.byteLength) return;
    for (let i = 0; i < numGroups; i += 1) {
      const gOff = groupsBase + i * 12;
      const start = readU32(dv, gOff);
      const end = Math.min(readU32(dv, gOff + 4), start + 65535);
      const startGid = readU32(dv, gOff + 8);
      for (let c = start; c <= end; c += 1) {
        const gid = startGid + (c - start);
        if (gid > 0) out.set(c, gid);
      }
    }
  }
}

/** Extracts byte-code → GID mappings from (platform 1, encoding 0) or (3, encoding 0) cmap subtables. */
export function extractMacintoshOrSymbolCmap(ttf: Uint8Array): Map<number, number> | undefined {
  const parsed = parseSfntTables(ttf);
  if (parsed === undefined) return undefined;
  const cmapRec = parsed.tables.find((t) => t.tag === TAG('cmap'));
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

/** Extracts Unicode codepoint → GID mappings from Windows Unicode `(3,1)`/`(3,10)` or Unicode `(0,3)`/`(0,4)` cmap subtables. */
export function extractUnicodeCmap(ttf: Uint8Array): Map<number, number> | undefined {
  const parsed = parseSfntTables(ttf);
  if (parsed === undefined) return undefined;
  const cmapRec = parsed.tables.find((t) => t.tag === TAG('cmap'));
  if (cmapRec === undefined) return undefined;
  const cmap = cmapRec.data;
  if (cmap.length < 4) return undefined;
  const dv = new DataView(cmap.buffer, cmap.byteOffset, cmap.byteLength);
  const numSub = readU16(dv, 2);
  const preferred: Array<{ pid: number; eid: number; subOff: number }> = [];
  for (let i = 0; i < numSub; i += 1) {
    const off = 4 + i * 8;
    if (off + 8 > cmap.length) break;
    const pid = readU16(dv, off);
    const eid = readU16(dv, off + 2);
    const subOff = readU32(dv, off + 4);
    if (
      (pid === 3 && (eid === 1 || eid === 10)) ||
      (pid === 0 && (eid === 3 || eid === 4))
    ) {
      preferred.push({ pid, eid, subOff });
    }
  }
  if (preferred.length === 0) return undefined;
  // Parse lower-priority Unicode subtables first so (3,1)/(3,10) wins on overlaps.
  preferred.sort((a, b) => a.pid - b.pid || a.eid - b.eid);
  const out = new Map<number, number>();
  for (const s of preferred) {
    parseCmapSubtable(dv, s.subOff, out);
  }
  return out.size > 0 ? out : undefined;
}

const MAC_POST_GLYPH_NAMES: readonly string[] = (
  '.notdef .null nonmarkingreturn space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash ' +
  'zero one two three four five six seven eight nine colon semicolon less equal greater question at ' +
  'A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore grave ' +
  'a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde ' +
  'Adieresis Aring Ccedilla Eacute Ntilde Odieresis Udieresis aacute agrave acircumflex adieresis atilde aring ccedilla eacute egrave ecircumflex edieresis iacute igrave icircumflex idieresis ntilde oacute ograve ocircumflex odieresis otilde uacute ugrave ucircumflex udieresis ' +
  'dagger degree cent sterling section bullet paragraph germandbls registered copyright trademark acute dieresis notequal AE Oslash infinity plusminus lessequal greaterequal yen mu partialdiff summation product pi integral ordfeminine ordmasculine Omega ae oslash ' +
  'questiondown exclamdown logicalnot radical florin approxequal Delta guillemotleft guillemotright ellipsis nonbreakingspace Agrave Atilde Otilde OE oe endash emdash quotedblleft quotedblright quoteleft quoteright divide lozenge ydieresis Ydieresis fraction currency guilsinglleft guilsinglright fi fl ' +
  'daggerdbl periodcentered quotesinglbase quotedblbase perthousand Acircumflex Ecircumflex Aacute Edieresis Egrave Iacute Icircumflex Idieresis Igrave Oacute Ocircumflex apple Ograve Uacute Ucircumflex Ugrave dotlessi circumflex tilde macron breve dotaccent ring cedilla hungarumlaut ogonek caron ' +
  'Lslash lslash Scaron scaron Zcaron zcaron brokenbar Eth eth Yacute yacute Thorn thorn minus multiply onesuperior twosuperior threesuperior onehalf onequarter threequarters franc Gbreve gbreve Idotaccent Scedilla scedilla Cacute cacute Ccaron ccaron dcroat'
).split(' ');

/** Extracts `glyphName → gid` from a TrueType `post` format 2.0 table. */
export function extractTtfPostGlyphNames(ttf: Uint8Array): Map<string, number> | undefined {
  const parsed = parseSfntTables(ttf);
  if (parsed === undefined) return undefined;
  const postRec = parsed.tables.find((t) => t.tag === TAG('post'));
  if (postRec === undefined || postRec.data.length < 34) return undefined;
  const post = postRec.data;
  const dv = new DataView(post.buffer, post.byteOffset, post.byteLength);
  if (readU32(dv, 0) !== 0x0002_0000) return undefined;
  const numGlyphs = readU16(dv, 32);
  if (34 + numGlyphs * 2 > post.length) return undefined;
  const indices: number[] = [];
  let maxExtra = -1;
  for (let gid = 0; gid < numGlyphs; gid += 1) {
    const idx = readU16(dv, 34 + gid * 2);
    indices.push(idx);
    if (idx >= 258 && idx - 258 > maxExtra) maxExtra = idx - 258;
  }
  const extras: string[] = [];
  let off = 34 + numGlyphs * 2;
  const decoder = new TextDecoder('latin1');
  for (let i = 0; i <= maxExtra && off < post.length; i += 1) {
    const len = post[off]!;
    off += 1;
    if (off + len > post.length) break;
    extras.push(decoder.decode(post.subarray(off, off + len)));
    off += len;
  }
  const out = new Map<string, number>();
  for (let gid = 1; gid < numGlyphs; gid += 1) {
    const idx = indices[gid]!;
    const name = idx < 258 ? MAC_POST_GLYPH_NAMES[idx] : extras[idx - 258];
    if (name !== undefined && name !== '' && !out.has(name)) {
      out.set(name, gid);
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

function buildFormat4Subtable(pairs: Array<{ unicode: number; gid: number }>): Uint8Array | undefined {
  pairs.sort((a, b) => a.unicode - b.unicode);
  if (pairs.length === 0) pairs.push({ unicode: 0x0020, gid: 0 });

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
  // OpenType cmap format 4 sentinel segment (0xFFFF..0xFFFF): idDelta = 1 maps 0xFFFF → 0 (.notdef).
  idDelta[segCount - 1] = 1;

  const subLen = 16 + segCountX2 * 4 + glyphIds.length * 2;
  if (subLen > 0xffff) return undefined;

  const entrySelector = Math.floor(Math.log2(segCount));
  const searchRange = (2 ** entrySelector) * 2;
  const rangeShift = segCountX2 - searchRange;

  const buf = new Uint8Array(subLen);
  const dv = new DataView(buf.buffer);
  let o = 0;
  dv.setUint16(o, 4); o += 2;
  dv.setUint16(o, subLen); o += 2;
  dv.setUint16(o, 0); o += 2; // language
  dv.setUint16(o, segCountX2); o += 2;
  dv.setUint16(o, searchRange); o += 2;
  dv.setUint16(o, entrySelector); o += 2;
  dv.setUint16(o, rangeShift); o += 2;
  for (const ec of endCodes) { dv.setUint16(o, ec); o += 2; }
  dv.setUint16(o, 0); o += 2; // reservedPad
  for (const sc of startCodes) { dv.setUint16(o, sc); o += 2; }
  for (const d of idDelta) { dv.setUint16(o, d); o += 2; }
  for (const r of idRangeOffset) { dv.setUint16(o, r); o += 2; }
  for (const g of glyphIds) { dv.setUint16(o, g); o += 2; }
  return buf;
}

function buildFormat12Subtable(pairs: Array<{ unicode: number; gid: number }>): Uint8Array {
  pairs.sort((a, b) => a.unicode - b.unicode);
  const groups: Array<{ start: number; end: number; startGid: number }> = [];
  for (const p of pairs) {
    const prev = groups[groups.length - 1];
    if (
      prev !== undefined &&
      p.unicode === prev.end + 1 &&
      p.gid === prev.startGid + (p.unicode - prev.start)
    ) {
      prev.end = p.unicode;
    } else {
      groups.push({ start: p.unicode, end: p.unicode, startGid: p.gid });
    }
  }
  const len = 16 + groups.length * 12;
  const buf = new Uint8Array(len);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 12);
  dv.setUint16(2, 0);
  dv.setUint32(4, len);
  dv.setUint32(8, 0);
  dv.setUint32(12, groups.length);
  let o = 16;
  for (const g of groups) {
    dv.setUint32(o, g.start);
    dv.setUint32(o + 4, g.end);
    dv.setUint32(o + 8, g.startGid);
    o += 12;
  }
  return buf;
}

function buildUnicodeCmapTable(pairs: Array<{ unicode: number; gid: number }>): Uint8Array | undefined {
  const deduped = new Map<number, number>();
  for (const { unicode, gid } of pairs) {
    if (
      gid > 0 &&
      unicode > 0 &&
      unicode <= 0x10ffff &&
      unicode !== 0xffff &&
      !(unicode >= 0xd800 && unicode <= 0xdfff) &&
      !deduped.has(unicode)
    ) {
      deduped.set(unicode, gid);
    }
  }
  const bmp: Array<{ unicode: number; gid: number }> = [];
  const all: Array<{ unicode: number; gid: number }> = [];
  let hasAstral = false;
  for (const [unicode, gid] of deduped) {
    all.push({ unicode, gid });
    if (unicode <= 0xfffe) bmp.push({ unicode, gid });
    else hasAstral = true;
  }
  const sub4 = buildFormat4Subtable(bmp);
  if (sub4 === undefined) return undefined;
  const subtables: Array<{ pid: number; eid: number; data: Uint8Array }> = [{ pid: 3, eid: 1, data: sub4 }];
  if (hasAstral) {
    subtables.push({ pid: 3, eid: 10, data: buildFormat12Subtable(all) });
  }
  const headerLen = 4 + subtables.length * 8;
  const totalLen = headerLen + subtables.reduce((s, t) => s + t.data.length, 0);
  const buf = new Uint8Array(totalLen);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 0);
  dv.setUint16(2, subtables.length);
  let recOff = 4;
  let dataOff = headerLen;
  for (const st of subtables) {
    dv.setUint16(recOff, st.pid);
    dv.setUint16(recOff + 2, st.eid);
    dv.setUint32(recOff + 4, dataOff);
    recOff += 8;
    buf.set(st.data, dataOff);
    dataOff += st.data.length;
  }
  return buf;
}

function buildFormat4Cmap31(byteToGid: Map<number, number>): Uint8Array {
  const pairs: Array<{ unicode: number; gid: number }> = [];
  for (const [code, gid] of byteToGid) {
    if (code >= 0 && code <= 255 && gid > 0) {
      pairs.push({ unicode: 0xe000 + code, gid });
    }
  }
  if (pairs.length === 0) pairs.push({ unicode: 0xe000, gid: 1 });
  return buildUnicodeCmapTable(pairs) ?? new Uint8Array(0);
}

function readHeadMetrics(
  tables: readonly SfntTable[],
  meta?: NonSymbolicTtfMeta,
): { ascender: number; descender: number; unitsPerEm: number } {
  const hhea = tables.find((t) => t.tag === TAG('hhea'));
  const head = tables.find((t) => t.tag === TAG('head'));
  let ascender = meta?.ascender !== undefined && meta.ascender > 0 ? Math.round(meta.ascender) : 800;
  let descender = meta?.descender !== undefined && meta.descender < 0 ? Math.round(meta.descender) : -200;
  let unitsPerEm = 1000;
  if (head !== undefined && head.data.length >= 18) {
    const headDv = new DataView(head.data.buffer, head.data.byteOffset, head.data.byteLength);
    const upem = headDv.getUint16(18);
    if (upem >= 16 && upem <= 16384) unitsPerEm = upem;
  }
  if (hhea !== undefined && hhea.data.length >= 36) {
    const hdv = new DataView(hhea.data.buffer, hhea.data.byteOffset, hhea.data.byteLength);
    const ha = hdv.getInt16(4);
    const hd = hdv.getInt16(6);
    if (ha > 0) ascender = ha;
    if (hd < 0) descender = hd;
  }
  return { ascender, descender, unitsPerEm };
}

function synthesizeOs2(
  headMetrics: { ascender: number; descender: number; unitsPerEm: number },
  opts: { bold: boolean; italic: boolean; firstChar: number; lastChar: number },
): Uint8Array {
  const buf = new Uint8Array(96);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 4); // version 4
  dv.setInt16(2, Math.max(1, Math.round(headMetrics.unitsPerEm * 0.5))); // xAvgCharWidth
  dv.setUint16(4, opts.bold ? 700 : 400); // usWeightClass
  dv.setUint16(6, 5); // usWidthClass
  let fsSel = 0x0080; // USE_TYPO_METRICS
  if (opts.bold) fsSel |= 0x0020;
  if (opts.italic) fsSel |= 0x0001;
  if (!opts.bold && !opts.italic) fsSel |= 0x0040;
  dv.setUint16(62, fsSel);
  dv.setUint16(64, Math.max(0, Math.min(0xffff, opts.firstChar))); // usFirstCharIndex
  dv.setUint16(66, Math.max(0, Math.min(0xffff, opts.lastChar))); // usLastCharIndex
  dv.setInt16(68, Math.min(32767, Math.max(0, headMetrics.ascender))); // sTypoAscender
  dv.setInt16(70, Math.max(-32768, Math.min(0, headMetrics.descender))); // sTypoDescender
  dv.setInt16(72, Math.round(headMetrics.unitsPerEm * 0.1)); // sTypoLineGap
  dv.setUint16(74, Math.min(65535, Math.max(0, headMetrics.ascender))); // usWinAscent
  dv.setUint16(76, Math.min(65535, Math.max(0, -headMetrics.descender))); // usWinDescent
  dv.setUint32(78, 1); // ulCodePageRange1 (Latin 1)
  dv.setInt16(86, Math.round(headMetrics.ascender * 0.65)); // sxHeight
  dv.setInt16(88, Math.round(headMetrics.ascender * 0.9)); // sCapHeight
  return buf;
}

function synthesizePostV3(italic = false): Uint8Array {
  const buf = new Uint8Array(32);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x0003_0000);
  if (italic) dv.setInt32(4, -12 * 65536);
  return buf;
}

function synthesizeNameTable(familyName = 'ODVSubset', bold = false, italic = false): Uint8Array {
  const clean = familyName.replace(/[^\x20-\x7e]/g, '') || 'ODVSubset';
  const style = bold && italic ? 'Bold Italic' : bold ? 'Bold' : italic ? 'Italic' : 'Regular';
  const entries: Array<[number, string]> = [
    [1, clean],
    [2, style],
    [4, `${clean} ${style}`],
    [6, `${clean.replace(/\s+/g, '')}-${style.replace(/\s+/g, '')}`],
  ];
  const encoded = entries.map(([id, text]) => {
    const b = new Uint8Array(text.length * 2);
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      b[i * 2] = (code >> 8) & 0xff;
      b[i * 2 + 1] = code & 0xff;
    }
    return { id, bytes: b };
  });
  const headerLen = 6 + encoded.length * 12;
  const storageLen = encoded.reduce((s, e) => s + e.bytes.length, 0);
  const buf = new Uint8Array(headerLen + storageLen);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 0);
  dv.setUint16(2, encoded.length);
  dv.setUint16(4, headerLen);
  let recOff = 6;
  let strOff = 0;
  for (const e of encoded) {
    dv.setUint16(recOff, 3); // platform Microsoft
    dv.setUint16(recOff + 2, 1); // encoding Unicode BMP
    dv.setUint16(recOff + 4, 0x0409); // en-US
    dv.setUint16(recOff + 6, e.id);
    dv.setUint16(recOff + 8, e.bytes.length);
    dv.setUint16(recOff + 10, strOff);
    buf.set(e.bytes, headerLen + strOff);
    recOff += 12;
    strOff += e.bytes.length;
  }
  return buf;
}

function assembleSfntTables(sfntVersion: number, byTag: Map<number, Uint8Array>): Uint8Array {
  const tags = [...byTag.keys()].sort((a, b) => a - b);
  const numTables = tags.length;
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (2 ** entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;

  let offset = 12 + numTables * 16;
  const tableRecords: Array<{ tag: number; data: Uint8Array; rawLen: number; offset: number }> = [];
  for (const tag of tags) {
    const raw = byTag.get(tag)!;
    // Zero head.checkSumAdjustment before computing checksums.
    const clean =
      tag === TAG('head') && raw.length >= 12
        ? (() => {
            const copy = new Uint8Array(raw);
            new DataView(copy.buffer).setUint32(8, 0);
            return copy;
          })()
        : raw;
    const data = pad4(clean);
    tableRecords.push({ tag, data, rawLen: raw.length, offset });
    offset += data.length;
  }

  const out = new Uint8Array(offset);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, sfntVersion);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, rangeShift);

  let recOff = 12;
  for (const rec of tableRecords) {
    dv.setUint32(recOff, rec.tag);
    dv.setUint32(recOff + 4, tableChecksum(rec.data));
    dv.setUint32(recOff + 8, rec.offset);
    dv.setUint32(recOff + 12, rec.rawLen);
    recOff += 16;
    out.set(rec.data, rec.offset);
  }

  const headRec = tableRecords.find((r) => r.tag === TAG('head'));
  if (headRec !== undefined && headRec.rawLen >= 12) {
    let total = 0;
    for (const rec of tableRecords) total = (total + tableChecksum(rec.data)) >>> 0;
    total = (total + tableChecksum(out.subarray(0, 12))) >>> 0;
    for (let i = 0; i < numTables; i += 1) {
      const ro = 12 + i * 16;
      total = (total + tableChecksum(out.subarray(ro, ro + 16))) >>> 0;
    }
    const adjustment = (0xb1b0afba - total) >>> 0;
    dv.setUint32(headRec.offset + 8, adjustment);
  }

  return out;
}

function rebuildSfnt(original: Uint8Array, byteToGid: Map<number, number>, bold: boolean): Uint8Array | undefined {
  const parsed = parseSfntTables(original);
  if (parsed === undefined) return undefined;

  const byTag = new Map<number, Uint8Array>();
  for (const t of parsed.tables) byTag.set(t.tag, t.data);

  const newCmap = buildFormat4Cmap31(byteToGid);
  if (newCmap.length === 0) return undefined;
  byTag.set(TAG('cmap'), newCmap);
  if (!byTag.has(TAG('post'))) byTag.set(TAG('post'), synthesizePostV3());
  if (!byTag.has(TAG('OS/2'))) {
    byTag.set(TAG('OS/2'), synthesizeOs2(readHeadMetrics(parsed.tables), { bold, italic: false, firstChar: 0xe000, lastChar: 0xe0ff }));
  }

  return assembleSfntTables(0x0001_0000, byTag);
}

/**
 * Checks whether a raw OpenType/TrueType stream (`OTTO` or `0x00010000` / `true`) already contains
 * OTS-required tables (`head`, `hhea`, `hmtx`, `maxp`, `OS/2`, `post`, `name`) and a Unicode `cmap`.
 */
export function isValidOpenTypeOrTrueTypeSfnt(bytes: Uint8Array): boolean {
  const parsed = parseSfntTables(bytes);
  if (parsed === undefined) return false;
  const tags = new Set<number>();
  let prevTag = -1;
  for (const t of parsed.tables) {
    if (t.data.length === 0 || t.tag <= prevTag) return false;
    prevTag = t.tag;
    tags.add(t.tag);
  }
  const hasOutlines = tags.has(TAG('CFF ')) || (tags.has(TAG('glyf')) && tags.has(TAG('loca')));
  if (!hasOutlines) return false;
  for (const req of ['head', 'hhea', 'hmtx', 'maxp', 'OS/2', 'post', 'name', 'cmap']) {
    if (!tags.has(TAG(req))) return false;
  }
  return extractUnicodeCmap(bytes) !== undefined;
}

/**
 * Repairs a non-symbolic TrueType `/FontFile2` subset for browser OTS ingestion:
 * ensures `(3,1)` (and `(3,10)` if astral) Unicode `cmap`, `OS/2`, `post`, `name`, sorted non-empty
 * tables, and `head.checkSumAdjustment` while preserving `glyf`/`loca`/`head`/`hhea`/`hmtx`/`maxp`/`cvt `/`fpgm`/`prep`.
 * Returns `ttfBytes` unchanged if it already passes OTS table checks and covers all `mappings`.
 */
export function repairNonSymbolicTtfSubset(
  ttfBytes: Uint8Array,
  mappings: readonly TtfCodepointMapping[],
  meta: NonSymbolicTtfMeta = {},
): Uint8Array | undefined {
  const parsed = parseSfntTables(ttfBytes);
  if (parsed === undefined) return undefined;
  if (parsed.sfntVersion === 0x4f54544f) return undefined;
  let hasEmptyTable = false;
  let isUnsorted = false;
  let prevTag = -1;
  const byTag = new Map<number, Uint8Array>();
  for (const t of parsed.tables) {
    if (t.tag <= prevTag) isUnsorted = true;
    prevTag = t.tag;
    if (t.data.length === 0) {
      hasEmptyTable = true;
      continue;
    }
    byTag.set(t.tag, t.data);
  }

  for (const req of ['head', 'hhea', 'hmtx', 'maxp', 'glyf', 'loca']) {
    if (!byTag.has(TAG(req))) return undefined;
  }
  const headData = byTag.get(TAG('head'))!;
  const hheaData = byTag.get(TAG('hhea'))!;
  const hmtxData = byTag.get(TAG('hmtx'))!;
  const locaData = byTag.get(TAG('loca'))!;
  const maxp = byTag.get(TAG('maxp'))!;
  if (headData.length < 54 || hheaData.length < 36 || maxp.length < 6) return undefined;
  const numGlyphs = new DataView(maxp.buffer, maxp.byteOffset, maxp.byteLength).getUint16(4);
  if (numGlyphs < 1) return undefined;
  const numHMetrics = new DataView(hheaData.buffer, hheaData.byteOffset, hheaData.byteLength).getUint16(34);
  if (numHMetrics < 1 || numHMetrics > numGlyphs || hmtxData.length < numHMetrics * 4) return undefined;
  const locFmt = new DataView(headData.buffer, headData.byteOffset, headData.byteLength).getInt16(50);
  const expectedLoca = (numGlyphs + 1) * (locFmt === 0 ? 2 : 4);
  if (locaData.length < expectedLoca) return undefined;

  const expectedHmtx = numHMetrics * 4 + (numGlyphs - numHMetrics) * 2;
  let needsRewrite = hasEmptyTable || isUnsorted;
  if (hmtxData.length < expectedHmtx) {
    const paddedHmtx = new Uint8Array(expectedHmtx);
    paddedHmtx.set(hmtxData);
    byTag.set(TAG('hmtx'), paddedHmtx);
    needsRewrite = true;
  }

  const validPairs = mappings
    .filter((m) => m.gid > 0 && m.gid < numGlyphs && m.codepoint > 0 && m.codepoint <= 0x10ffff)
    .map((m) => ({ unicode: m.codepoint, gid: m.gid }));
  if (validPairs.length === 0) return undefined;

  const hasOs2 = byTag.has(TAG('OS/2'));
  const hasPost = byTag.has(TAG('post'));
  const hasName = byTag.has(TAG('name'));
  const existingCmap = extractUnicodeCmap(ttfBytes);
  const cmapMatches =
    existingCmap !== undefined &&
    validPairs.every((p) => existingCmap.get(p.unicode) === p.gid);
  if (hasOs2 && hasPost && hasName && cmapMatches) {
    return !needsRewrite ? ttfBytes : assembleSfntTables(0x0001_0000, byTag);
  }

  const newCmap = buildUnicodeCmapTable(validPairs);
  if (newCmap === undefined) return undefined;
  byTag.set(TAG('cmap'), newCmap);

  const bold = meta.bold === true;
  const italic = meta.italic === true;
  if (!hasPost) byTag.set(TAG('post'), synthesizePostV3(italic));
  if (!hasName) byTag.set(TAG('name'), synthesizeNameTable(meta.familyName, bold, italic));
  if (!hasOs2) {
    const bmpCps = validPairs.filter((p) => p.unicode <= 0xffff).map((p) => p.unicode);
    const firstChar = bmpCps.length > 0 ? Math.min(...bmpCps) : 0x20;
    const lastChar = bmpCps.length > 0 ? Math.max(...bmpCps) : 0x20;
    byTag.set(
      TAG('OS/2'),
      synthesizeOs2(readHeadMetrics(parsed.tables, meta), { bold, italic, firstChar, lastChar }),
    );
  }

  return assembleSfntTables(0x0001_0000, byTag);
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