/**
 * Zero-dependency WMF / EMF -> SVG vector transcoder.
 *
 * Browsers cannot paint Windows metafiles. This module replays the GDI vector subset that Word documents actually
 * contain (lines, polygons, rectangles, ellipses, text, DIB bitmaps) and emits a sanitized, self-contained SVG.
 *
 * Hardening: every read is bounds-checked against the current record, records and output elements are capped,
 * all text is XML-escaped, all colors are re-synthesised as `#rrggbb`, non-finite coordinates drop the record, and the
 * only URL that can ever appear is a `data:image/bmp;base64,` URI built by this module. Anything unrecognised,
 * empty or corrupt yields `undefined` so callers keep the original bytes.
 */

const MAX_RECORDS = 50_000;
const MAX_ELEMENTS = 10_000;
const MAX_OUTPUT_BYTES = 12 * 1024 * 1024;
const MAX_BITMAP_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 2_000;
const MAX_POINTS = 65_536;
const MAX_COORD = 1e9;
const MAX_BITMAP_DIM = 16_384;

const ENCODER = new TextEncoder();

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Thrown for a malformed record; the record is skipped and decoding continues. */
class BadRecord extends Error {}

/** Bounds-checked little-endian reader confined to the current record. */
class Reader {
  private readonly view: DataView;
  /** Exclusive upper bound for reads (the end of the current record). */
  limit: number;

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.limit = bytes.length;
  }

  private check(o: number, n: number): void {
    if (!Number.isInteger(o) || o < 0 || o + n > this.limit) throw new BadRecord('read out of range');
  }
  u8(o: number): number {
    this.check(o, 1);
    return this.view.getUint8(o);
  }
  u16(o: number): number {
    this.check(o, 2);
    return this.view.getUint16(o, true);
  }
  i16(o: number): number {
    this.check(o, 2);
    return this.view.getInt16(o, true);
  }
  u32(o: number): number {
    this.check(o, 4);
    return this.view.getUint32(o, true);
  }
  i32(o: number): number {
    this.check(o, 4);
    return this.view.getInt32(o, true);
  }
  f32(o: number): number {
    this.check(o, 4);
    return this.view.getFloat32(o, true);
  }
  slice(o: number, n: number): Uint8Array {
    this.check(o, n);
    return this.bytes.subarray(o, o + n);
  }
}

/** Formats a coordinate; rejects NaN / Infinity / absurd magnitudes by dropping the record. */
function n(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_COORD) throw new BadRecord('non-finite coordinate');
  return String(Math.round(value * 100) / 100);
}

/** `COLORREF` (0x00BBGGRR) -> `#rrggbb`. */
function colorRefToHex(ref: number): string {
  const r = ref & 0xff;
  const g = (ref >>> 8) & 0xff;
  const b = (ref >>> 16) & 0xff;
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
}

function hex2(v: number): string {
  return (v & 0xff).toString(16).padStart(2, '0');
}

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/** Removes characters that are illegal or dangerous in XML text, truncates, and escapes. */
function safeText(text: string): string {
  let out = '';
  for (let i = 0; i < text.length && out.length < MAX_TEXT_CHARS; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x09 || c === 0x0a || c === 0x0d) out += ' ';
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0xfffe || c === 0xffff) continue;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!;
        i++;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) continue;
    else out += text[i]!;
  }
  return escapeXml(out);
}

function safeFontFamily(face: string): string {
  const clean = face.replace(/[^A-Za-z0-9 _.-]/g, '').trim().slice(0, 40);
  const generic = /times|serif|roman|georgia|cambria|garamond|palatino|book|symbol|math|cmr|minion/i.test(clean) && !/sans/i.test(clean) ? 'serif' : 'sans-serif';
  return clean === '' ? generic : `${clean}, ${generic}`;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let chunk = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    chunk += BASE64[a >> 2]! + BASE64[((a & 3) << 4) | (b >> 4)]!;
    chunk += i + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)]! : '=';
    chunk += i + 2 < bytes.length ? BASE64[c & 63]! : '=';
    if (chunk.length >= 8192) {
      parts.push(chunk);
      chunk = '';
    }
  }
  parts.push(chunk);
  return parts.join('');
}

// Adobe Symbol encoding for the letter range (Word equation fonts embed text in this charset).
const SYMBOL_UPPER = 'ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ';
const SYMBOL_LOWER = 'αβχδεφγηιϕκλμνοπθρστυϖωξψζ';

function symbolToUnicode(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    if (c >= 0x41 && c <= 0x5a) out += SYMBOL_UPPER[c - 0x41]!;
    else if (c >= 0x61 && c <= 0x7a) out += SYMBOL_LOWER[c - 0x61]!;
    else if (c === 0x22) out += '∀';
    else if (c === 0x24) out += '∃';
    else if (c === 0x2d) out += '−';
    else if (c === 0xb1) out += '±';
    else if (c === 0xb4) out += '×';
    else if (c === 0xb3) out += '≥';
    else if (c === 0xa3) out += '≤';
    else if (c === 0xa5) out += '∞';
    else if (c === 0xb6) out += '∂';
    else if (c === 0xd1) out += '∇';
    else if (c === 0xe5) out += '∑';
    else if (c === 0xd5) out += '∏';
    else if (c === 0xf2) out += '∫';
    else if (c === 0xd6) out += '√';
    else if (c === 0xb9) out += '≠';
    else if (c === 0xbb) out += '≈';
    else if (c === 0xae) out += '→';
    else if (c === 0xd7) out += '⋅';
    else if (c === 0xb7) out += '•';
    else if (c === 0xb0) out += '°';
    else if (c === 0xd8) out += '¬';
    else if (c === 0xde) out += '⇒';
    else if (c === 0xdb) out += '⇔';
    else if (c === 0xab) out += '↔';
    else if (c === 0xac) out += '←';
    else if (c === 0xce) out += '∈';
    else if (c === 0xcf) out += '∉';
    else if (c === 0xc7) out += '∩';
    else if (c === 0xc8) out += '∪';
    else if (c === 0xcc) out += '⊂';
    else if (c === 0xcd) out += '⊆';
    else if (c === 0xba) out += '≡';
    else if (c === 0xb5) out += '∝';
    else if (c === 0xd9) out += '∧';
    else if (c === 0xda) out += '∨';
    else if (c === 0xa2) out += '′';
    else if (c === 0xbc) out += '…';
    else out += ch;
  }
  return out;
}

interface ByteDecoder {
  decode(bytes: Uint8Array): string;
}

let ansiDecoder: ByteDecoder | null | undefined;

function decodeAnsi(bytes: Uint8Array): string {
  if (ansiDecoder === undefined) {
    try {
      ansiDecoder = new TextDecoder('windows-1252');
    } catch {
      ansiDecoder = null;
    }
  }
  if (ansiDecoder !== null && ansiDecoder !== undefined) return ansiDecoder.decode(bytes);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

function decodeUtf16(bytes: Uint8Array, chars: number): string {
  let s = '';
  const count = Math.min(chars, Math.floor(bytes.length / 2), MAX_TEXT_CHARS);
  for (let i = 0; i < count; i++) s += String.fromCharCode(bytes[i * 2]! | (bytes[i * 2 + 1]! << 8));
  return s;
}

// ---------------------------------------------------------------------------
// DIB -> BMP
// ---------------------------------------------------------------------------

interface BitmapUri {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
}

/**
 * Wraps an uncompressed (BI_RGB) DIB — `BITMAPINFO` (header + palette) plus pixel `bits` — into a BMP data URI.
 * Returns `undefined` for anything compressed, truncated, oversized or implausible.
 */
function buildBmpDataUri(bmi: Uint8Array, bits: Uint8Array): BitmapUri | undefined {
  if (bmi.length < 40) return undefined;
  const dv = new DataView(bmi.buffer, bmi.byteOffset, bmi.byteLength);
  const headerSize = dv.getUint32(0, true);
  if (headerSize < 40 || headerSize > bmi.length) return undefined;
  const width = dv.getInt32(4, true);
  const rawHeight = dv.getInt32(8, true);
  const height = Math.abs(rawHeight);
  const bitCount = dv.getUint16(14, true);
  const compression = dv.getUint32(16, true);
  const clrUsed = dv.getUint32(32, true);
  if (compression !== 0) return undefined;
  if (![1, 4, 8, 16, 24, 32].includes(bitCount)) return undefined;
  if (width <= 0 || height <= 0 || width > MAX_BITMAP_DIM || height > MAX_BITMAP_DIM) return undefined;
  const paletteEntries = bitCount <= 8 ? (clrUsed === 0 ? 1 << bitCount : Math.min(clrUsed, 1 << bitCount)) : Math.min(clrUsed, 256);
  const infoLength = headerSize + paletteEntries * 4;
  if (infoLength > bmi.length) return undefined;
  const stride = Math.floor((width * bitCount + 31) / 32) * 4;
  const pixelBytes = stride * height;
  if (pixelBytes <= 0 || bits.length < pixelBytes) return undefined;
  const total = 14 + infoLength + pixelBytes;
  if (total > MAX_BITMAP_BYTES) return undefined;
  const bmp = new Uint8Array(total);
  const out = new DataView(bmp.buffer);
  bmp[0] = 0x42;
  bmp[1] = 0x4d;
  out.setUint32(2, total, true);
  out.setUint32(10, 14 + infoLength, true);
  bmp.set(bmi.subarray(0, infoLength), 14);
  bmp.set(bits.subarray(0, pixelBytes), 14 + infoLength);
  return { uri: `data:image/bmp;base64,${base64(bmp)}`, width, height };
}

// ---------------------------------------------------------------------------
// GDI state & canvas
// ---------------------------------------------------------------------------

interface Pen {
  readonly kind: 'pen';
  /** 0 solid, 1 dash, 2 dot, 3 dash-dot, 4 dash-dot-dot, 5 null. */
  readonly style: number;
  readonly width: number;
  readonly color: string;
}

interface Brush {
  readonly kind: 'brush';
  readonly style: 'solid' | 'hollow' | 'hatch';
  readonly color: string;
}

interface Font {
  readonly kind: 'font';
  readonly height: number;
  readonly escapement: number;
  readonly weight: number;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strike: boolean;
  readonly face: string;
  readonly symbol: boolean;
}

type GdiObject = Pen | Brush | Font;

const DEFAULT_PEN: Pen = { kind: 'pen', style: 0, width: 0, color: '#000000' };
const DEFAULT_BRUSH: Brush = { kind: 'brush', style: 'solid', color: '#ffffff' };
const DEFAULT_FONT: Font = { kind: 'font', height: 0, escapement: 0, weight: 400, italic: false, underline: false, strike: false, face: '', symbol: false };

const TA_RIGHT = 2;
const TA_CENTER = 6;
const TA_BOTTOM = 8;
const TA_BASELINE = 24;

const MAX_DC_STACK = 64;
const MWT_IDENTITY = 1;
const MWT_LEFTMULTIPLY = 2;
const MWT_RIGHTMULTIPLY = 3;
const MM_ISOTROPIC = 7;
const MM_ANISOTROPIC = 8;

interface SavedDc {
  readonly pen: Pen;
  readonly brush: Brush;
  readonly font: Font;
  readonly textColor: string;
  readonly bkColor: string;
  readonly bkOpaque: boolean;
  readonly textAlign: number;
  readonly fillRule: 'nonzero' | 'evenodd';
  readonly worldM11: number;
  readonly worldM12: number;
  readonly worldM21: number;
  readonly worldM22: number;
  readonly worldDx: number;
  readonly worldDy: number;
  readonly mapMode: number;
  readonly windowOrgX: number;
  readonly windowOrgY: number;
  readonly windowExtX: number;
  readonly windowExtY: number;
  readonly windowOrgSet: boolean;
  readonly windowExtSet: boolean;
  readonly viewportOrgX: number;
  readonly viewportOrgY: number;
  readonly viewportExtX: number;
  readonly viewportExtY: number;
  readonly viewportOrgSet: boolean;
  readonly viewportExtSet: boolean;
  readonly clipInner: string | undefined;
  readonly clipEvenOdd: boolean;
}

function mulAffine(
  m11: number,
  m12: number,
  m21: number,
  m22: number,
  dx: number,
  dy: number,
  n11: number,
  n12: number,
  n21: number,
  n22: number,
  ndx: number,
  ndy: number,
  left: boolean,
): readonly [number, number, number, number, number, number] {
  if (left) {
    return [
      n11 * m11 + n12 * m21,
      n11 * m12 + n12 * m22,
      n21 * m11 + n22 * m21,
      n21 * m12 + n22 * m22,
      n11 * dx + n12 * dy + ndx,
      n21 * dx + n22 * dy + ndy,
    ];
  }
  return [
    m11 * n11 + m21 * n12,
    m11 * n21 + m21 * n22,
    m12 * n11 + m22 * n12,
    m12 * n21 + m22 * n22,
    m11 * ndx + m21 * ndy + dx,
    m12 * ndx + m22 * ndy + dy,
  ];
}

class Canvas {
  readonly parts: string[] = [];
  private bytes = 0;
  elements = 0;
  full = false;
  minX = Infinity;
  minY = Infinity;
  maxX = -Infinity;
  maxY = -Infinity;

  pen: Pen = DEFAULT_PEN;
  brush: Brush = DEFAULT_BRUSH;
  font: Font = DEFAULT_FONT;
  textColor = '#000000';
  bkColor = '#ffffff';
  bkOpaque = false;
  textAlign = 0;
  fillRule: 'nonzero' | 'evenodd' = 'evenodd';
  curX = 0;
  curY = 0;

  // Window mapping (logical coordinates drawn into this box).
  windowOrgX = 0;
  windowOrgY = 0;
  windowExtX = 0;
  windowExtY = 0;
  windowOrgSet = false;
  windowExtSet = false;

  viewportOrgX = 0;
  viewportOrgY = 0;
  viewportExtX = 0;
  viewportExtY = 0;
  viewportOrgSet = false;
  viewportExtSet = false;

  mapMode = 1;

  worldM11 = 1;
  worldM12 = 0;
  worldM21 = 0;
  worldM22 = 1;
  worldDx = 0;
  worldDy = 0;

  private dcStack: SavedDc[] = [];

  readonly clipDefs: string[] = [];
  private clipSeq = 0;
  private clipInner: string | undefined;
  private clipEvenOdd = false;
  activeClipUrl = '';

  inClipPathBracket = false;
  private clipBracketD = '';

  // Coalesced MoveTo/LineTo path.
  private pathD = '';
  private pathEndX = NaN;
  private pathEndY = NaN;
  private pathPen: Pen = DEFAULT_PEN;

  logicalToDevice(x: number, y: number): [number, number] {
    let px = this.worldM11 * x + this.worldM21 * y + this.worldDx;
    let py = this.worldM12 * x + this.worldM22 * y + this.worldDy;
    if ((this.mapMode === MM_ISOTROPIC || this.mapMode === MM_ANISOTROPIC) && this.windowExtSet && this.viewportExtSet) {
      const wex = this.windowExtX === 0 ? 1 : this.windowExtX;
      const wey = this.windowExtY === 0 ? 1 : this.windowExtY;
      let sx = this.viewportExtX / wex;
      let sy = this.viewportExtY / wey;
      if (this.mapMode === MM_ISOTROPIC) {
        const s = Math.min(Math.abs(sx), Math.abs(sy));
        sx = (sx < 0 ? -1 : 1) * s;
        sy = (sy < 0 ? -1 : 1) * s;
      }
      const wox = this.windowOrgSet ? this.windowOrgX : 0;
      const woy = this.windowOrgSet ? this.windowOrgY : 0;
      const vox = this.viewportOrgSet ? this.viewportOrgX : 0;
      const voy = this.viewportOrgSet ? this.viewportOrgY : 0;
      px = (px - wox) * sx + vox;
      py = (py - woy) * sy + voy;
    }
    return [px, py];
  }

  private rebindClip(): void {
    if (this.clipInner === undefined || this.clipInner === '') {
      this.activeClipUrl = '';
      return;
    }
    this.clipSeq++;
    const id = `ec${this.clipSeq}`;
    const rule = this.clipEvenOdd ? ' clip-rule="evenodd"' : '';
    this.clipDefs.push(`<clipPath id="${id}"><path d="${this.clipInner}"${rule}/></clipPath>`);
    this.activeClipUrl = ` clip-path="url(#${id})"`;
  }

  snapshotDc(): SavedDc {
    return {
      pen: this.pen,
      brush: this.brush,
      font: this.font,
      textColor: this.textColor,
      bkColor: this.bkColor,
      bkOpaque: this.bkOpaque,
      textAlign: this.textAlign,
      fillRule: this.fillRule,
      worldM11: this.worldM11,
      worldM12: this.worldM12,
      worldM21: this.worldM21,
      worldM22: this.worldM22,
      worldDx: this.worldDx,
      worldDy: this.worldDy,
      mapMode: this.mapMode,
      windowOrgX: this.windowOrgX,
      windowOrgY: this.windowOrgY,
      windowExtX: this.windowExtX,
      windowExtY: this.windowExtY,
      windowOrgSet: this.windowOrgSet,
      windowExtSet: this.windowExtSet,
      viewportOrgX: this.viewportOrgX,
      viewportOrgY: this.viewportOrgY,
      viewportExtX: this.viewportExtX,
      viewportExtY: this.viewportExtY,
      viewportOrgSet: this.viewportOrgSet,
      viewportExtSet: this.viewportExtSet,
      clipInner: this.clipInner,
      clipEvenOdd: this.clipEvenOdd,
    };
  }

  restoreDc(s: SavedDc): void {
    this.flushPath();
    this.pen = s.pen;
    this.brush = s.brush;
    this.font = s.font;
    this.textColor = s.textColor;
    this.bkColor = s.bkColor;
    this.bkOpaque = s.bkOpaque;
    this.textAlign = s.textAlign;
    this.fillRule = s.fillRule;
    this.worldM11 = s.worldM11;
    this.worldM12 = s.worldM12;
    this.worldM21 = s.worldM21;
    this.worldM22 = s.worldM22;
    this.worldDx = s.worldDx;
    this.worldDy = s.worldDy;
    this.mapMode = s.mapMode;
    this.windowOrgX = s.windowOrgX;
    this.windowOrgY = s.windowOrgY;
    this.windowExtX = s.windowExtX;
    this.windowExtY = s.windowExtY;
    this.windowOrgSet = s.windowOrgSet;
    this.windowExtSet = s.windowExtSet;
    this.viewportOrgX = s.viewportOrgX;
    this.viewportOrgY = s.viewportOrgY;
    this.viewportExtX = s.viewportExtX;
    this.viewportExtY = s.viewportExtY;
    this.viewportOrgSet = s.viewportOrgSet;
    this.viewportExtSet = s.viewportExtSet;
    this.clipInner = s.clipInner;
    this.clipEvenOdd = s.clipEvenOdd;
    this.rebindClip();
  }

  saveDc(): void {
    if (this.dcStack.length >= MAX_DC_STACK) return;
    this.dcStack.push(this.snapshotDc());
  }

  restoreDcRelative(iRelative: number): void {
    if (this.dcStack.length === 0 || iRelative === 0) return;
    const idx = iRelative < 0 ? this.dcStack.length + iRelative : iRelative - 1;
    if (idx < 0 || idx >= this.dcStack.length) return;
    const s = this.dcStack[idx]!;
    this.dcStack.length = idx;
    this.restoreDc(s);
  }

  intersectClipRect(l: number, t: number, r: number, b: number): void {
    const [x1, y1] = this.logicalToDevice(l, t);
    const [x2, y2] = this.logicalToDevice(r, b);
    const box = normBox(x1, y1, x2, y2);
    const rect = `M${n(box.x)} ${n(box.y)}h${n(box.w)}v${n(box.h)}h${n(-box.w)}Z`;
    if (this.clipInner === undefined) this.clipInner = rect;
    else {
      this.clipInner = `${this.clipInner} ${rect}`;
      this.clipEvenOdd = true;
    }
    this.rebindClip();
  }

  excludeClipRect(l: number, t: number, r: number, b: number): void {
    const [x1, y1] = this.logicalToDevice(l, t);
    const [x2, y2] = this.logicalToDevice(r, b);
    const box = normBox(x1, y1, x2, y2);
    const mega = 1e7;
    const hole = `M${n(box.x)} ${n(box.y)}h${n(box.w)}v${n(box.h)}h${n(-box.w)}Z`;
    const frame = `M${n(-mega)} ${n(-mega)}h${n(2 * mega)}v${n(2 * mega)}h${n(-2 * mega)}Z`;
    this.clipInner = this.clipInner === undefined ? `${frame} ${hole}` : `${this.clipInner} ${hole}`;
    this.clipEvenOdd = true;
    this.rebindClip();
  }

  appendClipPolygon(points: ReadonlyArray<readonly [number, number]>): void {
    if (points.length < 2) return;
    const mapped = points.map(([x, y]) => this.logicalToDevice(x, y));
    const seg = `M${mapped.map(([x, y]) => `${n(x)} ${n(y)}`).join(' L')} Z`;
    this.clipBracketD = this.clipBracketD === '' ? seg : `${this.clipBracketD} ${seg}`;
  }

  beginClipPathBracket(): void {
    this.flushPath();
    this.inClipPathBracket = true;
    this.clipBracketD = '';
  }

  endClipPathBracket(): void {
    this.inClipPathBracket = false;
  }

  selectClipPathFromBracket(): void {
    const d = this.clipBracketD.trim();
    this.clipBracketD = '';
    if (d === '') return;
    if (this.clipInner === undefined) this.clipInner = d;
    else {
      this.clipInner = `${this.clipInner} ${d}`;
      this.clipEvenOdd = true;
    }
    this.rebindClip();
  }

  resetClipRegion(): void {
    this.clipInner = undefined;
    this.clipEvenOdd = false;
    this.activeClipUrl = '';
  }

  track(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < this.minX) this.minX = x;
    if (x > this.maxX) this.maxX = x;
    if (y < this.minY) this.minY = y;
    if (y > this.maxY) this.maxY = y;
  }

  push(element: string): void {
    this.flushPath();
    this.pushRaw(element);
  }

  private pushRaw(element: string): void {
    if (this.full) return;
    if (this.elements >= MAX_ELEMENTS || this.bytes + element.length > MAX_OUTPUT_BYTES) {
      this.full = true;
      return;
    }
    this.parts.push(element);
    this.elements++;
    this.bytes += element.length;
  }

  lineTo(x: number, y: number): void {
    const [dx1, dy1] = this.logicalToDevice(this.curX, this.curY);
    const [dx2, dy2] = this.logicalToDevice(x, y);
    if (this.inClipPathBracket) {
      if (this.clipBracketD === '') this.clipBracketD = `M${n(dx1)} ${n(dy1)}`;
      this.clipBracketD += ` L${n(dx2)} ${n(dy2)}`;
      this.curX = x;
      this.curY = y;
      return;
    }
    const pen = this.pen;
    if (this.pathD !== '' && pen !== this.pathPen) this.flushPath();
    if (this.pathD === '' || this.pathEndX !== this.curX || this.pathEndY !== this.curY) {
      this.pathD += `${this.pathD === '' ? '' : ' '}M${n(dx1)} ${n(dy1)}`;
    }
    this.pathD += ` L${n(dx2)} ${n(dy2)}`;
    this.pathPen = pen;
    this.pathEndX = x;
    this.pathEndY = y;
    this.track(dx1, dy1);
    this.track(dx2, dy2);
    this.curX = x;
    this.curY = y;
  }

  flushPath(): void {
    if (this.pathD === '') return;
    const d = this.pathD;
    const pen = this.pathPen;
    this.pathD = '';
    this.pathEndX = NaN;
    this.pathEndY = NaN;
    if (pen.style === 5) return;
    this.pushRaw(`<path d="${d}" fill="none"${strokeAttrs(pen)}${this.activeClipUrl}/>`);
  }

  fillAttrs(fillable: boolean): string {
    if (!fillable) return ' fill="none"';
    const b = this.brush;
    if (b.style === 'hollow') return ' fill="none"';
    if (b.style === 'hatch') return ` fill="${b.color}" fill-opacity="0.4"`;
    return ` fill="${b.color}"`;
  }

  shapeAttrs(fillable: boolean): string {
    return `${this.fillAttrs(fillable)}${strokeAttrs(this.pen)}`;
  }
}

function strokeAttrs(pen: Pen): string {
  if (pen.style === 5) return ' stroke="none"';
  const thin = pen.width <= 0;
  const w = thin ? 1 : pen.width;
  let attrs = ` stroke="${pen.color}" stroke-width="${n(w)}"`;
  if (thin) attrs += ' vector-effect="non-scaling-stroke"';
  switch (pen.style) {
    case 1:
      attrs += ` stroke-dasharray="${n(w * 4)} ${n(w * 2)}"`;
      break;
    case 2:
      attrs += ` stroke-dasharray="${n(w)} ${n(w * 2)}"`;
      break;
    case 3:
      attrs += ` stroke-dasharray="${n(w * 4)} ${n(w * 2)} ${n(w)} ${n(w * 2)}"`;
      break;
    case 4:
      attrs += ` stroke-dasharray="${n(w * 4)} ${n(w * 2)} ${n(w)} ${n(w * 2)} ${n(w)} ${n(w * 2)}"`;
      break;
    default:
      break;
  }
  return attrs;
}

function pointsAttr(points: ReadonlyArray<readonly [number, number]>, canvas: Canvas): string {
  const out: string[] = [];
  for (const [x, y] of points) {
    const [dx, dy] = canvas.logicalToDevice(x, y);
    out.push(`${n(dx)},${n(dy)}`);
    canvas.track(dx, dy);
  }
  return out.join(' ');
}

function emitPolyline(canvas: Canvas, points: ReadonlyArray<readonly [number, number]>): void {
  if (points.length < 2 || canvas.pen.style === 5) return;
  canvas.push(`<polyline points="${pointsAttr(points, canvas)}"${canvas.shapeAttrs(false)}${canvas.activeClipUrl}/>`);
}

function emitPolygon(canvas: Canvas, points: ReadonlyArray<readonly [number, number]>): void {
  if (points.length < 2) return;
  canvas.push(`<polygon points="${pointsAttr(points, canvas)}" fill-rule="${canvas.fillRule}"${canvas.shapeAttrs(true)}${canvas.activeClipUrl}/>`);
}

function emitPolyPolygon(canvas: Canvas, polygons: ReadonlyArray<ReadonlyArray<readonly [number, number]>>): void {
  const subpaths: string[] = [];
  for (const poly of polygons) {
    if (poly.length < 2) continue;
    subpaths.push(`M${poly.map(([x, y]) => { const [dx, dy] = canvas.logicalToDevice(x, y); return `${n(dx)} ${n(dy)}`; }).join(' L')} Z`);
    for (const [x, y] of poly) {
      const [dx, dy] = canvas.logicalToDevice(x, y);
      canvas.track(dx, dy);
    }
  }
  if (subpaths.length === 0) return;
  canvas.push(`<path d="${subpaths.join(' ')}" fill-rule="${canvas.fillRule}"${canvas.shapeAttrs(true)}${canvas.activeClipUrl}/>`);
}

function emitBezier(canvas: Canvas, points: ReadonlyArray<readonly [number, number]>): void {
  if (points.length < 4 || canvas.pen.style === 5) return;
  const [x0, y0] = canvas.logicalToDevice(points[0]![0], points[0]![1]);
  let d = `M${n(x0)} ${n(y0)}`;
  canvas.track(x0, y0);
  for (let i = 1; i + 2 < points.length; i += 3) {
    const [ax, ay] = canvas.logicalToDevice(points[i]![0], points[i]![1]);
    const [bx, by] = canvas.logicalToDevice(points[i + 1]![0], points[i + 1]![1]);
    const [cx, cy] = canvas.logicalToDevice(points[i + 2]![0], points[i + 2]![1]);
    d += ` C${n(ax)} ${n(ay)} ${n(bx)} ${n(by)} ${n(cx)} ${n(cy)}`;
    canvas.track(ax, ay);
    canvas.track(bx, by);
    canvas.track(cx, cy);
  }
  canvas.push(`<path d="${d}"${canvas.shapeAttrs(false)}${canvas.activeClipUrl}/>`);
}

function emitRect(canvas: Canvas, l: number, t: number, r: number, b: number, rx = 0, ry = 0): void {
  const [x1, y1] = canvas.logicalToDevice(l, t);
  const [x2, y2] = canvas.logicalToDevice(r, b);
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  const w = Math.abs(x2 - x1);
  const h = Math.abs(y2 - y1);
  canvas.track(x, y);
  canvas.track(x + w, y + h);
  const round = rx > 0 && ry > 0 ? ` rx="${n(Math.min(rx, w / 2))}" ry="${n(Math.min(ry, h / 2))}"` : '';
  canvas.push(`<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"${round}${canvas.shapeAttrs(true)}${canvas.activeClipUrl}/>`);
}

function emitEllipse(canvas: Canvas, l: number, t: number, r: number, b: number): void {
  const [x1, y1] = canvas.logicalToDevice(l, t);
  const [x2, y2] = canvas.logicalToDevice(r, b);
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const rx = Math.abs(x2 - x1) / 2;
  const ry = Math.abs(y2 - y1) / 2;
  canvas.track(cx - rx, cy - ry);
  canvas.track(cx + rx, cy + ry);
  canvas.push(`<ellipse cx="${n(cx)}" cy="${n(cy)}" rx="${n(rx)}" ry="${n(ry)}"${canvas.shapeAttrs(true)}${canvas.activeClipUrl}/>`);
}

function emitText(canvas: Canvas, rawText: string, x: number, y: number): void {
  const font = canvas.font;
  const text = font.symbol ? symbolToUnicode(rawText) : rawText;
  const cleaned = safeText(text);
  if (cleaned.trim() === '') return;
  const rawSize = Math.abs(font.height);
  const size = rawSize === 0 ? 12 : font.height < 0 ? rawSize : rawSize * 0.87;
  const [tx, ty] = canvas.logicalToDevice(x, y);
  const align = canvas.textAlign;
  const anchor = (align & TA_CENTER) === TA_CENTER ? 'middle' : (align & TA_RIGHT) === TA_RIGHT ? 'end' : 'start';
  const vertical = align & TA_BASELINE;
  const baselineY = vertical === TA_BASELINE ? ty : vertical === TA_BOTTOM ? ty - size * 0.2 : ty + size * 0.8;
  canvas.track(tx, baselineY - size);
  canvas.track(tx + size * cleaned.length * 0.5, baselineY + size * 0.25);
  let attrs = `x="${n(tx)}" y="${n(baselineY)}" font-family="${safeFontFamily(font.symbol ? 'Times New Roman' : font.face)}" font-size="${n(size)}"`;
  if (font.weight >= 600) attrs += ' font-weight="bold"';
  if (font.italic) attrs += ' font-style="italic"';
  if (font.underline || font.strike) attrs += ` text-decoration="${font.underline && font.strike ? 'underline line-through' : font.underline ? 'underline' : 'line-through'}"`;
  if (anchor !== 'start') attrs += ` text-anchor="${anchor}"`;
  attrs += ` fill="${canvas.textColor}"`;
  if (font.escapement !== 0) attrs += ` transform="rotate(${n(-font.escapement / 10)} ${n(tx)} ${n(baselineY)})"`;
  canvas.push(`<text ${attrs} xml:space="preserve"${canvas.activeClipUrl}>${cleaned}</text>`);
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function normBox(x1: number, y1: number, x2: number, y2: number): Box {
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

/** Paints `bmp` into `dest`; `src` (bitmap pixel rect, top-down) crops when it is not the whole bitmap. */
function emitBitmap(canvas: Canvas, bmp: BitmapUri, dest: Box, src: Box | undefined): void {
  if (dest.w <= 0 || dest.h <= 0) return;
  const [dx0, dy0] = canvas.logicalToDevice(dest.x, dest.y);
  const [dx1, dy1] = canvas.logicalToDevice(dest.x + dest.w, dest.y + dest.h);
  const dev = normBox(dx0, dy0, dx1, dy1);
  canvas.track(dev.x, dev.y);
  canvas.track(dev.x + dev.w, dev.y + dev.h);
  const clip = canvas.activeClipUrl;
  const cropped = src !== undefined && src.w > 0 && src.h > 0 && (src.x !== 0 || src.y !== 0 || src.w !== bmp.width || src.h !== bmp.height);
  const image = `<image width="${bmp.width}" height="${bmp.height}" preserveAspectRatio="none" href="${bmp.uri}"/>`;
  if (cropped && src !== undefined) {
    canvas.push(
      `<svg x="${n(dev.x)}" y="${n(dev.y)}" width="${n(dev.w)}" height="${n(dev.h)}" viewBox="${n(src.x)} ${n(src.y)} ${n(src.w)} ${n(src.h)}" preserveAspectRatio="none"${clip}>${image}</svg>`,
    );
  } else {
    canvas.push(
      `<image x="${n(dev.x)}" y="${n(dev.y)}" width="${n(dev.w)}" height="${n(dev.h)}" preserveAspectRatio="none" href="${bmp.uri}"${clip}/>`,
    );
  }
}

// ---------------------------------------------------------------------------
// WMF
// ---------------------------------------------------------------------------

interface DecodeResult {
  readonly canvas: Canvas;
  /** Preferred viewBox (logical units), if the container declared one. */
  readonly declared?: Box | undefined;
  /** Natural pixel size, if known. */
  readonly sizePx?: { readonly w: number; readonly h: number } | undefined;
}

function wmfObjectSlot(table: Map<number, GdiObject>, obj: GdiObject): void {
  for (let i = 0; i < 65_536; i++) {
    if (!table.has(i)) {
      table.set(i, obj);
      return;
    }
  }
}

function wmfDib(r: Reader, offset: number, end: number, usage: number): BitmapUri | undefined {
  if (usage === 1) return undefined; // DIB_PAL_COLORS: palette indices, not RGB
  if (end - offset < 40) return undefined;
  const dib = r.slice(offset, end - offset);
  const headerSize = new DataView(dib.buffer, dib.byteOffset, dib.byteLength).getUint32(0, true);
  if (headerSize < 40 || headerSize > dib.length) return undefined;
  const dv = new DataView(dib.buffer, dib.byteOffset, dib.byteLength);
  const bitCount = dv.getUint16(14, true);
  const clrUsed = dv.getUint32(32, true);
  const palette = bitCount <= 8 ? (clrUsed === 0 ? 1 << bitCount : Math.min(clrUsed, 1 << bitCount)) : Math.min(clrUsed, 256);
  const infoLength = headerSize + palette * 4;
  if (infoLength > dib.length) return undefined;
  return buildBmpDataUri(dib.subarray(0, infoLength), dib.subarray(infoLength));
}

function decodeWmf(bytes: Uint8Array): DecodeResult | undefined {
  const r = new Reader(bytes);
  let headerStart = 0;
  let declared: Box | undefined;
  let sizePx: { w: number; h: number } | undefined;
  if (bytes.length >= 22 && r.u32(0) === 0x9ac6cdd7) {
    const left = r.i16(6);
    const top = r.i16(8);
    const right = r.i16(10);
    const bottom = r.i16(12);
    const inch = r.u16(14) || 1440;
    headerStart = 22;
    if (right !== left && bottom !== top) {
      declared = normBox(left, top, right, bottom);
      sizePx = { w: (Math.abs(right - left) / inch) * 96, h: (Math.abs(bottom - top) / inch) * 96 };
    }
  }
  if (bytes.length < headerStart + 18) return undefined;
  const type = r.u16(headerStart);
  const headerWords = r.u16(headerStart + 2);
  if ((type !== 1 && type !== 2) || headerWords !== 9) return undefined;
  const canvas = new Canvas();

  const objects = new Map<number, GdiObject>();
  let offset = headerStart + headerWords * 2;
  let records = 0;
  while (offset + 6 <= bytes.length && records < MAX_RECORDS) {
    r.limit = bytes.length;
    const sizeWords = r.u32(offset);
    const fn = r.u16(offset + 4);
    const sizeBytes = sizeWords * 2;
    if (sizeWords < 3 || offset + sizeBytes > bytes.length) break;
    records++;
    if (fn === 0x0000) break; // META_EOF
    const end = offset + sizeBytes;
    r.limit = end;
    const p = offset + 6; // first parameter byte
    try {
      handleWmfRecord(r, canvas, objects, fn, p, end);
    } catch (e) {
      if (!(e instanceof BadRecord || e instanceof RangeError)) throw e;
    }
    offset = end;
    if (canvas.full) break;
  }
  canvas.flushPath();
  if (canvas.windowExtSet && canvas.windowExtX !== 0 && canvas.windowExtY !== 0) {
    const ox = canvas.windowOrgSet ? canvas.windowOrgX : 0;
    const oy = canvas.windowOrgSet ? canvas.windowOrgY : 0;
    declared = normBox(ox, oy, ox + canvas.windowExtX, oy + canvas.windowExtY);
  }
  return { canvas, declared, sizePx };
}

function wmfSelect(canvas: Canvas, objects: Map<number, GdiObject>, index: number): void {
  const obj = objects.get(index);
  if (obj === undefined) return;
  canvas.flushPath();
  if (obj.kind === 'pen') canvas.pen = obj;
  else if (obj.kind === 'brush') canvas.brush = obj;
  else canvas.font = obj;
}

function handleWmfRecord(r: Reader, canvas: Canvas, objects: Map<number, GdiObject>, fn: number, p: number, end: number): void {
  switch (fn) {
    case 0x020b: // META_SETWINDOWORG (Y, X)
      canvas.windowOrgY = r.i16(p);
      canvas.windowOrgX = r.i16(p + 2);
      canvas.windowOrgSet = true;
      return;
    case 0x020c: // META_SETWINDOWEXT (Y, X)
      canvas.windowExtY = r.i16(p);
      canvas.windowExtX = r.i16(p + 2);
      canvas.windowExtSet = true;
      return;
    case 0x0102: // META_SETBKMODE
      canvas.bkOpaque = r.u16(p) === 2;
      return;
    case 0x0201: // META_SETBKCOLOR
      canvas.bkColor = colorRefToHex(r.u32(p));
      return;
    case 0x0209: // META_SETTEXTCOLOR
      canvas.textColor = colorRefToHex(r.u32(p));
      return;
    case 0x012e: // META_SETTEXTALIGN
      canvas.textAlign = r.u16(p);
      return;
    case 0x0106: // META_SETPOLYFILLMODE
      canvas.fillRule = r.u16(p) === 2 ? 'nonzero' : 'evenodd';
      return;
    case 0x02fa: {
      // META_CREATEPENINDIRECT: style, width (POINT), color
      const style = r.u16(p) & 0xf;
      const width = r.i16(p + 2);
      const color = colorRefToHex(r.u32(p + 6));
      wmfObjectSlot(objects, { kind: 'pen', style: style > 5 ? 0 : style, width, color });
      return;
    }
    case 0x02fc: {
      // META_CREATEBRUSHINDIRECT: style, color, hatch
      const style = r.u16(p);
      const color = colorRefToHex(r.u32(p + 2));
      wmfObjectSlot(objects, { kind: 'brush', style: style === 0 ? 'solid' : style === 2 ? 'hatch' : 'hollow', color });
      return;
    }
    case 0x02fb: {
      // META_CREATEFONTINDIRECT: LogFont
      const height = r.i16(p);
      const escapement = r.i16(p + 4);
      const weight = r.i16(p + 8);
      const italic = r.u8(p + 10) !== 0;
      const underline = r.u8(p + 11) !== 0;
      const strike = r.u8(p + 12) !== 0;
      const charset = r.u8(p + 13);
      const nameBytes = r.slice(p + 18, Math.min(32, Math.max(0, end - (p + 18))));
      const nul = nameBytes.indexOf(0);
      const face = decodeAnsi(nameBytes.subarray(0, nul === -1 ? nameBytes.length : nul));
      wmfObjectSlot(objects, { kind: 'font', height, escapement, weight, italic, underline, strike, face, symbol: charset === 2 || /^symbol$/i.test(face) });
      return;
    }
    case 0x012d: // META_SELECTOBJECT
      wmfSelect(canvas, objects, r.u16(p));
      return;
    case 0x01f0: // META_DELETEOBJECT
      objects.delete(r.u16(p));
      return;
    case 0x0214: // META_MOVETO (Y, X)
      canvas.curY = r.i16(p);
      canvas.curX = r.i16(p + 2);
      return;
    case 0x0213: // META_LINETO (Y, X)
      canvas.lineTo(r.i16(p + 2), r.i16(p));
      return;
    case 0x0324: // META_POLYGON
    case 0x0325: {
      // META_POLYLINE
      const count = r.i16(p);
      if (count < 0 || count > MAX_POINTS) throw new BadRecord('bad count');
      const pts: Array<[number, number]> = [];
      for (let i = 0; i < count; i++) pts.push([r.i16(p + 2 + i * 4), r.i16(p + 4 + i * 4)]);
      if (fn === 0x0324) emitPolygon(canvas, pts);
      else emitPolyline(canvas, pts);
      return;
    }
    case 0x0538: {
      // META_POLYPOLYGON
      const polys = r.u16(p);
      if (polys > MAX_POINTS) throw new BadRecord('bad count');
      const counts: number[] = [];
      for (let i = 0; i < polys; i++) counts.push(r.u16(p + 2 + i * 2));
      let q = p + 2 + polys * 2;
      const shapes: Array<Array<[number, number]>> = [];
      let total = 0;
      for (const c of counts) {
        total += c;
        if (total > MAX_POINTS) throw new BadRecord('too many points');
        const pts: Array<[number, number]> = [];
        for (let i = 0; i < c; i++) {
          pts.push([r.i16(q), r.i16(q + 2)]);
          q += 4;
        }
        shapes.push(pts);
      }
      emitPolyPolygon(canvas, shapes);
      return;
    }
    case 0x041b: // META_RECTANGLE (bottom, right, top, left)
      emitRect(canvas, r.i16(p + 6), r.i16(p + 4), r.i16(p + 2), r.i16(p));
      return;
    case 0x061c: // META_ROUNDRECT (height, width, bottom, right, top, left)
      emitRect(canvas, r.i16(p + 10), r.i16(p + 8), r.i16(p + 6), r.i16(p + 4), r.i16(p + 2) / 2, r.i16(p) / 2);
      return;
    case 0x0418: // META_ELLIPSE (bottom, right, top, left)
      emitEllipse(canvas, r.i16(p + 6), r.i16(p + 4), r.i16(p + 2), r.i16(p));
      return;
    case 0x0521: {
      // META_TEXTOUT: length, string (padded to even), y, x
      const len = r.i16(p);
      if (len <= 0 || len > MAX_TEXT_CHARS) return;
      const text = decodeAnsi(r.slice(p + 2, len));
      const q = p + 2 + len + (len & 1);
      emitText(canvas, text, r.i16(q + 2), r.i16(q));
      return;
    }
    case 0x0a32: {
      // META_EXTTEXTOUT: y, x, length, options, [rect], string, [dx]
      const y = r.i16(p);
      const x = r.i16(p + 2);
      const len = r.i16(p + 4);
      const options = r.u16(p + 6);
      let q = p + 8;
      if (options & 0x6) {
        if (options & 0x2 && canvas.bkColor !== '') {
          const l = r.i16(q);
          const t = r.i16(q + 2);
          const rr = r.i16(q + 4);
          const b = r.i16(q + 6);
          const box = normBox(l, t, rr, b);
          canvas.track(box.x, box.y);
          canvas.track(box.x + box.w, box.y + box.h);
          canvas.push(`<rect x="${n(box.x)}" y="${n(box.y)}" width="${n(box.w)}" height="${n(box.h)}" fill="${canvas.bkColor}" stroke="none"/>`);
        }
        q += 8;
      }
      if (len <= 0 || len > MAX_TEXT_CHARS) return;
      emitText(canvas, decodeAnsi(r.slice(q, len)), x, y);
      return;
    }
    case 0x0f43: {
      // META_STRETCHDIB: rop(4), usage(2), srcH, srcW, ySrc, xSrc, destH, destW, yDst, xDst, DIB
      const usage = r.u16(p + 4);
      const srcH = r.i16(p + 6);
      const srcW = r.i16(p + 8);
      const ySrc = r.i16(p + 10);
      const xSrc = r.i16(p + 12);
      const destH = r.i16(p + 14);
      const destW = r.i16(p + 16);
      const yDst = r.i16(p + 18);
      const xDst = r.i16(p + 20);
      const bmp = wmfDib(r, p + 22, end, usage);
      if (bmp === undefined) return;
      const srcTop = bmp.height - ySrc - srcH;
      emitBitmap(canvas, bmp, normBox(xDst, yDst, xDst + destW, yDst + destH), normBox(xSrc, srcTop, xSrc + srcW, srcTop + srcH));
      return;
    }
    case 0x0b41: {
      // META_DIBSTRETCHBLT: rop(4), srcH, srcW, ySrc, xSrc, destH, destW, yDst, xDst, DIB
      const srcH = r.i16(p + 4);
      const srcW = r.i16(p + 6);
      const ySrc = r.i16(p + 8);
      const xSrc = r.i16(p + 10);
      const destH = r.i16(p + 12);
      const destW = r.i16(p + 14);
      const yDst = r.i16(p + 16);
      const xDst = r.i16(p + 18);
      const bmp = wmfDib(r, p + 20, end, 0);
      if (bmp === undefined) return;
      const srcTop = bmp.height - ySrc - srcH;
      emitBitmap(canvas, bmp, normBox(xDst, yDst, xDst + destW, yDst + destH), normBox(xSrc, srcTop, xSrc + srcW, srcTop + srcH));
      return;
    }
    default:
      return; // unsupported record: ignored
  }
}

// ---------------------------------------------------------------------------
// EMF
// ---------------------------------------------------------------------------

function emfStockObject(canvas: Canvas, id: number): void {
  canvas.flushPath();
  switch (id) {
    case 0:
      canvas.brush = { kind: 'brush', style: 'solid', color: '#ffffff' };
      break;
    case 1:
      canvas.brush = { kind: 'brush', style: 'solid', color: '#c0c0c0' };
      break;
    case 2:
      canvas.brush = { kind: 'brush', style: 'solid', color: '#808080' };
      break;
    case 3:
      canvas.brush = { kind: 'brush', style: 'solid', color: '#404040' };
      break;
    case 4:
      canvas.brush = { kind: 'brush', style: 'solid', color: '#000000' };
      break;
    case 5:
      canvas.brush = { kind: 'brush', style: 'hollow', color: '#000000' };
      break;
    case 6:
      canvas.pen = { kind: 'pen', style: 0, width: 0, color: '#ffffff' };
      break;
    case 7:
      canvas.pen = DEFAULT_PEN;
      break;
    case 8:
      canvas.pen = { kind: 'pen', style: 5, width: 0, color: '#000000' };
      break;
    default:
      break;
  }
}

function decodeEmf(bytes: Uint8Array): DecodeResult | undefined {
  const r = new Reader(bytes);
  if (bytes.length < 88) return undefined;
  const headerSize = r.u32(4);
  if (headerSize < 88 || headerSize > bytes.length) return undefined;
  r.limit = headerSize;
  const bLeft = r.i32(8);
  const bTop = r.i32(12);
  const bRight = r.i32(16);
  const bBottom = r.i32(20);
  const fLeft = r.i32(24);
  const fTop = r.i32(28);
  const fRight = r.i32(32);
  const fBottom = r.i32(36);
  const devCx = r.i32(72);
  const devCy = r.i32(76);
  const mmCx = r.i32(80);
  const mmCy = r.i32(84);

  let declared: Box | undefined;
  if (bRight > bLeft && bBottom > bTop) declared = normBox(bLeft, bTop, bRight + 1, bBottom + 1);
  let sizePx: { w: number; h: number } | undefined;
  if (fRight > fLeft && fBottom > fTop) {
    const wMm = (fRight - fLeft) / 100;
    const hMm = (fBottom - fTop) / 100;
    sizePx = { w: (wMm / 25.4) * 96, h: (hMm / 25.4) * 96 };
    if (declared === undefined && devCx > 0 && devCy > 0 && mmCx > 0 && mmCy > 0) {
      // Frame (0.01 mm) -> device units.
      declared = normBox((fLeft / 100) * (devCx / mmCx), (fTop / 100) * (devCy / mmCy), (fRight / 100) * (devCx / mmCx), (fBottom / 100) * (devCy / mmCy));
    }
  }

  const canvas = new Canvas();
  const objects = new Map<number, GdiObject>();
  let offset = 0;
  let records = 0;
  while (offset + 8 <= bytes.length && records < MAX_RECORDS) {
    r.limit = bytes.length;
    const type = r.u32(offset);
    const size = r.u32(offset + 4);
    if (size < 8 || size % 4 !== 0 || offset + size > bytes.length) break;
    records++;
    if (type === 14) break; // EMR_EOF
    const end = offset + size;
    r.limit = end;
    try {
      handleEmfRecord(r, canvas, objects, type, offset, end);
    } catch (e) {
      if (!(e instanceof BadRecord || e instanceof RangeError)) throw e;
    }
    offset = end;
    if (canvas.full) break;
  }
  canvas.flushPath();
  if (canvas.windowExtSet && canvas.windowExtX !== 0 && canvas.windowExtY !== 0) {
    const ox = canvas.windowOrgSet ? canvas.windowOrgX : 0;
    const oy = canvas.windowOrgSet ? canvas.windowOrgY : 0;
    declared = normBox(ox, oy, ox + canvas.windowExtX, oy + canvas.windowExtY);
  }
  return { canvas, declared, sizePx };
}

function emfPoints32(r: Reader, o: number): Array<[number, number]> {
  const count = r.u32(o + 24);
  if (count > MAX_POINTS) throw new BadRecord('too many points');
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) pts.push([r.i32(o + 28 + i * 8), r.i32(o + 32 + i * 8)]);
  return pts;
}

function emfPoints16(r: Reader, o: number): Array<[number, number]> {
  const count = r.u32(o + 24);
  if (count > MAX_POINTS) throw new BadRecord('too many points');
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) pts.push([r.i16(o + 28 + i * 4), r.i16(o + 30 + i * 4)]);
  return pts;
}

function emfSelect(canvas: Canvas, objects: Map<number, GdiObject>, handle: number): void {
  if (handle >= 0x80000000) {
    emfStockObject(canvas, handle - 0x80000000);
    return;
  }
  const obj = objects.get(handle);
  if (obj === undefined) return;
  canvas.flushPath();
  if (obj.kind === 'pen') canvas.pen = obj;
  else if (obj.kind === 'brush') canvas.brush = obj;
  else canvas.font = obj;
}

function emfCreate(objects: Map<number, GdiObject>, handle: number, obj: GdiObject): void {
  if (handle <= 0 || handle > 65_535) throw new BadRecord('bad handle');
  objects.set(handle, obj);
}

function handleEmfRecord(r: Reader, canvas: Canvas, objects: Map<number, GdiObject>, type: number, o: number, end: number): void {
  switch (type) {
    case 2: // EMR_POLYBEZIER
      emitBezier(canvas, emfPoints32(r, o));
      return;
    case 3: {
      const pts = emfPoints32(r, o);
      if (canvas.inClipPathBracket) {
        canvas.appendClipPolygon(pts);
        return;
      }
      emitPolygon(canvas, pts);
      return;
    }
    case 4: {
      const pts = emfPoints32(r, o);
      if (canvas.inClipPathBracket) {
        if (pts.length >= 2) canvas.appendClipPolygon(pts);
        return;
      }
      emitPolyline(canvas, pts);
      return;
    }
    case 86: {
      const pts = emfPoints16(r, o);
      if (canvas.inClipPathBracket) {
        canvas.appendClipPolygon(pts);
        return;
      }
      emitPolygon(canvas, pts);
      return;
    }
    case 87: {
      const pts = emfPoints16(r, o);
      if (canvas.inClipPathBracket) {
        if (pts.length >= 2) canvas.appendClipPolygon(pts);
        return;
      }
      emitPolyline(canvas, pts);
      return;
    }
    case 91: {
      // EMR_POLYPOLYGON16
      const polys = r.u32(o + 24);
      const total = r.u32(o + 28);
      if (polys > MAX_POINTS || total > MAX_POINTS) throw new BadRecord('too many points');
      const counts: number[] = [];
      for (let i = 0; i < polys; i++) counts.push(r.u32(o + 32 + i * 4));
      let q = o + 32 + polys * 4;
      const shapes: Array<Array<[number, number]>> = [];
      let used = 0;
      for (const c of counts) {
        used += c;
        if (used > total) throw new BadRecord('point overflow');
        const pts: Array<[number, number]> = [];
        for (let i = 0; i < c; i++) {
          pts.push([r.i16(q), r.i16(q + 2)]);
          q += 4;
        }
        shapes.push(pts);
      }
      emitPolyPolygon(canvas, shapes);
      return;
    }
    case 9: // EMR_SETWINDOWEXTEX
      canvas.windowExtX = r.i32(o + 8);
      canvas.windowExtY = r.i32(o + 12);
      canvas.windowExtSet = true;
      return;
    case 10: // EMR_SETWINDOWORGEX
      canvas.windowOrgX = r.i32(o + 8);
      canvas.windowOrgY = r.i32(o + 12);
      canvas.windowOrgSet = true;
      return;
    case 11: // EMR_SETVIEWPORTORGEX
      canvas.viewportOrgX = r.i32(o + 8);
      canvas.viewportOrgY = r.i32(o + 12);
      canvas.viewportOrgSet = true;
      return;
    case 12: // EMR_SETVIEWPORTEXTEX
      canvas.viewportExtX = r.i32(o + 8);
      canvas.viewportExtY = r.i32(o + 12);
      canvas.viewportExtSet = true;
      return;
    case 17: // EMR_SETMAPMODE
      canvas.mapMode = r.u32(o + 8);
      return;
    case 33: // EMR_SAVEDC
      canvas.saveDc();
      return;
    case 34: // EMR_RESTOREDC
      canvas.restoreDcRelative(r.i32(o + 8));
      return;
    case 29: // EMR_EXCLUDECLIPRECT
      canvas.excludeClipRect(r.i32(o + 8), r.i32(o + 12), r.i32(o + 16), r.i32(o + 20));
      return;
    case 30: // EMR_INTERSECTCLIPRECT
      canvas.intersectClipRect(r.i32(o + 8), r.i32(o + 12), r.i32(o + 16), r.i32(o + 20));
      return;
    case 35: {
      // EMR_SETWORLDTRANSFORM
      canvas.worldM11 = r.f32(o + 8);
      canvas.worldM12 = r.f32(o + 12);
      canvas.worldM21 = r.f32(o + 16);
      canvas.worldM22 = r.f32(o + 20);
      canvas.worldDx = r.f32(o + 24);
      canvas.worldDy = r.f32(o + 28);
      return;
    }
    case 36: {
      // EMR_MODIFYWORLDTRANSFORM
      const m11 = r.f32(o + 8);
      const m12 = r.f32(o + 12);
      const m21 = r.f32(o + 16);
      const m22 = r.f32(o + 20);
      const dx = r.f32(o + 24);
      const dy = r.f32(o + 28);
      const mode = r.u32(o + 32);
      if (mode === MWT_IDENTITY) {
        canvas.worldM11 = 1;
        canvas.worldM12 = 0;
        canvas.worldM21 = 0;
        canvas.worldM22 = 1;
        canvas.worldDx = 0;
        canvas.worldDy = 0;
        return;
      }
      const left = mode === MWT_LEFTMULTIPLY;
      const [nm11, nm12, nm21, nm22, ndx, ndy] = mulAffine(
        canvas.worldM11,
        canvas.worldM12,
        canvas.worldM21,
        canvas.worldM22,
        canvas.worldDx,
        canvas.worldDy,
        m11,
        m12,
        m21,
        m22,
        dx,
        dy,
        left,
      );
      canvas.worldM11 = nm11;
      canvas.worldM12 = nm12;
      canvas.worldM21 = nm21;
      canvas.worldM22 = nm22;
      canvas.worldDx = ndx;
      canvas.worldDy = ndy;
      return;
    }
    case 59: // EMR_BEGINPATH
      canvas.beginClipPathBracket();
      return;
    case 60: // EMR_ENDPATH
      canvas.endClipPathBracket();
      return;
    case 67: // EMR_SELECTCLIPPATH
      canvas.selectClipPathFromBracket();
      return;
    case 65: // EMR_SELECTCLIPRGN — ihRgn 0 resets the clip region
      if (r.u32(o + 8) === 0) canvas.resetClipRegion();
      return;
    case 18: // EMR_SETBKMODE
      canvas.bkOpaque = r.u32(o + 8) === 2;
      return;
    case 24: // EMR_SETTEXTCOLOR
      canvas.textColor = colorRefToHex(r.u32(o + 8));
      return;
    case 25: // EMR_SETBKCOLOR
      canvas.bkColor = colorRefToHex(r.u32(o + 8));
      return;
    case 22: // EMR_SETTEXTALIGN
      canvas.textAlign = r.u32(o + 8);
      return;
    case 19: // EMR_SETPOLYFILLMODE
      canvas.fillRule = r.u32(o + 8) === 2 ? 'nonzero' : 'evenodd';
      return;
    case 27: // EMR_MOVETOEX
      canvas.curX = r.i32(o + 8);
      canvas.curY = r.i32(o + 12);
      return;
    case 54: // EMR_LINETO
      canvas.lineTo(r.i32(o + 8), r.i32(o + 12));
      return;
    case 37: // EMR_SELECTOBJECT
      emfSelect(canvas, objects, r.u32(o + 8));
      return;
    case 40: // EMR_DELETEOBJECT
      objects.delete(r.u32(o + 8));
      return;
    case 38: {
      // EMR_CREATEPEN: ihPen, LogPen{style, width(POINTL), color}
      const style = r.u32(o + 12) & 0xf;
      emfCreate(objects, r.u32(o + 8), { kind: 'pen', style: style > 5 ? 0 : style, width: r.i32(o + 16), color: colorRefToHex(r.u32(o + 24)) });
      return;
    }
    case 95: {
      // EMR_EXTCREATEPEN: ... LogPenEx{style @28, width @32, brushStyle @36, color @40}
      const style = r.u32(o + 28) & 0xf;
      emfCreate(objects, r.u32(o + 8), { kind: 'pen', style: style > 5 ? 0 : style, width: r.u32(o + 32), color: colorRefToHex(r.u32(o + 40)) });
      return;
    }
    case 39: {
      // EMR_CREATEBRUSHINDIRECT: ihBrush, LogBrush{style, color, hatch}
      const style = r.u32(o + 12);
      emfCreate(objects, r.u32(o + 8), { kind: 'brush', style: style === 0 ? 'solid' : style === 2 ? 'hatch' : 'hollow', color: colorRefToHex(r.u32(o + 16)) });
      return;
    }
    case 82: {
      // EMR_EXTCREATEFONTINDIRECTW: ihFont, LogFontW
      const nameBytes = r.slice(o + 40, Math.min(64, Math.max(0, end - (o + 40))));
      let face = decodeUtf16(nameBytes, 32);
      const nul = face.indexOf('\0');
      if (nul !== -1) face = face.slice(0, nul);
      const charset = r.u8(o + 35);
      emfCreate(objects, r.u32(o + 8), {
        kind: 'font',
        height: r.i32(o + 12),
        escapement: r.i32(o + 20),
        weight: r.i32(o + 28),
        italic: r.u8(o + 32) !== 0,
        underline: r.u8(o + 33) !== 0,
        strike: r.u8(o + 34) !== 0,
        face,
        symbol: charset === 2 || /^symbol$/i.test(face),
      });
      return;
    }
    case 42: // EMR_ELLIPSE
      emitEllipse(canvas, r.i32(o + 8), r.i32(o + 12), r.i32(o + 16), r.i32(o + 20));
      return;
    case 43: // EMR_RECTANGLE
      emitRect(canvas, r.i32(o + 8), r.i32(o + 12), r.i32(o + 16), r.i32(o + 20));
      return;
    case 44: // EMR_ROUNDRECT
      emitRect(canvas, r.i32(o + 8), r.i32(o + 12), r.i32(o + 16), r.i32(o + 20), r.i32(o + 24) / 2, r.i32(o + 28) / 2);
      return;
    case 84: {
      // EMR_EXTTEXTOUTW: ... EmrText @36: reference(x,y), nChars, offString, options, rcl
      const x = r.i32(o + 36);
      const y = r.i32(o + 40);
      const chars = r.u32(o + 44);
      const offString = r.u32(o + 48);
      const options = r.u32(o + 52);
      if (chars === 0 || chars > MAX_TEXT_CHARS) return;
      if (options & 0x2) {
        const box = normBox(r.i32(o + 56), r.i32(o + 60), r.i32(o + 64), r.i32(o + 68));
        canvas.track(box.x, box.y);
        canvas.track(box.x + box.w, box.y + box.h);
        canvas.push(`<rect x="${n(box.x)}" y="${n(box.y)}" width="${n(box.w)}" height="${n(box.h)}" fill="${canvas.bkColor}" stroke="none"/>`);
      }
      emitText(canvas, decodeUtf16(r.slice(o + offString, chars * 2), chars), x, y);
      return;
    }
    case 81: {
      // EMR_STRETCHDIBITS
      const xDest = r.i32(o + 24);
      const yDest = r.i32(o + 28);
      const xSrc = r.i32(o + 32);
      const ySrc = r.i32(o + 36);
      const cxSrc = r.i32(o + 40);
      const cySrc = r.i32(o + 44);
      const offBmi = r.u32(o + 48);
      const cbBmi = r.u32(o + 52);
      const offBits = r.u32(o + 56);
      const cbBits = r.u32(o + 60);
      const usage = r.u32(o + 64);
      const cxDest = r.i32(o + 72);
      const cyDest = r.i32(o + 76);
      if (usage === 1 || cbBmi === 0 || cbBits === 0) return;
      const bmp = buildBmpDataUri(r.slice(o + offBmi, cbBmi), r.slice(o + offBits, cbBits));
      if (bmp === undefined) return;
      const srcTop = bmp.height - ySrc - cySrc;
      emitBitmap(canvas, bmp, normBox(xDest, yDest, xDest + cxDest, yDest + cyDest), normBox(xSrc, srcTop, xSrc + cxSrc, srcTop + cySrc));
      return;
    }
    default:
      return; // EMR_HEADER (1) and every record outside the supported subset
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

function sniff(bytes: Uint8Array): 'wmf' | 'emf' | undefined {
  if (bytes.length < 22) return undefined;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) === 0x9ac6cdd7) return 'wmf';
  if (bytes.length >= 44 && dv.getUint32(0, true) === 1 && dv.getUint32(40, true) === 0x464d4520) return 'emf';
  const type = dv.getUint16(0, true);
  if ((type === 1 || type === 2) && dv.getUint16(2, true) === 9 && dv.getUint16(4, true) >= 0x0100 && dv.getUint16(4, true) <= 0x0300) return 'wmf';
  return undefined;
}

function sizeAttr(px: number | undefined): number | undefined {
  if (px === undefined || !Number.isFinite(px) || px <= 0) return undefined;
  return Math.max(1, Math.min(20_000, Math.round(px * 100) / 100));
}

/**
 * Transcodes a Windows Metafile (WMF, Aldus placeable WMF) or Enhanced Metafile (EMF) to SVG.
 * `mimeType` is only a hint; the format is always detected from the bytes. Returns UTF-8 SVG bytes, or `undefined`
 * when the input is unrecognised, corrupt, or draws nothing (callers then keep the original bytes).
 */
export function transcodeMetafileToSvg(bytes: Uint8Array, mimeType?: string): Uint8Array | undefined {
  void mimeType;
  try {
    const format = sniff(bytes);
    if (format === undefined) return undefined;
    const decoded = format === 'emf' ? decodeEmf(bytes) : decodeWmf(bytes);
    if (decoded === undefined) return undefined;
    const { canvas } = decoded;
    if (canvas.elements === 0) return undefined;

    const drawn: Box | undefined = Number.isFinite(canvas.minX) && Number.isFinite(canvas.minY) ? normBox(canvas.minX, canvas.minY, canvas.maxX, canvas.maxY) : undefined;
    let view = decoded.declared;
    if (view !== undefined && drawn !== undefined) {
      const disjoint = drawn.x > view.x + view.w || drawn.x + drawn.w < view.x || drawn.y > view.y + view.h || drawn.y + drawn.h < view.y;
      if (disjoint) view = undefined;
    }
    if (view === undefined && drawn !== undefined) {
      const pad = Math.max(drawn.w, drawn.h) * 0.01;
      view = { x: drawn.x - pad, y: drawn.y - pad, w: drawn.w + pad * 2, h: drawn.h + pad * 2 };
    }
    if (view === undefined || !(view.w > 0) || !(view.h > 0)) return undefined;
    if (![view.x, view.y, view.w, view.h].every((v) => Number.isFinite(v) && Math.abs(v) <= MAX_COORD)) return undefined;

    const pxW = sizeAttr(decoded.sizePx?.w);
    const pxH = sizeAttr(decoded.sizePx?.h);
    const size = pxW !== undefined && pxH !== undefined ? ` width="${n(pxW)}" height="${n(pxH)}"` : '';
    const clipDefs = canvas.clipDefs.length > 0 ? `<defs>${canvas.clipDefs.join('')}</defs>` : '';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(view.x)} ${n(view.y)} ${n(view.w)} ${n(view.h)}"${size}>${clipDefs}${canvas.parts.join('')}</svg>`;
    if (!isSafeSvg(svg)) return undefined;
    return ENCODER.encode(svg);
  } catch {
    return undefined;
  }
}

/** Last line of defence: the document must contain nothing executable or fetchable. */
function isSafeSvg(svg: string): boolean {
  // Text nodes are XML-escaped (no raw `<`), so removing them leaves only markup and attributes to inspect.
  const markup = svg.replace(/>[^<]*</g, '><');
  if (/<script|<foreignObject|<iframe|<style|javascript:/i.test(markup)) return false;
  if (/\son[a-z]+\s*=/i.test(markup)) return false;
  // Every href must be the BMP data URI this module generates.
  let stripped = markup.replace(/href="data:image\/bmp;base64,[A-Za-z0-9+/=]*"/g, '');
  stripped = stripped.replace(/clip-path="url\(#ec\d+\)"/g, '');
  return !/href\s*=/i.test(stripped) && !/url\s*\(/i.test(stripped);
}
