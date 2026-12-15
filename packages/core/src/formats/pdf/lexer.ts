/**
 * ISO 32000 lexical conventions (§7.2) and object syntax (§7.3): tokens, objects, indirect objects, streams,
 * and text-string decoding (§7.9.2). The same lexer drives file structure and content streams.
 */
import { detectPdfTextEncoding } from './specHelpers.js';

export interface PdfName {
  readonly t: 'name';
  readonly v: string;
}
export interface PdfString {
  readonly t: 'str';
  readonly b: Uint8Array;
}
export interface PdfRef {
  readonly t: 'ref';
  readonly n: number;
  readonly g: number;
}
export interface PdfDict {
  readonly t: 'dict';
  readonly m: Map<string, PdfObj>;
}
export interface PdfStream {
  readonly t: 'stream';
  readonly dict: PdfDict;
  readonly raw: Uint8Array;
}
/** Bare keyword (content-stream operator, `true`-like junk, `endobj`, …). */
export interface PdfKeyword {
  readonly t: 'kw';
  readonly v: string;
}

export type PdfObj = null | boolean | number | PdfName | PdfString | PdfRef | PdfDict | PdfStream | PdfKeyword | PdfObj[];

export const MAX_NESTING = 64;
export const MAX_STREAM_BYTES = 128 * 1024 * 1024;

export const name = (v: string): PdfName => ({ t: 'name', v });
export const isName = (o: PdfObj | undefined, v?: string): o is PdfName =>
  typeof o === 'object' && o !== null && !Array.isArray(o) && o.t === 'name' && (v === undefined || o.v === v);
export const isDict = (o: PdfObj | undefined): o is PdfDict => typeof o === 'object' && o !== null && !Array.isArray(o) && o.t === 'dict';
export const isStream = (o: PdfObj | undefined): o is PdfStream => typeof o === 'object' && o !== null && !Array.isArray(o) && o.t === 'stream';
export const isRef = (o: PdfObj | undefined): o is PdfRef => typeof o === 'object' && o !== null && !Array.isArray(o) && o.t === 'ref';
export const isString = (o: PdfObj | undefined): o is PdfString => typeof o === 'object' && o !== null && !Array.isArray(o) && o.t === 'str';
export const isKeyword = (o: PdfObj | undefined, v?: string): o is PdfKeyword =>
  typeof o === 'object' && o !== null && !Array.isArray(o) && o.t === 'kw' && (v === undefined || o.v === v);

// ---------------------------------------------------------------- character classes (§7.2.3)

const WS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
const DELIM = new Uint8Array(256);
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;

export const isWhitespace = (c: number): boolean => WS[c] === 1;
const isRegular = (c: number): boolean => WS[c] === 0 && DELIM[c] === 0;

const hexVal = (c: number): number =>
  c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

type Token =
  | { readonly k: 'num'; readonly v: number }
  | { readonly k: 'name'; readonly v: string }
  | { readonly k: 'str'; readonly v: Uint8Array }
  | { readonly k: 'kw'; readonly v: string }
  | { readonly k: 'eof' };

const EOF: Token = { k: 'eof' };
const utf8 = new TextDecoder('utf-8');

export interface LexerOptions {
  /** Recognize `N G R` indirect references (file structure); disabled inside content streams. */
  readonly refs: boolean;
}

export class PdfLexer {
  pos: number;
  private readonly refs: boolean;

  constructor(
    readonly bytes: Uint8Array,
    pos = 0,
    options: LexerOptions = { refs: true },
  ) {
    this.pos = pos;
    this.refs = options.refs;
  }

  get atEnd(): boolean {
    this.skipWs();
    return this.pos >= this.bytes.length;
  }

  skipWs(): void {
    const b = this.bytes;
    let p = this.pos;
    while (p < b.length) {
      const c = b[p] as number;
      if (WS[c] === 1) p += 1;
      else if (c === 0x25) {
        while (p < b.length && b[p] !== 10 && b[p] !== 13) p += 1;
      } else break;
    }
    this.pos = p;
  }

  private token(): Token {
    this.skipWs();
    const b = this.bytes;
    if (this.pos >= b.length) return EOF;
    const c = b[this.pos] as number;
    switch (c) {
      case 0x2f:
        this.pos += 1;
        return { k: 'name', v: this.readName() };
      case 0x28:
        this.pos += 1;
        return { k: 'str', v: this.readLiteralString() };
      case 0x3c:
        if (b[this.pos + 1] === 0x3c) {
          this.pos += 2;
          return { k: 'kw', v: '<<' };
        }
        this.pos += 1;
        return { k: 'str', v: this.readHexString() };
      case 0x3e:
        if (b[this.pos + 1] === 0x3e) {
          this.pos += 2;
          return { k: 'kw', v: '>>' };
        }
        this.pos += 1;
        return this.token();
      case 0x5b:
      case 0x5d:
      case 0x7b:
      case 0x7d:
        this.pos += 1;
        return { k: 'kw', v: String.fromCharCode(c) };
      case 0x29:
        this.pos += 1;
        return this.token();
      default: {
        const start = this.pos;
        let p = start;
        while (p < b.length && isRegular(b[p] as number)) p += 1;
        this.pos = p;
        let text = '';
        for (let i = start; i < p; i += 1) text += String.fromCharCode(b[i] as number);
        if (NUMBER_RE.test(text)) return { k: 'num', v: Number(text) };
        if (/^[+-]{2,}\d/.test(text)) {
          const n = Number(text.replace(/^[+-]+/, text.startsWith('-') ? '-' : ''));
          if (Number.isFinite(n)) return { k: 'num', v: n };
        }
        const m = /^([+-]?\d*\.\d+)\.[\d.]*$/.exec(text);
        if (m !== null) return { k: 'num', v: Number(m[1]) };
        return { k: 'kw', v: text };
      }
    }
  }

  private readName(): string {
    const b = this.bytes;
    const out: number[] = [];
    while (this.pos < b.length && isRegular(b[this.pos] as number)) {
      const c = b[this.pos] as number;
      if (c === 0x23) {
        const h1 = hexVal(b[this.pos + 1] ?? 0);
        const h2 = hexVal(b[this.pos + 2] ?? 0);
        if (h1 >= 0 && h2 >= 0) {
          out.push(h1 * 16 + h2);
          this.pos += 3;
          continue;
        }
      }
      out.push(c);
      this.pos += 1;
    }
    return utf8.decode(Uint8Array.from(out));
  }

  private readLiteralString(): Uint8Array {
    const b = this.bytes;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < b.length) {
      let c = b[this.pos] as number;
      this.pos += 1;
      if (c === 0x5c) {
        c = b[this.pos] ?? 0;
        this.pos += 1;
        switch (c) {
          case 0x6e: out.push(10); break;
          case 0x72: out.push(13); break;
          case 0x74: out.push(9); break;
          case 0x62: out.push(8); break;
          case 0x66: out.push(12); break;
          case 0x0d:
            if (b[this.pos] === 0x0a) this.pos += 1;
            break;
          case 0x0a:
            break;
          default:
            if (c >= 0x30 && c <= 0x37) {
              let v = c - 0x30;
              for (let i = 0; i < 2; i += 1) {
                const d = b[this.pos];
                if (d !== undefined && d >= 0x30 && d <= 0x37) {
                  v = v * 8 + (d - 0x30);
                  this.pos += 1;
                } else break;
              }
              out.push(v & 0xff);
            } else out.push(c);
        }
      } else if (c === 0x28) {
        depth += 1;
        out.push(c);
      } else if (c === 0x29) {
        depth -= 1;
        if (depth === 0) break;
        out.push(c);
      } else if (c === 0x0d) {
        if (b[this.pos] === 0x0a) this.pos += 1;
        out.push(10);
      } else out.push(c);
    }
    return Uint8Array.from(out);
  }

  private readHexString(): Uint8Array {
    const b = this.bytes;
    const out: number[] = [];
    let hi = -1;
    while (this.pos < b.length) {
      const c = b[this.pos] as number;
      this.pos += 1;
      if (c === 0x3e) break;
      const h = hexVal(c);
      if (h < 0) continue;
      if (hi < 0) hi = h;
      else {
        out.push(hi * 16 + h);
        hi = -1;
      }
    }
    if (hi >= 0) out.push(hi * 16);
    return Uint8Array.from(out);
  }

  /** Parses the next object; returns `undefined` at end of input. Closing delimiters surface as keywords. */
  next(depth = 0): PdfObj | undefined {
    const t = this.token();
    return this.build(t, depth);
  }

  private build(t: Token, depth: number): PdfObj | undefined {
    switch (t.k) {
      case 'eof':
        return undefined;
      case 'num': {
        if (this.refs && Number.isInteger(t.v) && t.v >= 0) {
          const save = this.pos;
          const t2 = this.token();
          if (t2.k === 'num' && Number.isInteger(t2.v) && t2.v >= 0) {
            const t3 = this.token();
            if (t3.k === 'kw' && t3.v === 'R') return { t: 'ref', n: t.v, g: t2.v };
          }
          this.pos = save;
        }
        return t.v;
      }
      case 'name':
        return { t: 'name', v: t.v };
      case 'str':
        return { t: 'str', b: t.v };
      case 'kw':
        if (t.v === 'true') return true;
        if (t.v === 'false') return false;
        if (t.v === 'null') return null;
        if (t.v === '[') return this.readArray(depth + 1);
        if (t.v === '<<') return this.readDict(depth + 1);
        return { t: 'kw', v: t.v };
    }
  }

  private readArray(depth: number): PdfObj {
    const arr: PdfObj[] = [];
    if (depth > MAX_NESTING) return arr;
    for (;;) {
      const save = this.pos;
      const o = this.next(depth);
      if (o === undefined) break;
      if (isKeyword(o)) {
        if (o.v === ']') break;
        if (o.v === 'endobj' || o.v === 'stream' || o.v === 'endstream' || o.v === '>>') {
          this.pos = save;
          break;
        }
        continue;
      }
      arr.push(o);
    }
    return arr;
  }

  private readDict(depth: number): PdfObj {
    const m = new Map<string, PdfObj>();
    const dict: PdfDict = { t: 'dict', m };
    if (depth > MAX_NESTING) return dict;
    for (;;) {
      const save = this.pos;
      const key = this.next(depth);
      if (key === undefined) break;
      if (isKeyword(key)) {
        if (key.v === '>>') break;
        if (key.v === 'endobj' || key.v === 'stream' || key.v === 'endstream') {
          this.pos = save;
          break;
        }
        continue;
      }
      if (!isName(key)) continue;
      const save2 = this.pos;
      const val = this.next(depth);
      if (val === undefined) break;
      if (isKeyword(val)) {
        if (val.v === '>>') {
          m.set(key.v, null);
          break;
        }
        if (val.v === 'endobj' || val.v === 'stream' || val.v === 'endstream') {
          this.pos = save2;
          break;
        }
        continue;
      }
      if (!m.has(key.v)) m.set(key.v, val);
    }
    return dict;
  }
}

// ---------------------------------------------------------------- byte search

/** Index of ASCII `needle` in `hay` at or after `from` (or `-1`). */
export function indexOfBytes(hay: Uint8Array, needle: string, from = 0, to = hay.length): number {
  const n = needle.length;
  const first = needle.charCodeAt(0);
  const end = Math.min(to, hay.length) - n;
  outer: for (let i = Math.max(0, from); i <= end; i += 1) {
    if (hay[i] !== first) continue;
    for (let j = 1; j < n; j += 1) if (hay[i + j] !== needle.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/** Last index of ASCII `needle` ending before `to`. */
export function lastIndexOfBytes(hay: Uint8Array, needle: string, to = hay.length): number {
  const n = needle.length;
  outer: for (let i = Math.min(to, hay.length) - n; i >= 0; i -= 1) {
    for (let j = 0; j < n; j += 1) if (hay[i + j] !== needle.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

export interface ParsedIndirect {
  readonly num: number;
  readonly gen: number;
  readonly obj: PdfObj;
  /** Byte offset just past the object (`endstream`/`endobj` when present). */
  readonly end: number;
}

/**
 * Parses `N G obj … endobj` at `offset`. Stream payloads are bounded by `/Length` when it is consistent with an
 * `endstream` marker, otherwise by scanning for `endstream` (§7.3.8.2).
 */
export function parseIndirectObjectAt(
  bytes: Uint8Array,
  offset: number,
  resolveLength?: (o: PdfObj) => number | undefined,
): ParsedIndirect | undefined {
  if (offset < 0 || offset >= bytes.length) return undefined;
  const lx = new PdfLexer(bytes, offset, { refs: false });
  const a = lx.next();
  const g = lx.next();
  const kw = lx.next();
  if (typeof a !== 'number' || typeof g !== 'number' || !isKeyword(kw, 'obj') || !Number.isInteger(a) || a < 0) return undefined;
  const body = new PdfLexer(bytes, lx.pos, { refs: true });
  const obj = body.next();
  if (obj === undefined) return { num: a, gen: g, obj: null, end: body.pos };
  if (isKeyword(obj)) return { num: a, gen: g, obj: null, end: body.pos };
  if (!isDict(obj)) return { num: a, gen: g, obj, end: body.pos };
  // Possible stream.
  body.skipWs();
  if (!(bytes[body.pos] === 0x73 && indexOfBytes(bytes, 'stream', body.pos, body.pos + 6) === body.pos)) {
    return { num: a, gen: g, obj, end: body.pos };
  }
  let p = body.pos + 6;
  if (bytes[p] === 0x0d && bytes[p + 1] === 0x0a) p += 2;
  else if (bytes[p] === 0x0a || bytes[p] === 0x0d) p += 1;
  const start = p;
  let length = resolveLength !== undefined ? resolveLength(obj.m.get('Length') ?? null) : undefined;
  if (length === undefined) {
    const direct = obj.m.get('Length');
    if (typeof direct === 'number') length = direct;
  }
  let dataEnd = -1;
  if (length !== undefined && Number.isFinite(length) && length >= 0 && start + length <= bytes.length) {
    let q = start + length;
    while (q < bytes.length && WS[bytes[q] as number] === 1) q += 1;
    if (indexOfBytes(bytes, 'endstream', q, q + 9) === q) dataEnd = start + length;
  }
  if (dataEnd < 0) {
    const e = indexOfBytes(bytes, 'endstream', start);
    dataEnd = e < 0 ? bytes.length : e;
    if (e >= 0) {
      if (bytes[dataEnd - 1] === 0x0a) dataEnd -= 1;
      if (bytes[dataEnd - 1] === 0x0d) dataEnd -= 1;
    }
  }
  if (dataEnd - start > MAX_STREAM_BYTES) dataEnd = start + MAX_STREAM_BYTES;
  const raw = bytes.subarray(start, Math.max(start, dataEnd));
  return { num: a, gen: g, obj: { t: 'stream', dict: obj, raw }, end: dataEnd };
}

// ---------------------------------------------------------------- text strings (§7.9.2)

const PDFDOC_80: readonly string[] = [
  '•', '†', '‡', '…', '—', '–', 'ƒ', '⁄', '‹', '›', '−', '‰', '„', '“', '”', '‘',
  '’', '‚', '™', 'ﬁ', 'ﬂ', 'Ł', 'Œ', 'Š', 'Ÿ', 'Ž', 'ı', 'ł', 'œ', 'š', 'ž', '�',
];
const PDFDOC_18: readonly string[] = ['˘', 'ˇ', 'ˆ', '˙', '˝', '˛', '˚', '˜'];

/** Decodes one PDFDocEncoding byte (Annex D.2). */
export function pdfDocByteToChar(c: number): string {
  if (c >= 0x18 && c <= 0x1f) return PDFDOC_18[c - 0x18] as string;
  if (c >= 0x80 && c <= 0x9f) return PDFDOC_80[c - 0x80] as string;
  if (c === 0xa0) return '€';
  return String.fromCharCode(c);
}

/** Decodes a PDF text string: UTF-16BE (BOM `FE FF`), UTF-8 (BOM `EF BB BF`) or PDFDocEncoding. */
export function decodePdfTextString(b: Uint8Array): string {
  const enc = detectPdfTextEncoding(b[0] ?? 0, b[1] ?? 0, b[2] ?? 0);
  if (enc === 'UTF-16BE' && b.length >= 2) {
    let out = '';
    for (let i = 2; i + 1 < b.length; i += 2) out += String.fromCharCode(((b[i] as number) << 8) | (b[i + 1] as number));
    return stripLanguageEscapes(out);
  }
  if (enc === 'UTF-8' && b.length >= 3) return stripLanguageEscapes(utf8.decode(b.subarray(3)));
  let out = '';
  for (let i = 0; i < b.length; i += 1) out += pdfDocByteToChar(b[i] as number);
  return out;
}

/** Removes ISO 32000-2 language escapes (`U+001B lang U+001B`). */
function stripLanguageEscapes(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.includes('\u001b') ? s.replace(/\u001b[^\u001b]*\u001b/g, '') : s;
}

/** Latin-1 view of bytes (used for ASCII-only structure such as ByteRange checks). */
export function bytesToLatin1(b: Uint8Array): string {
  let out = '';
  for (let i = 0; i < b.length; i += 1) out += String.fromCharCode(b[i] as number);
  return out;
}
