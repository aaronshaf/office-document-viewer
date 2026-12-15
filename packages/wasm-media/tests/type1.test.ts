import { existsSync, readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import { loadWasmMediaSync, type WasmMediaModule } from '../src/index.js';

// ---------------------------------------------------------------------------
// Helpers: SFNT reader, synthetic Type 1 builder, PDF /FontFile extraction
// ---------------------------------------------------------------------------

function readSfnt(bytes: Uint8Array): { tags: string[]; table: (tag: string) => DataView } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = view.getUint16(4);
  const recs = new Map<string, { off: number; len: number }>();
  for (let i = 0; i < n; i++) {
    const r = 12 + 16 * i;
    recs.set(String.fromCharCode(...bytes.subarray(r, r + 4)), { off: view.getUint32(r + 8), len: view.getUint32(r + 12) });
  }
  return {
    tags: [...recs.keys()],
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

/** Resolve a BMP codepoint through the (3,1) Format 4 `cmap` subtable. */
function cmapLookup(cmap: DataView, cp: number): number {
  const t = cmap.getUint32(8);
  expect(cmap.getUint16(t)).toBe(4);
  const segX2 = cmap.getUint16(t + 6);
  const end = t + 14;
  const start = end + segX2 + 2;
  const delta = start + segX2;
  for (let s = 0; s < segX2 / 2; s++) {
    if (cp <= cmap.getUint16(end + 2 * s)) {
      return cp < cmap.getUint16(start + 2 * s) ? 0 : (cp + cmap.getUint16(delta + 2 * s)) & 0xffff;
    }
  }
  return 0;
}

const latin1 = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

/** Type 1 charstring numbers. */
const num = (n: number): number[] => {
  if (n >= -107 && n <= 107) return [n + 139];
  if (n >= 108 && n <= 1131) return [247 + ((n - 108) >> 8), (n - 108) & 255];
  if (n <= -108 && n >= -1131) return [251 + ((-n - 108) >> 8), (-n - 108) & 255];
  return [255, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
};
const HSBW = [13];
const ENDCHAR = [14];
const RMOVETO = [21];
const HLINETO = [6];
const VLINETO = [7];
const CLOSEPATH = [9];

function encrypt(plain: readonly number[], key: number, iv: readonly number[]): number[] {
  let r = key;
  return [...iv, ...plain].map((p) => {
    const c = p ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
    return c;
  });
}

interface SyntheticOptions {
  readonly hex?: boolean;
  readonly pfb?: boolean;
  readonly matrix?: string;
}

/** A 3-glyph Type 1 font: `.notdef`, `A` (a box, width 600) and `Aacute` (a `seac`). */
function syntheticType1(opts: SyntheticOptions = {}): Uint8Array {
  const box = [...num(50), ...num(600), ...HSBW, ...num(100), ...num(0), ...RMOVETO, ...num(400), ...HLINETO, ...num(700), ...VLINETO, ...num(-400), ...HLINETO, ...CLOSEPATH, ...ENDCHAR];
  const glyphs: [string, number[]][] = [
    ['.notdef', [...num(0), ...num(500), ...HSBW, ...ENDCHAR]],
    ['A', box],
    ['acute', [...num(0), ...num(300), ...HSBW, ...num(100), ...num(500), ...RMOVETO, ...num(100), ...HLINETO, ...num(100), ...VLINETO, ...num(-100), ...HLINETO, ...CLOSEPATH, ...ENDCHAR]],
    ['Aacute', [...num(50), ...num(600), ...HSBW, ...num(0), ...num(150), ...num(200), ...num(65), ...num(194), 12, 6]],
  ];
  const priv: number[] = latin1(
    `dup /Private 8 dict dup begin\n/RD {string currentfile exch readstring pop} executeonly def\n/ND {noaccess def} executeonly def\n/NP {noaccess put} executeonly def\n/lenIV 4 def\n/Subrs 1 array\n`,
  );
  const sub = encrypt([11], 4330, [1, 2, 3, 4]);
  priv.push(...latin1(`dup 0 ${sub.length} RD `), ...sub, ...latin1(' NP\nND\n'));
  priv.push(...latin1(`2 index /CharStrings ${glyphs.length} dict dup begin\n`));
  for (const [name, code] of glyphs) {
    const enc = encrypt(code, 4330, [9, 9, 9, 9]);
    priv.push(...latin1(`/${name} ${enc.length} RD `), ...enc, ...latin1(' ND\n'));
  }
  priv.push(...latin1('end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n'));
  const clear = latin1(
    `%!PS-AdobeFont-1.0: Synthetic 1.0\n12 dict begin\n/FontName /QWERTY+Synthetic-Bold def\n/FontMatrix ${opts.matrix ?? '[0.001 0 0 0.001 0 0]'} readonly def\n/FontBBox {0 0 700 800} readonly def\n/Encoding StandardEncoding def\ncurrentdict end\ncurrentfile eexec\n`,
  );
  const cipher = encrypt(priv, 55665, [0, 0, 0, 0]);
  const trailer = latin1(`${'0'.repeat(64)}\n`.repeat(8) + 'cleartomark\n');
  if (opts.pfb) {
    const seg = (kind: number, d: readonly number[]): number[] => [0x80, kind, d.length & 255, (d.length >> 8) & 255, (d.length >> 16) & 255, d.length >>> 24, ...d];
    return Uint8Array.from([...seg(1, clear), ...seg(2, cipher), ...seg(1, trailer), 0x80, 3]);
  }
  if (opts.hex) {
    const hex = cipher.map((b) => b.toString(16).padStart(2, '0')).join('').replace(/(.{64})/g, '$1\n');
    return Uint8Array.from([...clear, ...latin1(hex), ...latin1('\n'), ...trailer]);
  }
  return Uint8Array.from([...clear, ...cipher, ...trailer]);
}

interface PdfFontFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly length1: number;
  readonly length2: number;
}

/** Inflate every `/FontFile` (Type 1) stream referenced from a FontDescriptor in a PDF. */
function fontFileStreams(pdf: Buffer): PdfFontFile[] {
  const text = pdf.toString('latin1');
  const heads = new Map<number, string>();
  const streams = new Map<number, [number, number]>();
  for (const m of text.matchAll(/(?<![0-9])(\d+) 0 obj\b/g)) {
    const id = Number(m[1]);
    const from = m.index + m[0].length;
    const s = text.indexOf('stream', from);
    const e = text.indexOf('endobj', from);
    if (s !== -1 && (e === -1 || s < e)) {
      const start = text[s + 6] === '\r' ? s + 8 : s + 7;
      heads.set(id, text.slice(from, s));
      streams.set(id, [start, text.indexOf('endstream', start)]);
    } else {
      heads.set(id, text.slice(from, e));
    }
  }
  const out: PdfFontFile[] = [];
  for (const body of heads.values()) {
    const ref = /\/FontFile\s+(\d+) 0 R/.exec(body);
    if (!ref) continue;
    const id = Number(ref[1]);
    const range = streams.get(id);
    const head = heads.get(id) ?? '';
    if (!range) continue;
    const raw = pdf.subarray(range[0], range[1]);
    out.push({
      name: /\/FontName\s*\/([^\s/>]+)/.exec(body)?.[1] ?? '?',
      bytes: new Uint8Array(/\/FlateDecode/.test(head) ? inflateSync(raw) : raw),
      length1: Number(/\/Length1\s+(\d+)/.exec(head)?.[1] ?? 0),
      length2: Number(/\/Length2\s+(\d+)/.exec(head)?.[1] ?? 0),
    });
  }
  return out;
}

const docs = (name: string): string => fileURLToPath(new URL(`../../../apps/viewer/public/test-documents/${name}`, import.meta.url));
const arxivPath = docs('arxiv-2411-12035-dns-parsing.pdf');
const tracemonkeyPath = docs('pdfjs-tracemonkey.pdf');

const OTTO_TABLES = ['CFF ', 'OS/2', 'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'post'];

/** Map the glyphs we can name unambiguously to Unicode. */
const AGL: Record<string, number> = { space: 0x20, hyphen: 0x2d, period: 0x2e, comma: 0x2c, zero: 0x30, one: 0x31, quoteright: 0x2019, fi: 0xfb01 };
const unicodeOf = (name: string): number | undefined => (name.length === 1 ? name.charCodeAt(0) : AGL[name]);

function mappingsFor(glyphs: readonly string[]): [number, number][] {
  const out: [number, number][] = [];
  glyphs.forEach((g, gid) => {
    const cp = gid === 0 ? undefined : unicodeOf(g);
    if (cp !== undefined) out.push([cp, gid]);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Synthetic fonts
// ---------------------------------------------------------------------------

describe('wasm-media Type 1 → OTTO (synthetic)', () => {
  let wasm: WasmMediaModule;
  beforeAll(() => {
    const m = loadWasmMediaSync();
    if (!m) throw new Error('wasm not loadable; run build:wasm');
    wasm = m;
  });

  it('extracts the glyph table, StandardEncoding and widths', () => {
    expect(wasm.extractType1Info(syntheticType1())).toEqual({
      fontName: 'QWERTY+Synthetic-Bold',
      numGlyphs: 4,
      glyphs: ['.notdef', 'A', 'acute', 'Aacute'],
      encoding: { 65: 'A', 194: 'acute' },
      widths1000: [500, 600, 300, 600],
    });
  });

  it('treats raw binary, ASCII-hex eexec and PFB framing identically', () => {
    const bin = wasm.wrapType1ToOtf(syntheticType1(), [[65, 1]], []);
    expect(bin).not.toBeNull();
    expect(wasm.wrapType1ToOtf(syntheticType1({ hex: true }), [[65, 1]], [])).toEqual(bin);
    expect(wasm.wrapType1ToOtf(syntheticType1({ pfb: true }), [[65, 1]], [])).toEqual(bin);
    expect(wasm.extractType1Info(syntheticType1({ hex: true }))).toEqual(wasm.extractType1Info(syntheticType1()));
    expect(wasm.extractType1Info(syntheticType1({ pfb: true }))).toEqual(wasm.extractType1Info(syntheticType1()));
  });

  it('wraps into a 9-table OTTO with cmap, widths from the font and caller overrides', () => {
    const otf = wasm.wrapType1ToOtf(syntheticType1(), [[65, 1], [0xc1, 3]], [0, 0, 0, 650], { bold: true, ascender: 900, descender: -250 });
    expect(otf).not.toBeNull();
    const bytes = otf as Uint8Array;
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe('OTTO');
    expect(checksum(bytes)).toBe(0xb1b0afba);
    const f = readSfnt(bytes);
    expect(f.tags).toEqual(OTTO_TABLES);
    expect(f.table('maxp').getUint16(4)).toBe(4);
    const cmap = f.table('cmap');
    expect(cmapLookup(cmap, 65)).toBe(1);
    expect(cmapLookup(cmap, 0xc1)).toBe(3);
    expect(cmapLookup(cmap, 66)).toBe(0);
    const hmtx = f.table('hmtx');
    expect([0, 1, 2, 3].map((g) => hmtx.getUint16(g * 4))).toEqual([500, 600, 300, 650]);
    expect(f.table('head').getUint16(18)).toBe(1000);
    expect(f.table('OS/2').getUint16(4)).toBe(700);
  });

  it('honours the FontMatrix: pure scales set unitsPerEm, skews are baked into the outlines', () => {
    const lato = wasm.wrapType1ToOtf(syntheticType1({ matrix: '[0.0005 0 0 0.0005 0 0]' }), [[65, 1]], []);
    const head = readSfnt(lato as Uint8Array).table('head');
    expect(head.getUint16(18)).toBe(2000);
    // glyph `A` is 600 glyph units wide = 300/1000 em = 600 units at 2000/em
    expect(readSfnt(lato as Uint8Array).table('hmtx').getUint16(4)).toBe(600);
    expect(wasm.extractType1Info(syntheticType1({ matrix: '[0.0005 0 0 0.0005 0 0]' }))?.widths1000).toEqual([250, 300, 150, 300]);

    const slanted = wasm.wrapType1ToOtf(syntheticType1({ matrix: '[0.001 0 0.000167 0.001 0 0]' }), [[65, 1]], []);
    expect(readSfnt(slanted as Uint8Array).table('head').getUint16(18)).toBe(1000);
    expect(wasm.extractType1Info(syntheticType1({ matrix: '[0.001 0 0.000167 0.001 0 0]' }))?.widths1000).toEqual([500, 600, 300, 600]);
  });

  it('returns null for corrupt, truncated, oversized or non-Type-1 input', () => {
    expect(wasm.extractType1Info(Uint8Array.of(1, 2, 3, 4))).toBeNull();
    expect(wasm.extractType1Info(new Uint8Array(0))).toBeNull();
    expect(wasm.extractType1Info(new Uint8Array(4 * 1024 * 1024 + 1))).toBeNull();
    expect(wasm.wrapType1ToOtf(Uint8Array.of(1, 2, 3, 4), [], [])).toBeNull();
    const font = syntheticType1();
    for (let n = 0; n < font.length; n += 11) {
      expect(() => wasm.extractType1Info(font.subarray(0, n))).not.toThrow();
      expect(() => wasm.wrapType1ToOtf(font.subarray(0, n), [[65, 1]], [])).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// Real-world: /FontFile streams from arxiv-2411-12035-dns-parsing.pdf and pdfjs-tracemonkey.pdf
// ---------------------------------------------------------------------------

describe.skipIf(!existsSync(arxivPath) || !existsSync(tracemonkeyPath))('real Type 1 fonts', () => {
  let wasm: WasmMediaModule;
  let fonts: PdfFontFile[];
  beforeAll(() => {
    const m = loadWasmMediaSync();
    if (!m) throw new Error('wasm not loadable; run build:wasm');
    wasm = m;
    fonts = [...fontFileStreams(readFileSync(arxivPath)), ...fontFileStreams(readFileSync(tracemonkeyPath))];
  });

  const find = (re: RegExp): PdfFontFile => {
    const f = fonts.find((x) => re.test(x.name));
    if (!f) throw new Error(`no font ${re}`);
    return f;
  };

  it('finds the embedded Lato, SFTT0800, txsys, NimbusRomNo9L, CMR and CMTT programs', () => {
    for (const re of [/Lato-Regular/, /Lato-Bold/, /SFTT0800/, /txsys/, /NimbusRomNo9L-Regu$/, /CMR9/, /CMTT9/]) expect(fonts.some((f) => re.test(f.name))).toBe(true);
  });

  it('Lato-Regular (FontMatrix 0.0005): glyphs, encoding and widths', () => {
    const lato = find(/Lato-Regular/);
    const info = wasm.extractType1Info(lato.bytes);
    expect(info).not.toBeNull();
    if (!info) return;
    expect(info.fontName).toMatch(/^[A-Z]{6}\+Lato-Regular$/);
    expect(info.glyphs[0]).toBe('.notdef');
    expect(info.glyphs).toHaveLength(info.numGlyphs);
    expect(info.widths1000).toHaveLength(info.numGlyphs);
    for (const g of ['A', 'e', 'Aacute', 'quoteright']) expect(info.glyphs).toContain(g);
    expect(info.encoding[65]).toBe('A');
    expect(info.widths1000[info.glyphs.indexOf('A')]).toBe(677);
    const otf = wasm.wrapType1ToOtf(lato.bytes, mappingsFor(info.glyphs), [], { length1: lato.length1, length2: lato.length2 }) as Uint8Array;
    const f = readSfnt(otf);
    expect(f.table('head').getUint16(18)).toBe(2000);
  });

  it('NimbusRomNo9L-Regu (StandardEncoding, 1000 units): widths match the Adobe AFM', () => {
    const nimbus = find(/NimbusRomNo9L-Regu$/);
    const info = wasm.extractType1Info(nimbus.bytes);
    expect(info).not.toBeNull();
    if (!info) return;
    const w = (g: string): number | undefined => info.widths1000[info.glyphs.indexOf(g)];
    // Times-Roman AFM: A 722, B 667, a 444, one 500
    expect([w('A'), w('B'), w('a'), w('one')]).toEqual([722, 667, 444, 500]);
    expect(info.encoding[65]).toBe('A');
  });

  it('converts every embedded Type 1 font into an OTS-shaped OTTO', () => {
    expect(fonts.length).toBeGreaterThanOrEqual(20);
    for (const font of fonts) {
      const info = wasm.extractType1Info(font.bytes);
      expect(info, font.name).not.toBeNull();
      if (!info) continue;
      const maps = mappingsFor(info.glyphs);
      const otf = wasm.wrapType1ToOtf(font.bytes, maps, [], { length1: font.length1, length2: font.length2 });
      expect(otf, font.name).not.toBeNull();
      const bytes = otf as Uint8Array;
      expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe('OTTO');
      expect(checksum(bytes), font.name).toBe(0xb1b0afba);
      const f = readSfnt(bytes);
      expect(f.tags).toEqual(OTTO_TABLES);
      expect(f.table('maxp').getUint16(4), font.name).toBe(info.numGlyphs);
      expect(f.table('hmtx').byteLength).toBe(info.numGlyphs * 4);
      const cmap = f.table('cmap');
      for (const [cp, gid] of maps) expect(cmapLookup(cmap, cp), `${font.name} U+${cp.toString(16)}`).toBe(gid);
      // The wrapped CFF round-trips through the CFF charset reader with the same glyph names.
      const cff = f.table('CFF ');
      const charset = wasm.extractCffCharset(new Uint8Array(cff.buffer, cff.byteOffset, cff.byteLength));
      expect(charset.glyphs, font.name).toEqual(info.glyphs);
    }
  });

  it('is independent of Length1/Length2 hints', () => {
    const lato = find(/Lato-Bold/);
    const info = wasm.extractType1Info(lato.bytes);
    const maps = mappingsFor(info?.glyphs ?? []);
    const withHints = wasm.wrapType1ToOtf(lato.bytes, maps, [], { length1: lato.length1, length2: lato.length2 });
    const without = wasm.wrapType1ToOtf(lato.bytes, maps, []);
    expect(without).not.toBeNull();
    expect(without).toEqual(withHints);
  });
});
