import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWasmMediaSync } from '@office-document-viewer/wasm-media';
import {
  loadWasmShaper,
  measureShapedText,
  shapeText,
} from '@office-document-viewer/wasm-shaper';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';
import {
  extractUnicodeCmap,
  isValidOpenTypeOrTrueTypeSfnt,
} from '../src/formats/pdf/embeddedTtf.js';

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

type Body = string | { dict: string; data: Uint8Array | string };

function buildPdf(objects: Readonly<Record<number, Body>>): Uint8Array {
  const chunks: Uint8Array[] = [enc('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let len = chunks[0]!.length;
  const offsets = new Map<number, number>();
  for (const [numStr, body] of Object.entries(objects)) {
    const n = Number(numStr);
    offsets.set(n, len);
    const piece =
      typeof body === 'string'
        ? enc(`${n} 0 obj\n${body}\nendobj\n`)
        : (() => {
            const data = typeof body.data === 'string' ? enc(body.data) : body.data;
            return cat(
              enc(`${n} 0 obj\n<< ${body.dict} /Length ${data.length} >>\nstream\n`),
              data,
              enc('\nendstream\nendobj\n'),
            );
          })();
    chunks.push(piece);
    len += piece.length;
  }
  const max = Math.max(...offsets.keys());
  let xref = `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= max; i += 1) {
    const off = offsets.get(i);
    xref +=
      off === undefined
        ? '0000000000 00000 f \n'
        : `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${max + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(enc(xref));
  return cat(...chunks);
}

function type1Encrypt(plain: Uint8Array, initialKey: number): Uint8Array {
  let r = initialKey;
  const out = new Uint8Array(4 + plain.length);
  const input = new Uint8Array(4 + plain.length);
  input.set(plain, 4);
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i]! ^ ((r >> 8) & 0xff);
    out[i] = c;
    r = ((c + r) * 52845 + 22719) & 0xffff;
  }
  return out;
}

function encodeT1Num(n: number): number[] {
  if (n >= -107 && n <= 107) return [n + 139];
  if (n >= 108 && n <= 1131) {
    const v = n - 108;
    return [247 + (v >> 8), v & 0xff];
  }
  return [255, (n >> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function makeSimpleCharString(width: number): Uint8Array {
  // hsbw(0, width) + endchar
  const raw = Uint8Array.from([...encodeT1Num(0), ...encodeT1Num(width), 13, 14]);
  return type1Encrypt(raw, 4330);
}

function buildMinimalType1Pfa(): { bytes: Uint8Array; length1: number } {
  const cleartext = [
    '%!PS-AdobeFont-1.0: TestLigFont 001.000',
    '12 dict begin',
    '/FontName /TestLigFont def',
    '/FontType 1 def',
    '/FontMatrix [0.001 0 0 0.001 0 0] readonly def',
    '/FontBBox {0 -200 1000 800} readonly def',
    '/Encoding 256 array',
    '0 1 255 {1 index exch /.notdef put} for',
    'dup 1 /fi put',
    'dup 45 /hyphen put',
    'readonly def',
    'currentdict end',
    'currentfile eexec\n',
  ].join('\n');

  const csNotdef = makeSimpleCharString(500);
  const csFi = makeSimpleCharString(560);
  const csHyphen = makeSimpleCharString(330);

  const encBody = cat(
    enc('dup /Private 8 dict dup begin\n/lenIV 4 def\n/CharStrings 3 dict dup begin\n/.notdef '),
    enc(`${csNotdef.length} RD `),
    csNotdef,
    enc(' ND\n/fi '),
    enc(`${csFi.length} RD `),
    csFi,
    enc(' ND\n/hyphen '),
    enc(`${csHyphen.length} RD `),
    csHyphen,
    enc(' ND\nend put\nend readonly put\nmark currentfile closefile\n'),
  );
  const cipher = type1Encrypt(encBody, 55665);
  const clearBytes = enc(cleartext);
  const tail = enc('\ncleartomark\n');
  return {
    bytes: cat(clearBytes, cipher, tail),
    length1: clearBytes.length,
  };
}

function u16(v: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v, false);
  return b;
}

function i16(v: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setInt16(0, v, false);
  return b;
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v, false);
  return b;
}

function buildShaperFixtureSfnt(): Uint8Array {
  const NUM_GLYPHS = 111;
  const fGlyph = 'f'.charCodeAt(0) - 0x1f;
  const iGlyph = 'i'.charCodeAt(0) - 0x1f;
  const lGlyph = 'l'.charCodeAt(0) - 0x1f;
  const aGlyph = 'A'.charCodeAt(0) - 0x1f;
  const vGlyph = 'V'.charCodeAt(0) - 0x1f;

  const glyphAdvance = (gid: number): number => {
    if (gid === 0) return 500;
    if (gid === 1) return 300;
    if (gid === 96) return 800; // fi
    if (gid === 97) return 820; // fl
    if (gid === 98) return 1100; // ffi
    if (gid === 99) return 1120; // ffl
    if (gid >= 100 && gid <= 103) return 550; // Hebrew
    if (gid >= 104 && gid <= 107) return 500; // Arabic
    if (gid === 108) return 650; // Lam-Alef
    if (gid === 109 || gid === 110) return 1000; // CJK
    return 600;
  };

  const head = cat(
    u32(0x00010000),
    u32(0x00010000),
    u32(0),
    u32(0x5f0f3cf5),
    u16(0),
    u16(1000),
    new Uint8Array(16),
    i16(0),
    i16(-200),
    i16(600),
    i16(800),
    u16(0),
    u16(8),
    i16(2),
    i16(0),
    i16(0),
  );
  const hhea = cat(
    u32(0x00010000),
    i16(800),
    i16(-200),
    i16(200),
    u16(1120),
    i16(0),
    i16(0),
    i16(600),
    i16(1),
    i16(0),
    i16(0),
    i16(0),
    i16(0),
    i16(0),
    i16(0),
    i16(0),
    u16(NUM_GLYPHS),
  );
  const maxp = cat(
    u32(0x00010000),
    u16(NUM_GLYPHS),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u16(2),
    ...Array.from({ length: 8 }, () => u16(0)),
  );
  const hmtx = cat(
    ...Array.from({ length: NUM_GLYPHS }, (_, gid) => cat(u16(glyphAdvance(gid)), i16(0))),
  );
  const segs: readonly [number, number, number][] = [
    [0x0020, 0x007e, -31],
    [0x05d5, 0x05d5, 102 - 0x05d5],
    [0x05dc, 0x05dc, 101 - 0x05dc],
    [0x05dd, 0x05dd, 103 - 0x05dd],
    [0x05e9, 0x05e9, 100 - 0x05e9],
    [0x0627, 0x0628, 104 - 0x0627],
    [0x0644, 0x0645, 106 - 0x0644],
    [0x4e2d, 0x4e2d, 109 - 0x4e2d],
    [0x6587, 0x6587, 110 - 0x6587],
    [0xffff, 0xffff, 1],
  ];
  const segCountX2 = segs.length * 2;
  const cmap = cat(
    u16(0),
    u16(1),
    u16(3),
    u16(1),
    u32(12),
    u16(4),
    u16(16 + segCountX2 * 4),
    u16(0),
    u16(segCountX2),
    u16(16),
    u16(3),
    u16(segCountX2 - 16),
    ...segs.map(([, end]) => u16(end)),
    u16(0),
    ...segs.map(([start]) => u16(start)),
    ...segs.map(([, , delta]) => i16(delta)),
    ...segs.map(() => u16(0)),
  );
  const gsub = cat(
    u16(1),
    u16(0),
    u16(10),
    u16(48),
    u16(62),
    u16(2),
    enc('arab'),
    u16(14),
    enc('latn'),
    u16(26),
    u16(4),
    u16(0),
    u16(0),
    u16(0xffff),
    u16(1),
    u16(0),
    u16(4),
    u16(0),
    u16(0),
    u16(0xffff),
    u16(1),
    u16(0),
    u16(1),
    enc('liga'),
    u16(8),
    u16(0),
    u16(1),
    u16(0),
    u16(1),
    u16(4),
    u16(4),
    u16(0),
    u16(1),
    u16(8),
    u16(1),
    u16(10),
    u16(2),
    u16(18),
    u16(56),
    u16(1),
    u16(2),
    u16(fGlyph),
    u16(106),
    u16(4),
    u16(10),
    u16(18),
    u16(26),
    u16(32),
    u16(98),
    u16(3),
    u16(fGlyph),
    u16(iGlyph),
    u16(99),
    u16(3),
    u16(fGlyph),
    u16(lGlyph),
    u16(96),
    u16(2),
    u16(iGlyph),
    u16(97),
    u16(2),
    u16(lGlyph),
    u16(1),
    u16(4),
    u16(108),
    u16(2),
    u16(104),
  );
  const gpos = cat(
    u16(1),
    u16(0),
    u16(10),
    u16(30),
    u16(44),
    u16(1),
    enc('latn'),
    u16(8),
    u16(4),
    u16(0),
    u16(0),
    u16(0xffff),
    u16(1),
    u16(0),
    u16(1),
    enc('kern'),
    u16(8),
    u16(0),
    u16(1),
    u16(0),
    u16(1),
    u16(4),
    u16(2),
    u16(0),
    u16(1),
    u16(8),
    u16(1),
    u16(12),
    u16(4),
    u16(0),
    u16(1),
    u16(18),
    u16(1),
    u16(1),
    u16(aGlyph),
    u16(1),
    u16(vGlyph),
    i16(-100),
  );

  const tables = [
    { tag: 'GPOS', data: gpos },
    { tag: 'GSUB', data: gsub },
    { tag: 'cmap', data: cmap },
    { tag: 'glyf', data: new Uint8Array(0) },
    { tag: 'head', data: head },
    { tag: 'hhea', data: hhea },
    { tag: 'hmtx', data: hmtx },
    { tag: 'loca', data: new Uint8Array((NUM_GLYPHS + 1) * 2) },
    { tag: 'maxp', data: maxp },
  ].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

  const headerLen = 12 + tables.length * 16;
  let cursor = headerLen;
  const placed: { offset: number; tag: string; data: Uint8Array }[] = [];
  for (const t of tables) {
    cursor += (4 - (cursor % 4)) % 4;
    placed.push({ offset: cursor, tag: t.tag, data: t.data });
    cursor += t.data.length;
  }
  const dir: Uint8Array[] = [u32(0x00010000), u16(tables.length), u16(128), u16(3), u16(tables.length * 16 - 128)];
  for (const t of placed) dir.push(enc(t.tag), u32(0), u32(t.offset), u32(t.data.length));
  const body = new Uint8Array(cursor - headerLen);
  for (const t of placed) body.set(t.data, t.offset - headerLen);
  return cat(...dir, body);
}

describe('PDF ligature & embedded font preservation', () => {
  it('copy_paste_ligatures.pdf preserves clean Unicode text, valid OTS embedded fonts, and widths', () => {
    const pdfPath = join(import.meta.dirname, '../../../tools/validation/corpus/pdfjs/copy_paste_ligatures.pdf');
    expect(existsSync(pdfPath)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(pdfPath))) as PdfDocumentIR;
    expect(doc.diagnostics).toEqual([]);
    expect(doc.pages).toHaveLength(1);

    const spans = doc.pages[0]!.textSpans;
    expect(spans).toHaveLength(3);
    expect(spans.map((s) => s.text)).toEqual(['abcdef', 'ﬀﬁﬂﬃﬄﬅﬆ', 'ghijklmno']);

    for (const span of spans) {
      expect(span.text).not.toMatch(/[\uE000-\uF8FF]/);
      expect(span.widthPt).toBeGreaterThan(0);
    }
    expect(spans[0]!.widthPt).toBeCloseTo(31.975, 2);
    expect(spans[1]!.widthPt).toBeCloseTo(55.471, 2);
    expect(spans[2]!.widthPt).toBeCloseTo(49.336, 2);
    expect(spans[1]!.xPt).toBeCloseTo(spans[0]!.xPt + spans[0]!.widthPt!, 2);
    expect(spans[2]!.xPt).toBeCloseTo(spans[1]!.xPt + spans[1]!.widthPt!, 2);

    expect(doc.fonts).toHaveLength(2);
    for (const font of doc.fonts) {
      const assetId = font.embedded?.regularAssetId;
      expect(assetId).toBeDefined();
      const asset = doc.assets[assetId!]!;
      expect(asset.mimeType).toBe('font/ttf');
      expect(isValidOpenTypeOrTrueTypeSfnt(asset.bytes)).toBe(true);
    }

    const ligFont = doc.fonts.find((f) => f.name === spans[1]!.fontFamily);
    expect(ligFont).toBeDefined();
    const ligCmap = extractUnicodeCmap(doc.assets[ligFont!.embedded!.regularAssetId!]!.bytes);
    expect(ligCmap).toBeDefined();
    for (let cp = 0xfb00; cp <= 0xfb06; cp += 1) {
      expect(ligCmap!.get(cp)).toBe(cp - 0xfb00 + 1);
    }
  });

  it('never leaks PUA into Type 1 textSpans for multi-codepoint ToUnicode ligatures or shared GIDs', () => {
    expect(loadWasmMediaSync()).toBeDefined();
    const { bytes: t1Bytes, length1 } = buildMinimalType1Pfa();
    const toUnicode = [
      '/CIDInit /ProcSet findresource begin',
      '12 dict begin',
      'begincmap',
      '1 begincodespacerange <00> <ff> endcodespacerange',
      '3 beginbfchar',
      '<01> <00660069>',
      '<2d> <002d>',
      '<ad> <002d>',
      'endbfchar',
      'endcmap',
      'end end',
    ].join('\n');

    const pdfBytes = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: { dict: '', data: 'BT /F1 12 Tf 72 700 Td <012dad> Tj ET' },
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /TestLigFont /FirstChar 1 /LastChar 173 /Widths [560 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 330 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 330] /Encoding 6 0 R /FontDescriptor 7 0 R /ToUnicode 8 0 R >>',
      6: '<< /Type /Encoding /Differences [1 /fi 45 /hyphen 173 /hyphen] >>',
      7: '<< /Type /FontDescriptor /FontName /TestLigFont /Flags 32 /FontBBox [0 -200 1000 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile 9 0 R >>',
      8: { dict: '', data: toUnicode },
      9: { dict: `/Length1 ${length1}`, data: t1Bytes },
    });

    const doc = parsePdf(pdfBytes) as PdfDocumentIR;
    const span = doc.pages[0]!.textSpans[0]!;
    expect(span.text).toBe('fi--');
    expect(span.text).not.toMatch(/[\uE000-\uF8FF]/);
    expect(span.widthPt).toBeCloseTo(((560 + 330 + 330) * 12) / 1000, 2);

    const font = doc.fonts[0]!;
    const assetId = font.embedded?.regularAssetId;
    expect(assetId).toBeDefined();
    const cmap = extractUnicodeCmap(doc.assets[assetId!]!.bytes);
    expect(cmap?.get(0xfb01)).toBeGreaterThan(0);
    expect(cmap?.get(0x002d)).toBeGreaterThan(0);
  });

  it('arxiv-2411-12035-dns-parsing.pdf has zero PUA leaks and valid ligature widths', () => {
    const arxivPath = join(
      import.meta.dirname,
      '../../../tools/validation/corpus/academic/arxiv-2411-12035-dns-parsing.pdf',
    );
    if (!existsSync(arxivPath)) return;
    expect(loadWasmMediaSync()).toBeDefined();
    const doc = parsePdf(new Uint8Array(readFileSync(arxivPath))) as PdfDocumentIR;
    for (const page of doc.pages) {
      for (const span of page.textSpans) {
        expect(span.text).not.toMatch(/[\uE000-\uF8FF]/);
        if (span.text.length > 0) expect(span.widthPt).toBeGreaterThan(0);
      }
    }
  });
});

describe('wasm-shaper shaping output integration', () => {
  it('shapes OpenType ligatures, kerning, Arabic/Hebrew RTL, and CJK advances', async () => {
    const wasmPath = join(import.meta.dirname, '../../wasm-shaper/wasm/odv_wasm_shaper.wasm');
    const shaper = await loadWasmShaper(new Uint8Array(readFileSync(wasmPath)));
    const fontId = shaper.registerFont(buildShaperFixtureSfnt());
    try {
      const ligs = shapeText(fontId, 12, 'fi fl ffi ffl', 'ltr', shaper);
      expect(ligs.glyphs.map((g) => g.glyphId)).toEqual([96, 1, 97, 1, 98, 1, 99]);
      expect(ligs.totalAdvancePt).toBeCloseTo(((800 + 300 + 820 + 300 + 1100 + 300 + 1120) * 12) / 1000, 2);

      const kerned = measureShapedText(fontId, 10, 'AV', 'ltr', shaper);
      expect(kerned.widthPt).toBe(11);
      expect(kerned.glyphCount).toBe(2);

      const heb = shapeText(fontId, 10, 'שלום', 'auto', shaper);
      expect(heb.direction).toBe('rtl');
      expect(heb.glyphs.map((g) => g.glyphId)).toEqual([103, 102, 101, 100]);
      expect(heb.totalAdvancePt).toBe(22);

      const arab = measureShapedText(fontId, 10, 'بلا', 'auto', shaper);
      expect(arab.direction).toBe('rtl');
      expect(arab.glyphCount).toBe(2);
      expect(arab.widthPt).toBe(11.5);

      const cjk = shapeText(fontId, 10, '中文', 'auto', shaper);
      expect(cjk.direction).toBe('ltr');
      expect(cjk.glyphs.map((g) => g.xAdvancePt)).toEqual([10, 10]);
    } finally {
      shaper.unregisterFont(fontId);
    }
  });
});
