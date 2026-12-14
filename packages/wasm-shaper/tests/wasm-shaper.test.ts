import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  createWasmShaperMeasureAdapter,
  loadWasmShaper,
  WasmShaperError,
  type WasmShaperModule,
} from '@office-document-viewer/wasm-shaper';

/**
 * Same minimal SFNT as `src/fixture.rs`: ASCII advances plus an fi ligature.
 * Kept in the test so CI never needs a host font.
 */
const NUM_GLYPHS = 97;
const UPEM = 1000;
const ASCENDER = 800;
const DESCENDER = -200;
const LINE_GAP = 200;
const ADVANCE = 600;
const SPACE_ADVANCE = 300;
const NOTDEF_ADVANCE = 500;
const FI_ADVANCE = 800;
const FI_GLYPH = 96;

function concat(parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setUint16(0, value, false);
  return bytes;
}

function i16(value: number): Uint8Array {
  const bytes = new Uint8Array(2);
  new DataView(bytes.buffer).setInt16(0, value, false);
  return bytes;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function glyphAdvance(gid: number): number {
  if (gid === 0) return NOTDEF_ADVANCE;
  if (gid === 1) return SPACE_ADVANCE;
  if (gid === FI_GLYPH) return FI_ADVANCE;
  return ADVANCE;
}

function minimalFont(): Uint8Array {
  const fGlyph = 'f'.charCodeAt(0) - 0x1f;
  const iGlyph = 'i'.charCodeAt(0) - 0x1f;
  const head = concat([
    u32(0x00010000),
    u32(0x00010000),
    u32(0),
    u32(0x5f0f3cf5),
    u16(0),
    u16(UPEM),
    new Uint8Array(16),
    i16(0),
    i16(DESCENDER),
    i16(600),
    i16(ASCENDER),
    u16(0),
    u16(8),
    i16(2),
    i16(0),
    i16(0),
  ]);
  const hhea = concat([
    u32(0x00010000),
    i16(ASCENDER),
    i16(DESCENDER),
    i16(LINE_GAP),
    u16(ADVANCE),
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
  ]);
  const maxpParts = [u32(0x00010000), u16(NUM_GLYPHS), u16(0), u16(0), u16(0), u16(0), u16(2)];
  for (let i = 0; i < 8; i++) maxpParts.push(u16(0));
  const hmtxParts: Uint8Array[] = [];
  for (let gid = 0; gid < NUM_GLYPHS; gid++) {
    hmtxParts.push(u16(glyphAdvance(gid)), i16(0));
  }
  const cmap = concat([
    u16(0),
    u16(1),
    u16(3),
    u16(1),
    u32(12),
    u16(4),
    u16(32),
    u16(0),
    u16(4),
    u16(4),
    u16(1),
    u16(0),
    u16(0x007e),
    u16(0xffff),
    u16(0),
    u16(0x0020),
    u16(0xffff),
    i16(-31),
    i16(1),
    u16(0),
    u16(0),
  ]);
  const gsub = concat([
    u16(1),
    u16(0),
    u16(10),
    u16(30),
    u16(44),
    u16(1),
    new TextEncoder().encode('latn'),
    u16(8),
    u16(4),
    u16(0),
    u16(0),
    u16(0xffff),
    u16(1),
    u16(0),
    u16(1),
    new TextEncoder().encode('liga'),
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
    u16(8),
    u16(1),
    u16(14),
    u16(1),
    u16(1),
    u16(fGlyph),
    u16(1),
    u16(4),
    u16(FI_GLYPH),
    u16(2),
    u16(iGlyph),
  ]);
  const tables = [
    { tag: 'GSUB', data: gsub },
    { tag: 'cmap', data: cmap },
    { tag: 'glyf', data: new Uint8Array(0) },
    { tag: 'head', data: head },
    { tag: 'hhea', data: hhea },
    { tag: 'hmtx', data: concat(hmtxParts) },
    { tag: 'loca', data: new Uint8Array((NUM_GLYPHS + 1) * 2) },
    { tag: 'maxp', data: concat(maxpParts) },
  ].sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

  let pow = 1;
  while (pow * 2 <= tables.length) pow *= 2;
  const search = pow * 16;
  let entry = 0;
  for (let v = pow; (v & 1) === 0; v >>= 1) entry += 1;
  const shift = tables.length * 16 - search;
  const headerLen = 12 + tables.length * 16;
  let cursor = headerLen;
  const placed: { offset: number; tag: string; data: Uint8Array }[] = [];
  for (const table of tables) {
    cursor += (4 - (cursor % 4)) % 4;
    placed.push({ offset: cursor, tag: table.tag, data: table.data });
    cursor += table.data.length;
  }
  const directory: Uint8Array[] = [u32(0x00010000), u16(tables.length), u16(search), u16(entry), u16(shift)];
  for (const table of placed) {
    directory.push(new TextEncoder().encode(table.tag), u32(0), u32(table.offset), u32(table.data.length));
  }
  const body = new Uint8Array(cursor - headerLen);
  for (const table of placed) {
    body.set(table.data, table.offset - headerLen);
  }
  return concat([...directory, body]);
}

const wasmPath = fileURLToPath(new URL('../wasm/odv_wasm_shaper.wasm', import.meta.url));
const wasmBytes = readFileSync(wasmPath);
const fontBytes = minimalFont();

function clearFonts(shaper: WasmShaperModule): void {
  for (let id = 0; id < 32; id++) {
    try {
      shaper.unregisterFont(id);
    } catch {
      /* slot already empty */
    }
  }
}

describe('@office-document-viewer/wasm-shaper', () => {
  let shaper: WasmShaperModule;

  beforeAll(async () => {
    shaper = await loadWasmShaper(wasmBytes);
  });

  beforeEach(() => {
    clearFonts(shaper);
  });

  it('reports raw, gzip, and brotli sizes inside the 180 KiB brotli budget', () => {
    const gzip = gzipSync(wasmBytes, { level: 9 }).length;
    const brotli = brotliCompressSync(wasmBytes, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    }).length;
    expect({ raw: wasmBytes.length, gzip, brotli }).toEqual({
      raw: 589646,
      gzip: 230795,
      brotli: 172105,
    });
    expect(brotli).toBeLessThanOrEqual(180 * 1024);
  });

  it('rejects a corrupt font and a face index the file does not contain', () => {
    expect(() => shaper.registerFont(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]))).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGS' } satisfies Partial<WasmShaperError>),
    );
    expect(() => shaper.registerFont(fontBytes, 1)).toThrow(WasmShaperError);
  });

  it('scales metrics and shaped advances, including the fi ligature and RTL', () => {
    const id = shaper.registerFont(fontBytes);
    const metrics = shaper.fontMetricsPt(id, 10);
    expect(metrics).toEqual({
      ascenderPt: 8,
      descenderPt: -2,
      lineGapPt: 2,
      lineHeightPt: 12,
    });
    expect(shaper.measureTextPt(id, 10, 'A')).toBe(6);
    expect(shaper.measureTextPt(id, 10, ' ')).toBe(3);
    expect(shaper.measureTextPt(id, 10, 'fi')).toBe(8);
    expect(shaper.measureTextPt(id, 10, 'f') + shaper.measureTextPt(id, 10, 'i')).toBe(12);
    expect(shaper.shapeGlyphCount(id, 'fi')).toBe(1);
    expect(shaper.shapeGlyphCount(id, 'if')).toBe(2);
    expect(shaper.shapeGlyphCount(id, 'ffi')).toBe(2);
    expect(shaper.shapeGlyphCount(id, 'ABC', 'rtl')).toBe(3);
    expect(shaper.measureTextPt(id, 10, 'ABC', 'rtl')).toBe(shaper.measureTextPt(id, 10, 'ABC', 'ltr'));
    expect(shaper.measureTextPt(id, 10, '')).toBe(0);
    expect(shaper.shapeGlyphCount(id, '')).toBe(0);
    shaper.unregisterFont(id);
    expect(() => shaper.unregisterFont(id)).toThrow(WasmShaperError);
    expect(() => shaper.measureTextPt(id, 10, 'A')).toThrow(WasmShaperError);
  });

  it('stops at 32 faces and reuses a freed slot', () => {
    const ids: number[] = [];
    for (let n = 0; n < 32; n++) ids.push(shaper.registerFont(fontBytes));
    expect(() => shaper.registerFont(fontBytes)).toThrowError(
      expect.objectContaining({ code: 'REGISTRY_FULL' } satisfies Partial<WasmShaperError>),
    );
    const freed = ids[0];
    if (freed === undefined) throw new Error('expected a font id');
    shaper.unregisterFont(freed);
    expect(shaper.registerFont(fontBytes)).toBe(freed);
  });

  it('wraps paragraphs on rustybuzz word advances and measures table rows', () => {
    const id = shaper.registerFont(fontBytes);
    const adapter = createWasmShaperMeasureAdapter(shaper, {
      defaultFontId: id,
      fontMap: { Demo: id },
    });
    const paragraph = {
      kind: 'paragraph' as const,
      style: {},
      children: [{ kind: 'text' as const, text: 'AA AA AA', style: { fontSizePt: 10, fontFamily: 'Demo' } }],
    };
    expect(adapter.measureParagraphLineHeightsPt(paragraph, 20)).toEqual([12, 12, 12]);
    expect(adapter.measureBlockHeightPt(paragraph, 200)).toBe(12);
    expect(adapter.measureBlockHeightPt({ kind: 'pageBreak' }, 200)).toBe(0);

    const row = {
      heightRule: 'auto' as const,
      cells: [
        {
          colSpan: 1,
          blocks: [paragraph],
        },
      ],
    };
    expect(adapter.measureTableRowHeightPt(row, [100])).toBe(16);
    expect(
      adapter.measureTableRowHeightPt(
        { heightRule: 'exact', heightPt: 40, cells: row.cells },
        [100],
      ),
    ).toBe(40);

    const table = {
      kind: 'table' as const,
      columnWidthsPt: [100],
      rows: [{ cells: row.cells }],
    };
    expect(adapter.measureBlockHeightPt(table, 100)).toBe(16);
  });

  it('uses the fallback width when the face is gone', () => {
    const seen: string[] = [];
    const adapter = createWasmShaperMeasureAdapter(shaper, {
      defaultFontId: 0,
      fallback: (text) => {
        seen.push(text);
        return text.length;
      },
    });
    const paragraph = {
      kind: 'paragraph' as const,
      style: {},
      children: [{ kind: 'text' as const, text: 'AB', style: { fontSizePt: 10 } }],
    };
    expect(adapter.measureParagraphLineHeightsPt(paragraph, 100)).toEqual([12]);
    expect(seen).toEqual(['AB']);
  });
});
