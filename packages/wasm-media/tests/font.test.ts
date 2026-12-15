import { existsSync, readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  getLoadedWasmMedia,
  loadWasmMedia,
  loadWasmMediaSync,
  WasmMediaError,
  type WasmMediaModule,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// Helpers: tiny CFF builder, SFNT reader
// ---------------------------------------------------------------------------

const concat = (...parts: readonly (readonly number[] | Uint8Array)[]): Uint8Array => {
  const out: number[] = [];
  for (const p of parts) out.push(...p);
  return Uint8Array.from(out);
};

/** CFF INDEX with offSize 1 (test items are tiny). */
function cffIndex(items: readonly (readonly number[])[]): number[] {
  if (items.length === 0) return [0, 0];
  const out = [items.length >> 8, items.length & 255, 1, 1];
  let off = 1;
  for (const it of items) {
    off += it.length;
    out.push(off);
  }
  for (const it of items) out.push(...it);
  return out;
}

const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const int5 = (v: number): number[] => [29, (v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const small = (v: number): number[] => [v + 139];

/** `.notdef`, `A`, custom string "foo" (SID 391), `B` — format-1 charset. */
function tinyCff(opts: { cid?: boolean; fontMatrix?: boolean } = {}): Uint8Array {
  const header = [1, 0, 4, 1];
  const names = cffIndex([ascii('ABCDEF+Test-Bold')]);
  const strings = cffIndex([ascii('foo')]);
  const gsubrs = cffIndex([]);
  const charstrings = cffIndex([[14], [14], [14], [14]]);
  const charset = [1, 0, 34, 0, 1, 135, 0, 0, 35, 0];
  const top = (csOff: number, charsetOff: number): number[] => {
    const d: number[] = [];
    for (const v of [-50, -200, 1000, 900]) d.push(...(v < -107 ? [28, (v >> 8) & 255, v & 255] : v > 107 ? [28, v >> 8, v & 255] : small(v)));
    d.push(5, ...int5(charsetOff), 15, ...int5(csOff), 17);
    if (opts.fontMatrix) {
      const real = [30, 0xa0, 0x00, 0x5f]; // 0.0005
      d.push(...real, ...small(0), ...small(0), ...real, ...small(0), ...small(0), 12, 7);
    }
    if (opts.cid) d.push(...int5(391), ...int5(392), ...small(0), 12, 30);
    return d;
  };
  const topLen = cffIndex([top(0, 0)]).length;
  const csOff = header.length + names.length + topLen + strings.length + gsubrs.length;
  const charsetOff = csOff + charstrings.length;
  return concat(header, names, cffIndex([top(csOff, charsetOff)]), strings, gsubrs, charstrings, charset);
}

interface Sfnt {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly tags: readonly string[];
  table(tag: string): DataView;
}

function readSfnt(bytes: Uint8Array): Sfnt {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = view.getUint16(4);
  const tags: string[] = [];
  const recs = new Map<string, { off: number; len: number; sum: number }>();
  for (let i = 0; i < n; i++) {
    const r = 12 + 16 * i;
    const tag = String.fromCharCode(...bytes.subarray(r, r + 4));
    tags.push(tag);
    recs.set(tag, { off: view.getUint32(r + 8), len: view.getUint32(r + 12), sum: view.getUint32(r + 4) });
  }
  return {
    bytes,
    view,
    tags,
    table(tag) {
      const r = recs.get(tag);
      if (!r) throw new Error(`missing table ${tag}`);
      return new DataView(bytes.buffer, bytes.byteOffset + r.off, r.len);
    },
  };
}

function checksum(bytes: Uint8Array): number {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0;
  for (let i = 0; i + 4 <= bytes.length; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  return sum;
}

/** Resolve a codepoint through the `cmap` subtable for platform 3 / `encoding`. */
function cmapLookup(cmap: DataView, encoding: number, cp: number): number {
  const n = cmap.getUint16(2);
  for (let i = 0; i < n; i++) {
    if (cmap.getUint16(4 + 8 * i) !== 3 || cmap.getUint16(6 + 8 * i) !== encoding) continue;
    const t = cmap.getUint32(8 + 8 * i);
    const format = cmap.getUint16(t);
    if (format === 4) {
      const segX2 = cmap.getUint16(t + 6);
      const end = t + 14;
      const start = end + segX2 + 2;
      const delta = start + segX2;
      const range = delta + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        if (cp <= cmap.getUint16(end + 2 * s)) {
          if (cp < cmap.getUint16(start + 2 * s)) return 0;
          expect(cmap.getUint16(range + 2 * s)).toBe(0);
          return (cp + cmap.getUint16(delta + 2 * s)) & 0xffff;
        }
      }
      return 0;
    }
    if (format === 12) {
      const groups = cmap.getUint32(t + 12);
      for (let g = 0; g < groups; g++) {
        const o = t + 16 + 12 * g;
        if (cp >= cmap.getUint32(o) && cp <= cmap.getUint32(o + 4)) return cmap.getUint32(o + 8) + (cp - cmap.getUint32(o));
      }
      return 0;
    }
  }
  return -1;
}

const utf16be = (dv: DataView, off: number, len: number): string => {
  let s = '';
  for (let i = 0; i < len; i += 2) s += String.fromCharCode(dv.getUint16(off + i));
  return s;
};

function nameRecord(name: DataView, id: number): string {
  const count = name.getUint16(2);
  const storage = name.getUint16(4);
  for (let i = 0; i < count; i++) {
    const r = 6 + 12 * i;
    if (name.getUint16(r + 6) === id) return utf16be(name, storage + name.getUint16(r + 10), name.getUint16(r + 8));
  }
  throw new Error(`no name ${id}`);
}

// ---------------------------------------------------------------------------
// Loader: sync first (fresh module state in this test file), then async
// ---------------------------------------------------------------------------

describe('wasm-media loading', () => {
  it('has nothing loaded until asked, then caches sync and async loads as one instance', async () => {
    expect(getLoadedWasmMedia()).toBeUndefined();
    const sync = loadWasmMediaSync();
    expect(sync).toBeDefined();
    expect(getLoadedWasmMedia()).toBe(sync);
    expect(loadWasmMediaSync()).toBe(sync);
    expect(await loadWasmMedia()).toBe(sync);
  });
});

describe('wasm-media fonts', () => {
  let wasm: WasmMediaModule;
  beforeAll(() => {
    const m = loadWasmMediaSync();
    if (!m) throw new Error('wasm not loadable; run build:wasm');
    wasm = m;
  });

  describe('extractCffCharset', () => {
    it('decodes glyph names through the String INDEX and format-1 charset', () => {
      expect(wasm.extractCffCharset(tinyCff())).toEqual({
        isCid: false,
        numGlyphs: 4,
        glyphs: ['.notdef', 'A', 'foo', 'B'],
      });
    });

    it('reports CIDs for ROS (CID-keyed) fonts', () => {
      expect(wasm.extractCffCharset(tinyCff({ cid: true }))).toEqual({
        isCid: true,
        numGlyphs: 4,
        glyphs: ['cid:0', 'cid:34', 'cid:391', 'cid:35'],
      });
    });

    it('rejects corrupt CFF', () => {
      expect(() => wasm.extractCffCharset(Uint8Array.of(1, 2, 3, 4, 5, 6))).toThrow(WasmMediaError);
      const cff = tinyCff();
      for (let n = 1; n < cff.length; n += 3) {
        try {
          wasm.extractCffCharset(cff.subarray(0, n));
        } catch (e) {
          expect(e).toBeInstanceOf(WasmMediaError);
        }
      }
    });
  });

  describe('wrapCffToOtf', () => {
    const mappings: [number, number][] = [
      [0x41, 1],
      [0x42, 3],
      [0x20ac, 2],
      [0x1f600, 2],
      [0x41, 2], // duplicate: first wins
      [0x43, 99], // gid out of range: dropped
    ];

    it('synthesises a structurally valid OTTO with every required table', () => {
      const cff = tinyCff();
      const otf = wasm.wrapCffToOtf({ cffBytes: cff, mappings, widths: [250, 500, 700], bold: true });
      expect(String.fromCharCode(...otf.subarray(0, 4))).toBe('OTTO');
      expect(otf.length % 4).toBe(0);
      expect(checksum(otf)).toBe(0xb1b0afba);

      const f = readSfnt(otf);
      expect(f.tags).toEqual(['CFF ', 'OS/2', 'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'post']);
      expect(f.view.getUint16(6)).toBe(128);
      expect(f.view.getUint16(8)).toBe(3);
      expect(f.view.getUint16(10)).toBe(16);
      const cffTable = f.table('CFF ');
      expect(new Uint8Array(cffTable.buffer, cffTable.byteOffset, cffTable.byteLength)).toEqual(cff);

      const head = f.table('head');
      expect(head.byteLength).toBe(54);
      expect(head.getUint32(12)).toBe(0x5f0f3cf5);
      expect(head.getUint16(18)).toBe(1000);
      expect([head.getInt16(36), head.getInt16(38), head.getInt16(40), head.getInt16(42)]).toEqual([-50, -200, 1000, 900]);
      expect(head.getUint16(44)).toBe(1); // macStyle bold
      expect(head.getInt16(50)).toBe(0); // indexToLocFormat

      const os2 = f.table('OS/2');
      expect(os2.byteLength).toBe(96);
      expect(os2.getUint16(0)).toBe(4);
      expect(os2.getUint16(4)).toBe(700);
      expect(os2.getUint16(62)).toBe(0x0020 | 0x0080); // bold + USE_TYPO_METRICS
      expect(os2.getUint16(64)).toBe(0x41);
      expect(os2.getUint16(66)).toBe(0x20ac); // last BMP codepoint
      expect(os2.getInt16(68)).toBe(800);
      expect(os2.getInt16(70)).toBe(-200);
      expect(os2.getUint16(74)).toBe(900); // winAscent = max(800, ymax 900)
      expect(os2.getUint16(76)).toBe(200); // winDescent = max(200, 200)

      const hhea = f.table('hhea');
      expect(hhea.byteLength).toBe(36);
      expect(hhea.getUint16(34)).toBe(4);
      expect(hhea.getUint16(10)).toBe(700); // advanceWidthMax
      const hmtx = f.table('hmtx');
      expect(hmtx.byteLength).toBe(16);
      // gid 0..2 from widths; gid 3 gets the mean of non-zero widths ((250+500+700)/3 = 483).
      expect([0, 1, 2, 3].map((g) => hmtx.getUint16(g * 4))).toEqual([250, 500, 700, 483]);

      const maxp = f.table('maxp');
      expect([maxp.getUint32(0), maxp.getUint16(4)]).toEqual([0x00005000, 4]);

      const post = f.table('post');
      expect(post.byteLength).toBe(32);
      expect(post.getUint32(0)).toBe(0x00030000);

      const name = f.table('name');
      expect(nameRecord(name, 6)).toBe('ABCDEF+Test-Bold');
      expect(nameRecord(name, 1)).toBe('Test');
      expect(nameRecord(name, 2)).toBe('Bold');
    });

    it('builds a cmap whose Format 4 sentinel is OTS-safe and resolves codepoints', () => {
      const f = readSfnt(wasm.wrapCffToOtf({ cffBytes: tinyCff(), mappings }));
      const cmap = f.table('cmap');
      expect(cmap.getUint16(2)).toBe(2); // (3,1) + (3,10) because of U+1F600
      expect(cmapLookup(cmap, 1, 0x41)).toBe(1);
      expect(cmapLookup(cmap, 1, 0x42)).toBe(3);
      expect(cmapLookup(cmap, 1, 0x20ac)).toBe(2);
      expect(cmapLookup(cmap, 1, 0x43)).toBe(0);
      expect(cmapLookup(cmap, 1, 0xffff)).toBe(0);
      expect(cmapLookup(cmap, 10, 0x1f600)).toBe(2);
      expect(cmapLookup(cmap, 10, 0x41)).toBe(1);

      const off4 = cmap.getUint32(8);
      const segX2 = cmap.getUint16(off4 + 6);
      expect(cmap.getUint16(off4 + 14 + segX2 - 2)).toBe(0xffff); // final endCode
      expect(cmap.getUint16(off4 + 16 + 2 * segX2 + segX2 - 2)).toBe(1); // sentinel idDelta
      expect(cmap.getUint16(off4 + 2)).toBe(16 + 4 * segX2); // length covers exactly the subtable
    });

    it('omits the (3,10) subtable for BMP-only fonts and coalesces runs', () => {
      const f = readSfnt(wasm.wrapCffToOtf({ cffBytes: tinyCff(), mappings: [[0x41, 1], [0x42, 2], [0x43, 3]] }));
      const cmap = f.table('cmap');
      expect(cmap.getUint16(2)).toBe(1);
      expect(cmap.getUint16(cmap.getUint32(8) + 6)).toBe(4); // one run + sentinel = 2 segments
    });

    it('derives unitsPerEm from the CFF FontMatrix', () => {
      const f = readSfnt(wasm.wrapCffToOtf({ cffBytes: tinyCff({ fontMatrix: true }), mappings, widths: [500] }));
      expect(f.table('head').getUint16(18)).toBe(2000);
      expect(f.table('hmtx').getUint16(0)).toBe(1000); // 500/1000 em scaled to 2000 upem
      expect(f.table('hhea').getInt16(4)).toBe(1600);
    });

    it('applies italic/regular flags and custom metrics', () => {
      const f = readSfnt(wasm.wrapCffToOtf({ cffBytes: tinyCff(), mappings, italic: true, ascender: 900, descender: -300 }));
      expect(f.table('OS/2').getUint16(62)).toBe(0x0001 | 0x0080);
      expect(f.table('head').getUint16(44)).toBe(2);
      expect(f.table('hhea').getInt16(4)).toBe(900);
      expect(f.table('hhea').getInt16(6)).toBe(-300);
      expect(f.table('post').getInt32(4)).toBe(-12 * 65536);
      const regular = readSfnt(wasm.wrapCffToOtf({ cffBytes: tinyCff(), mappings }));
      expect(regular.table('OS/2').getUint16(62)).toBe(0x0040 | 0x0080);
      expect(regular.table('OS/2').getUint16(4)).toBe(400);
    });

    it('classifies failures', () => {
      expect(() => wasm.wrapCffToOtf({ cffBytes: Uint8Array.of(1, 0, 4, 1, 9, 9, 9), mappings: [] })).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_OR_CORRUPT' }),
      );
      expect(() => wasm.wrapCffToOtf({ cffBytes: new Uint8Array(4 * 1024 * 1024 + 1), mappings: [] })).toThrowError(
        expect.objectContaining({ code: 'LIMIT_EXCEEDED' }),
      );
    });

    it('synthesises a blank /space glyph when spaceWidth is given and U+0020 is unmapped', () => {
      const cff = tinyCff({ fontMatrix: true }); // FontMatrix 0.0005 -> unitsPerEm 2000
      const otf = wasm.wrapCffToOtf({
        cffBytes: cff,
        mappings: [[0x41, 1]],
        widths: [500, 600],
        spaceWidth: 525,
      });
      expect(checksum(otf)).toBe(0xb1b0afba);
      const f = readSfnt(otf);
      // Orig had 4 glyphs; synthetic /space is appended at GID 4.
      expect(f.table('maxp').getUint16(4)).toBe(5);
      expect(f.table('hhea').getUint16(34)).toBe(5);
      expect(f.table('hmtx').getUint16(4 * 4)).toBe(1050); // 525/1000 em at 2000 upem
      expect(cmapLookup(f.table('cmap'), 1, 0x20)).toBe(4);
      expect(f.table('OS/2').getUint16(64)).toBe(0x20);
      const cffTable = f.table('CFF ');
      const cs = wasm.extractCffCharset(new Uint8Array(cffTable.buffer, cffTable.byteOffset, cffTable.byteLength));
      expect(cs.glyphs).toEqual(['.notdef', 'A', 'foo', 'B', 'space']);

      // Skips synthesis when U+0020 is already mapped.
      const alreadyMapped = readSfnt(
        wasm.wrapCffToOtf({
          cffBytes: cff,
          mappings: [
            [0x20, 1],
            [0x41, 1],
          ],
          spaceWidth: 525,
        }),
      );
      expect(alreadyMapped.table('maxp').getUint16(4)).toBe(4);
      expect(cmapLookup(alreadyMapped.table('cmap'), 1, 0x20)).toBe(1);
    });
  });

  describe('unwrapEotToTtf', () => {
    const sfnt = Uint8Array.of(0, 1, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8);

    function eot(opts: { version?: number; flags?: number; xor?: boolean; data?: Uint8Array } = {}): Uint8Array {
      const version = opts.version ?? 0x00020001;
      const data = opts.data ?? sfnt;
      const head = new Uint8Array(82);
      const v = new DataView(head.buffer);
      v.setUint32(4, data.length, true);
      v.setUint32(8, version, true);
      v.setUint32(12, opts.flags ?? 0, true);
      v.setUint16(34, 0x504c, true);
      const name = (s: string): number[] => {
        const bytes = [...s].flatMap((c) => [c.charCodeAt(0), 0]);
        return [bytes.length & 255, bytes.length >> 8, ...bytes];
      };
      const tail: number[] = [...name('Fam')];
      for (const n of ['Regular', 'Version 1', 'Fam Regular']) tail.push(0, 0, ...name(n)); // Padding + name
      if (version >= 0x00020001) tail.push(0, 0, 0, 0); // Padding5 + empty RootString
      if (version >= 0x00020002) tail.push(...new Array<number>(20).fill(0)); // RootStringCheckSum, EUDCCodePage, Padding6, SignatureSize, EUDCFlags, EUDCFontSize
      const payload = opts.xor ? data.map((b) => b ^ 0x50) : data;
      const out = concat(head, tail, payload);
      new DataView(out.buffer).setUint32(0, out.length, true);
      return out;
    }

    it('passes SFNT through unchanged', () => {
      for (const magic of [[0, 1, 0, 0], ascii('OTTO'), ascii('true'), ascii('typ1')]) {
        const b = concat(magic, [1, 2, 3, 4]);
        expect(wasm.unwrapEotToTtf(b)).toEqual(b);
      }
    });

    it('extracts the FontData of EOT v1.0, v2.1 and v2.2', () => {
      for (const version of [0x00010000, 0x00020001, 0x00020002]) {
        expect(wasm.unwrapEotToTtf(eot({ version }))).toEqual(sfnt);
      }
    });

    it('de-obfuscates XOR-encrypted EOT payloads', () => {
      expect(wasm.unwrapEotToTtf(eot({ flags: 0x10000000, xor: true }))).toEqual(sfnt);
    });

    it('rejects MTX-compressed EOT and non-fonts', () => {
      expect(() => wasm.unwrapEotToTtf(eot({ flags: 0x4 }))).toThrowError(
        expect.objectContaining({ code: 'UNSUPPORTED_OR_CORRUPT' }),
      );
      expect(() => wasm.unwrapEotToTtf(Uint8Array.of(1, 2, 3, 4, 5))).toThrow(WasmMediaError);
      expect(() => wasm.unwrapEotToTtf(eot({ data: Uint8Array.of(9, 9, 9, 9, 9) }))).toThrow(WasmMediaError);
    });
  });
});

// ---------------------------------------------------------------------------
// Real-world smoke: Type1C from irs-form-w9.pdf (OKAJSW+HelveticaNeueLTStd-Roman)
// ---------------------------------------------------------------------------

const w9Path = fileURLToPath(new URL('../../../apps/viewer/public/test-documents/irs-form-w9.pdf', import.meta.url));

/** Inflate every `/Subtype /Type1C` stream object in a PDF (stream objects are never nested). */
function type1cStreams(pdf: Buffer): Uint8Array[] {
  const text = pdf.toString('latin1');
  const out: Uint8Array[] = [];
  for (const m of text.matchAll(/\d+ 0 obj\s*<<([^>]*\/Subtype\s*\/Type1C[^>]*)>>\s*stream\r?\n/g)) {
    const start = m.index + m[0].length;
    const end = text.indexOf('endstream', start);
    const raw = pdf.subarray(start, end);
    out.push(new Uint8Array(/\/FlateDecode/.test(m[1] ?? '') ? inflateSync(raw) : raw));
  }
  return out;
}

const W9_SUBSET_GLYPHS =
  'space dollar percent parenleft parenright asterisk comma hyphen period slash zero one two three four five six seven eight nine colon semicolon equal A B C D E F G H I J K L M N O P R S T U V W X Y Z a b c d e f g h i j k l m n o p q r s t u v w x y z quoteright quotedblleft quotedblright bullet endash emdash'.split(
    ' ',
  );

describe.skipIf(!existsSync(w9Path))('real CFF from irs-form-w9.pdf', () => {
  it('decodes real glyph names and wraps them into a consistent OTTO', () => {
    const wasm = loadWasmMediaSync();
    if (!wasm) throw new Error('wasm not loadable; run build:wasm');
    const streams = type1cStreams(readFileSync(w9Path));
    expect(streams.length).toBeGreaterThan(0);

    const helvetica = streams.find((s) => new TextDecoder('latin1').decode(s.subarray(0, 64)).includes('HelveticaNeueLTStd-Roman'));
    expect(helvetica).toBeDefined();
    const cff = helvetica as Uint8Array;

    const charset = wasm.extractCffCharset(cff);
    expect(charset.isCid).toBe(false);
    expect(charset.glyphs[0]).toBe('.notdef');
    expect(charset.glyphs).toHaveLength(charset.numGlyphs);
    for (const g of ['A', 'B', 'W', 'nine', 'space', 'quotedblleft', 'emdash']) expect(charset.glyphs).toContain(g);
    // The FontDescriptor /CharSet lists exactly the subset's glyphs.
    expect([...charset.glyphs].filter((g) => g !== '.notdef').sort()).toEqual([...W9_SUBSET_GLYPHS].sort());

    // Map glyph name → code point for the glyphs we can name unambiguously.
    const cps: Record<string, number> = { space: 0x20, nine: 0x39, quoteright: 0x2019, quotedblleft: 0x201c, quotedblright: 0x201d, emdash: 0x2014, endash: 0x2013, bullet: 0x2022 };
    const mappings: [number, number][] = [];
    charset.glyphs.forEach((name, gid) => {
      if (gid === 0) return;
      const cp = name.length === 1 ? name.charCodeAt(0) : cps[name];
      if (cp !== undefined) mappings.push([cp, gid]);
    });
    const widths = charset.glyphs.map(() => 556);

    const otf = wasm.wrapCffToOtf({ cffBytes: cff, mappings, widths, ascender: 952, descender: -214 });
    expect(String.fromCharCode(...otf.subarray(0, 4))).toBe('OTTO');
    expect(checksum(otf)).toBe(0xb1b0afba);
    const f = readSfnt(otf);
    expect(f.tags).toEqual(['CFF ', 'OS/2', 'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'post']);
    expect(f.table('maxp').getUint16(4)).toBe(charset.numGlyphs);
    expect(f.table('hmtx').byteLength).toBe(charset.numGlyphs * 4);
    const cmap = f.table('cmap');
    for (const [cp, gid] of mappings) expect(cmapLookup(cmap, 1, cp)).toBe(gid);
    expect(cmapLookup(cmap, 1, 0x57)).toBe(charset.glyphs.indexOf('W'));
    expect(nameRecord(f.table('name'), 6)).toContain('HelveticaNeueLTStd-Roman');
  });
});
