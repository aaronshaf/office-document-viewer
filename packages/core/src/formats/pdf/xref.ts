/**
 * ISO 32000 file structure (§7.5): header, `startxref`, classic cross-reference tables, cross-reference streams,
 * incremental updates (`/Prev`, hybrid `/XRefStm`), object streams, and reconstruction by scanning `N G obj` when the
 * cross-reference data is damaged. All limits are hostile-input bounds.
 */
import type { DiagnosticCollector } from '../../diagnostics.js';
import { decodeStream } from './filters.js';
import {
  indexOfBytes,
  isDict,
  isKeyword,
  isName,
  isRef,
  isStream,
  isString,
  lastIndexOfBytes,
  parseIndirectObjectAt,
  PdfLexer,
  type PdfDict,
  type PdfObj,
  type PdfStream,
} from './lexer.js';

export const MAX_DEREF_DEPTH = 64;
export const MAX_XREF_ENTRIES = 10_000_000;
export const MAX_XREF_CHAIN = 4096;
const HEADER_WINDOW = 1024;
const TAIL_WINDOW = 2048;

export type XrefEntry =
  | { readonly type: 'n'; readonly offset: number; readonly gen: number }
  | { readonly type: 'f' }
  | { readonly type: 'c'; readonly stream: number; readonly index: number };

export interface PdfHeader {
  /** Offset of `%PDF-` (non-zero when junk precedes the header). */
  readonly offset: number;
  readonly version: string;
}

/** Locates `%PDF-x.y` within the first 1024 bytes (§7.5.2). */
export function findPdfHeader(bytes: Uint8Array): PdfHeader | undefined {
  const at = indexOfBytes(bytes, '%PDF-', 0, HEADER_WINDOW + 5);
  if (at < 0) return undefined;
  let v = '';
  for (let i = at + 5; i < Math.min(bytes.length, at + 12); i += 1) {
    const c = bytes[i] as number;
    if ((c >= 48 && c <= 57) || c === 46) v += String.fromCharCode(c);
    else break;
  }
  return { offset: at, version: /^\d+\.\d+$/.test(v) ? v : '1.0' };
}

export interface ObjectStreamIndex {
  readonly first: number;
  readonly numbers: readonly number[];
  readonly offsets: readonly number[];
}

export class PdfReader {
  trailer: PdfDict = { t: 'dict', m: new Map() };
  rebuilt = false;
  private entries = new Map<number, XrefEntry>();
  private readonly cache = new Map<number, PdfObj>();
  private readonly loading = new Set<number>();
  private readonly objStms = new Map<number, { readonly data: Uint8Array; readonly index: ObjectStreamIndex } | null>();
  private scanned: Map<number, number> | undefined;
  private decodedCache = new WeakMap<PdfStream, Uint8Array>();

  constructor(
    readonly bytes: Uint8Array,
    readonly header: PdfHeader,
    readonly diag: DiagnosticCollector,
  ) {}

  // ------------------------------------------------------------ access helpers

  /** Follows indirect references (bounded depth, cycle-safe). Missing objects resolve to `null`. */
  resolve(o: PdfObj | undefined): PdfObj {
    let cur: PdfObj = o ?? null;
    for (let d = 0; d < MAX_DEREF_DEPTH; d += 1) {
      if (!isRef(cur)) return cur;
      cur = this.getObject(cur.n);
    }
    this.diag.warn('PDF_DEREF_DEPTH', 'pdf', 'Indirect reference chain exceeds the depth bound');
    return null;
  }

  readonly resolver = (o: PdfObj): PdfObj => this.resolve(o);

  dict(o: PdfObj | undefined): PdfDict | undefined {
    const r = this.resolve(o);
    if (isDict(r)) return r;
    if (isStream(r)) return r.dict;
    return undefined;
  }
  array(o: PdfObj | undefined): PdfObj[] | undefined {
    const r = this.resolve(o);
    return Array.isArray(r) ? r : undefined;
  }
  num(o: PdfObj | undefined): number | undefined {
    const r = this.resolve(o);
    return typeof r === 'number' && Number.isFinite(r) ? r : undefined;
  }
  name(o: PdfObj | undefined): string | undefined {
    const r = this.resolve(o);
    return isName(r) ? r.v : undefined;
  }
  str(o: PdfObj | undefined): Uint8Array | undefined {
    const r = this.resolve(o);
    return isString(r) ? r.b : undefined;
  }
  stream(o: PdfObj | undefined): PdfStream | undefined {
    const r = this.resolve(o);
    return isStream(r) ? r : undefined;
  }
  /** `dict[key]` resolved. */
  get(d: PdfDict | undefined, key: string): PdfObj {
    return d === undefined ? null : this.resolve(d.m.get(key) ?? null);
  }
  /** Numbers of an array (non-numbers skipped). */
  numbers(o: PdfObj | undefined): number[] {
    const a = this.array(o);
    if (a === undefined) return [];
    const out: number[] = [];
    for (const e of a) {
      const n = this.num(e);
      if (n !== undefined) out.push(n);
    }
    return out;
  }

  /** Fully decoded bytes of a stream (filter chain applied), cached. */
  decoded(s: PdfStream): Uint8Array {
    const hit = this.decodedCache.get(s);
    if (hit !== undefined) return hit;
    const r = decodeStream(s, this.resolver);
    for (const w of r.warnings) this.diag.warn('PDF_STREAM_DECODE', 'pdf', w);
    this.decodedCache.set(s, r.bytes);
    return r.bytes;
  }

  get objectNumbers(): number[] {
    const set = new Set<number>(this.entries.keys());
    for (const n of this.scan().keys()) set.add(n);
    return [...set].sort((a, b) => a - b);
  }

  // ------------------------------------------------------------ object loading

  getObject(num: number): PdfObj {
    const cached = this.cache.get(num);
    if (cached !== undefined) return cached;
    if (this.loading.has(num)) return null;
    this.loading.add(num);
    let obj: PdfObj = null;
    try {
      obj = this.load(num);
    } catch {
      obj = null;
    } finally {
      this.loading.delete(num);
    }
    this.cache.set(num, obj);
    return obj;
  }

  private lengthResolver = (o: PdfObj): number | undefined => {
    if (typeof o === 'number') return o;
    if (isRef(o)) {
      const v = this.getObject(o.n);
      return typeof v === 'number' ? v : undefined;
    }
    return undefined;
  };

  private readAt(num: number, offset: number): PdfObj | undefined {
    for (const base of this.header.offset === 0 ? [0] : [0, this.header.offset]) {
      const p = parseIndirectObjectAt(this.bytes, offset + base, this.lengthResolver);
      if (p !== undefined && p.num === num) return p.obj;
    }
    return undefined;
  }

  private load(num: number): PdfObj {
    const e = this.entries.get(num);
    if (e !== undefined) {
      if (e.type === 'f') return null;
      if (e.type === 'n') {
        const o = this.readAt(num, e.offset);
        if (o !== undefined) return o;
      } else {
        const o = this.loadCompressed(num, e);
        if (o !== undefined) return o;
      }
      if (!this.rebuilt) this.diag.warn('PDF_XREF_ENTRY_INVALID', 'pdf', 'A cross-reference entry does not point at its object; recovered by scanning');
    }
    const off = this.scan().get(num);
    if (off !== undefined) {
      const p = parseIndirectObjectAt(this.bytes, off, this.lengthResolver);
      if (p !== undefined && p.num === num) return p.obj;
    }
    return null;
  }

  private loadCompressed(num: number, e: { readonly stream: number; readonly index: number }): PdfObj | undefined {
    const os = this.objectStream(e.stream);
    if (os === null) return undefined;
    let slot = e.index;
    if (os.index.numbers[slot] !== num) {
      slot = os.index.numbers.indexOf(num);
      if (slot < 0) return undefined;
    }
    const off = os.index.first + (os.index.offsets[slot] as number);
    const lx = new PdfLexer(os.data, off, { refs: true });
    const o = lx.next();
    return o === undefined || isKeyword(o) ? null : o;
  }

  private objectStream(streamNum: number): { readonly data: Uint8Array; readonly index: ObjectStreamIndex } | null {
    const hit = this.objStms.get(streamNum);
    if (hit !== undefined) return hit;
    this.objStms.set(streamNum, null);
    const s = this.getObject(streamNum);
    if (!isStream(s)) return null;
    const n = this.num(s.dict.m.get('N')) ?? 0;
    const first = this.num(s.dict.m.get('First')) ?? 0;
    const data = this.decoded(s);
    const lx = new PdfLexer(data, 0, { refs: false });
    const numbers: number[] = [];
    const offsets: number[] = [];
    for (let i = 0; i < Math.min(n, 1_000_000); i += 1) {
      const a = lx.next();
      const b = lx.next();
      if (typeof a !== 'number' || typeof b !== 'number') break;
      numbers.push(a);
      offsets.push(b);
    }
    const value = { data, index: { first, numbers, offsets } };
    this.objStms.set(streamNum, value);
    return value;
  }

  // ------------------------------------------------------------ cross-reference parsing

  /** Reads the cross-reference chain starting at `startxref`; throws on structural failure (caller rebuilds). */
  loadXref(): void {
    const tail = this.bytes.subarray(Math.max(0, this.bytes.length - TAIL_WINDOW));
    const at = lastIndexOfBytes(tail, 'startxref');
    if (at < 0) throw new Error('startxref not found');
    const lx = new PdfLexer(tail, at + 9, { refs: false });
    const off = lx.next();
    if (typeof off !== 'number' || off < 0) throw new Error('invalid startxref offset');
    const entries = new Map<number, XrefEntry>();
    const visited = new Set<number>();
    const queue: number[] = [off];
    let first = true;
    while (queue.length > 0) {
      const pos = queue.shift() as number;
      if (visited.has(pos) || visited.size >= MAX_XREF_CHAIN) continue;
      visited.add(pos);
      const section = this.readXrefSection(pos);
      for (const [n, e] of section.entries) if (!entries.has(n)) entries.set(n, e);
      if (entries.size > MAX_XREF_ENTRIES) throw new Error('too many cross-reference entries');
      if (first) {
        this.trailer = section.trailer;
        first = false;
      } else {
        for (const [k, v] of section.trailer.m) if (!this.trailer.m.has(k)) this.trailer.m.set(k, v);
      }
      const xrefStm = section.trailer.m.get('XRefStm');
      if (typeof xrefStm === 'number') queue.unshift(xrefStm);
      const prev = section.trailer.m.get('Prev');
      if (typeof prev === 'number') queue.push(prev);
    }
    this.entries = entries;
    if (!isRef(this.trailer.m.get('Root'))) throw new Error('trailer has no /Root');
  }

  private readXrefSection(pos: number): { entries: Map<number, XrefEntry>; trailer: PdfDict } {
    const base = this.header.offset;
    for (const start of base === 0 ? [pos] : [pos, pos + base]) {
      if (start < 0 || start >= this.bytes.length) continue;
      const lx = new PdfLexer(this.bytes, start, { refs: false });
      lx.skipWs();
      if (indexOfBytes(this.bytes, 'xref', lx.pos, lx.pos + 4) === lx.pos) return this.readClassic(lx.pos + 4);
      const p = parseIndirectObjectAt(this.bytes, lx.pos, this.lengthResolver);
      if (p !== undefined && isStream(p.obj) && isName(p.obj.dict.m.get('Type'), 'XRef')) return this.readXrefStream(p.obj);
    }
    throw new Error(`no cross-reference section at ${pos}`);
  }

  private readClassic(from: number): { entries: Map<number, XrefEntry>; trailer: PdfDict } {
    const lx = new PdfLexer(this.bytes, from, { refs: false });
    const entries = new Map<number, XrefEntry>();
    for (;;) {
      const save = lx.pos;
      const a = lx.next();
      if (isKeyword(a, 'trailer')) break;
      if (typeof a !== 'number') {
        lx.pos = save;
        throw new Error('malformed cross-reference subsection');
      }
      const count = lx.next();
      if (typeof count !== 'number' || count < 0) throw new Error('malformed cross-reference subsection header');
      for (let i = 0; i < count; i += 1) {
        const off = lx.next();
        const gen = lx.next();
        const kind = lx.next();
        if (typeof off !== 'number' || typeof gen !== 'number' || !(isKeyword(kind, 'n') || isKeyword(kind, 'f'))) {
          throw new Error('malformed cross-reference entry');
        }
        if (!entries.has(a + i) && entries.size < MAX_XREF_ENTRIES) {
          entries.set(a + i, kind.v === 'n' ? { type: 'n', offset: off, gen } : { type: 'f' });
        }
      }
    }
    const t = new PdfLexer(this.bytes, lx.pos, { refs: true }).next();
    if (!isDict(t)) throw new Error('trailer dictionary missing');
    return { entries, trailer: t };
  }

  private readXrefStream(s: PdfStream): { entries: Map<number, XrefEntry>; trailer: PdfDict } {
    const d = s.dict;
    const w = this.numbers(d.m.get('W'));
    if (w.length < 3 || w.some((x) => x < 0 || x > 8)) throw new Error('invalid /W');
    const size = this.num(d.m.get('Size')) ?? 0;
    let index = this.numbers(d.m.get('Index'));
    if (index.length < 2) index = [0, size];
    const data = decodeStream(s, this.resolver).bytes;
    const [w0, w1, w2] = w as [number, number, number];
    const rec = w0 + w1 + w2;
    const entries = new Map<number, XrefEntry>();
    if (rec === 0) return { entries, trailer: d };
    let p = 0;
    const field = (width: number): number => {
      let v = 0;
      for (let i = 0; i < width; i += 1) v = v * 256 + (data[p + i] as number);
      p += width;
      return v;
    };
    for (let i = 0; i + 1 < index.length; i += 2) {
      const start = index[i] as number;
      const count = index[i + 1] as number;
      for (let k = 0; k < count && p + rec <= data.length; k += 1) {
        const type = w0 === 0 ? 1 : field(w0);
        const f2 = field(w1);
        const f3 = field(w2);
        if (entries.size >= MAX_XREF_ENTRIES) throw new Error('too many cross-reference entries');
        const n = start + k;
        if (type === 0) entries.set(n, { type: 'f' });
        else if (type === 1) entries.set(n, { type: 'n', offset: f2, gen: f3 });
        else if (type === 2) entries.set(n, { type: 'c', stream: f2, index: f3 });
      }
    }
    return { entries, trailer: d };
  }

  // ------------------------------------------------------------ reconstruction

  /** `objectNumber → offset` of the last `N G obj` definition found by scanning the whole file. */
  private scan(): Map<number, number> {
    if (this.scanned !== undefined) return this.scanned;
    const map = new Map<number, number>();
    this.scanned = map;
    const b = this.bytes;
    let i = 0;
    const n = b.length;
    // Find "obj" keywords and walk back over "N G ".
    while (i < n) {
      const at = indexOfBytes(b, 'obj', i);
      if (at < 0) break;
      i = at + 3;
      const before = b[at - 1];
      const after = b[at + 3];
      if (at >= 3 && b[at - 1] !== undefined && (before === 0x20 || before === 0x0a || before === 0x0d || before === 0x09 || (before !== undefined && before >= 0x30 && before <= 0x39))) {
        if (after !== undefined && after !== 0x20 && after !== 0x0a && after !== 0x0d && after !== 0x09 && after !== 0x3c && after !== 0x5b && after !== 0x28 && after !== 0x2f && after !== 0x25) continue;
        // walk back: ws, digits(gen), ws, digits(num)
        let p = at - 1;
        while (p >= 0 && isWsByte(b[p] as number)) p -= 1;
        const genEnd = p + 1;
        while (p >= 0 && isDigit(b[p] as number)) p -= 1;
        const genStart = p + 1;
        if (genStart === genEnd) continue;
        const sep = p;
        while (p >= 0 && isWsByte(b[p] as number)) p -= 1;
        if (p === sep) continue;
        const numEnd = p + 1;
        while (p >= 0 && isDigit(b[p] as number)) p -= 1;
        const numStart = p + 1;
        if (numStart === numEnd || numEnd - numStart > 10) continue;
        let num = 0;
        for (let k = numStart; k < numEnd; k += 1) num = num * 10 + ((b[k] as number) - 48);
        map.set(num, numStart);
      }
    }
    return map;
  }

  /** Rebuilds the entry table (and trailer) by scanning the file; used when cross-reference data is unusable. */
  rebuild(): void {
    this.rebuilt = true;
    this.cache.clear();
    this.objStms.clear();
    this.scanned = undefined;
    const scanned = this.scan();
    this.entries = new Map();
    for (const [n, off] of scanned) this.entries.set(n, { type: 'n', offset: off, gen: 0 });
    // Trailer dictionaries and xref-stream dictionaries (later wins).
    const trailer = new Map<string, PdfObj>();
    let pos = 0;
    for (;;) {
      const at = indexOfBytes(this.bytes, 'trailer', pos);
      if (at < 0) break;
      pos = at + 7;
      const t = new PdfLexer(this.bytes, pos, { refs: true }).next();
      if (isDict(t)) for (const [k, v] of t.m) trailer.set(k, v);
    }
    const objStms: number[] = [];
    let catalog: number | undefined;
    for (const n of [...scanned.keys()].sort((a, b) => a - b)) {
      const o = this.getObject(n);
      const d = isStream(o) ? o.dict : isDict(o) ? o : undefined;
      if (d === undefined) continue;
      const type = d.m.get('Type');
      if (isName(type, 'XRef')) for (const k of ['Root', 'Info', 'Encrypt', 'ID']) { const v = d.m.get(k); if (v !== undefined) trailer.set(k, v); }
      else if (isName(type, 'ObjStm')) objStms.push(n);
      else if (isName(type, 'Catalog')) catalog = n;
    }
    for (const sn of objStms) {
      const os = this.objectStream(sn);
      if (os === null) continue;
      os.index.numbers.forEach((num, idx) => {
        const existing = this.entries.get(num);
        if (existing === undefined) this.entries.set(num, { type: 'c', stream: sn, index: idx });
      });
      if (catalog === undefined) {
        for (const num of os.index.numbers) {
          const o = this.getObject(num);
          if (isDict(o) && isName(o.m.get('Type'), 'Catalog')) catalog = num;
        }
      }
    }
    if (!trailer.has('Root') && catalog !== undefined) trailer.set('Root', { t: 'ref', n: catalog, g: 0 });
    this.trailer = { t: 'dict', m: trailer };
  }
}

const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isWsByte = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0;

/**
 * Opens a PDF: reads the cross-reference chain and falls back to reconstruction (with a warning diagnostic) when the
 * chain is damaged or its `/Root` cannot be resolved to a catalog.
 */
export function openPdf(bytes: Uint8Array, header: PdfHeader, diag: DiagnosticCollector): PdfReader {
  const reader = new PdfReader(bytes, header, diag);
  let ok = false;
  try {
    reader.loadXref();
    ok = reader.dict(reader.trailer.m.get('Root')) !== undefined;
  } catch (e) {
    diag.warn('PDF_XREF_DAMAGED', 'pdf', `Cross-reference data unusable (${e instanceof Error ? e.message : 'error'}); rebuilding by scanning objects`);
  }
  if (!ok) {
    reader.rebuild();
    diag.warn('PDF_XREF_REBUILT', 'pdf', 'Cross-reference table rebuilt by scanning for indirect objects');
  }
  return reader;
}
