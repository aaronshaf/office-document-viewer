import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';

import { loadWasmMedia } from '../../wasm-media/src/index.js';
import { hasEmfPlusSignature, parseDocumentAsync, parseDocument, upgradeLegacyMediaAssets } from '../src/index.js';

const wasmPath = fileURLToPath(new URL('../../wasm-media/wasm/odv_wasm_media.wasm', import.meta.url));
const wasmBytes = ((): Uint8Array | undefined => {
  try {
    return readFileSync(wasmPath);
  } catch {
    return undefined;
  }
})();

const u32 = (v: number): number[] => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
const i16 = (v: number): number[] => [v & 255, (v >> 8) & 255];

/** 2x2 uncompressed little-endian RGB TIFF: red, green / blue, white. */
function buildTiff2x2(): Uint8Array {
  const strip = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];
  const p16 = (v: number): number[] => [v & 255, v >> 8];
  const entries: Array<[number, number, number]> = [
    [256, 4, 2], [257, 4, 2], [258, 3, 8], [259, 3, 1], [262, 3, 2], [273, 4, 0], [277, 3, 3], [278, 4, 2], [279, 4, strip.length],
  ];
  const stripOff = 8 + 2 + entries.length * 12 + 4;
  const out: number[] = [0x49, 0x49, 0x2a, 0, ...u32(8), ...p16(entries.length)];
  for (const [tag, typ, val] of entries) {
    out.push(...p16(tag), ...p16(typ), ...u32(1));
    if (tag === 273) out.push(...u32(stripOff));
    else if (typ === 3) out.push(...p16(val), 0, 0);
    else out.push(...u32(val));
  }
  out.push(...u32(0), ...strip);
  return Uint8Array.from(out);
}

function plusRec(type: number, flags: number, body: number[]): number[] {
  const b = new Uint8Array(12 + body.length);
  const v = new DataView(b.buffer);
  v.setUint16(0, type, true);
  v.setUint16(2, flags, true);
  v.setUint32(4, b.length, true);
  v.setUint32(8, body.length, true);
  b.set(body, 12);
  return [...b];
}

/** EMF container with an EMR_HEADER and one EMR_COMMENT carrying EMF+ records only (no GDI primitives). */
function buildEmfPlus(): Uint8Array {
  const plus = [
    ...plusRec(0x4001, 0, new Array(16).fill(0)),
    ...plusRec(0x400a, 0xc000, [...u32(0xff00ff00), ...u32(1), ...i16(1), ...i16(2), ...i16(30), ...i16(40)]),
  ];
  const h = new Uint8Array(88);
  const hv = new DataView(h.buffer);
  hv.setUint32(0, 1, true);
  hv.setUint32(4, 88, true);
  hv.setInt32(16, 199, true);
  hv.setInt32(20, 99, true);
  hv.setUint32(40, 0x464d4520, true);
  const c = new Uint8Array(16 + plus.length);
  const cv = new DataView(c.buffer);
  cv.setUint32(0, 70, true);
  cv.setUint32(4, c.length, true);
  cv.setUint32(8, 4 + plus.length, true);
  cv.setUint32(12, 0x2b464d45, true);
  c.set(plus, 16);
  const out = new Uint8Array(h.length + c.length);
  out.set(h);
  out.set(c, h.length);
  return out;
}

const PNG_1X1 = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==')
    .split('')
    .map((ch) => ch.charCodeAt(0)),
);

function buildDocx(media: { readonly name: string; readonly bytes: Uint8Array } | undefined): Uint8Array {
  const ext = media?.name.split('.').pop() ?? 'png';
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="${ext}" ContentType="image/${ext}"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
  };
  let body = '<w:p><w:r><w:t>Hello</w:t></w:r></w:p>';
  if (media !== undefined) {
    files['word/_rels/document.xml.rels'] = strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${media.name}"/></Relationships>`,
    );
    files[`word/media/${media.name}`] = media.bytes;
    body +=
      '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><wp:docPr id="1" name="Picture 1"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
  }
  files['word/document.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${body}</w:body></w:document>`,
  );
  return zipSync(files);
}

const assetsOf = (doc: Awaited<ReturnType<typeof parseDocumentAsync>>) => Object.values(doc.assets);

describe('wasm-media integration (parseDocumentAsync)', () => {
  it('never calls the media loader for a plain document or a PNG-only document', async () => {
    const loader = vi.fn(async () => {
      throw new Error('must not load');
    });
    const plain = await parseDocumentAsync(buildDocx(undefined), { wasmMediaLoader: loader });
    const withPng = await parseDocumentAsync(buildDocx({ name: 'image1.png', bytes: PNG_1X1 }), { wasmMediaLoader: loader });
    expect(loader).not.toHaveBeenCalled();
    expect(assetsOf(withPng).map((a) => a.mimeType)).toEqual(['image/png']);
    expect(plain.diagnostics.some((d) => d.code === 'LEGACY_MEDIA_DECODE_FAILED')).toBe(false);
  });

  it('returns the same document object when there are no candidates', async () => {
    const doc = parseDocument(buildDocx(undefined));
    const loader = vi.fn();
    expect(await upgradeLegacyMediaAssets(doc, { wasmMediaLoader: loader })).toBe(doc);
    expect(loader).not.toHaveBeenCalled();
  });

  it('honours decodeLegacyMedia: false', async () => {
    const loader = vi.fn();
    const doc = await parseDocumentAsync(buildDocx({ name: 'image1.tiff', bytes: buildTiff2x2() }), {
      decodeLegacyMedia: false,
      wasmMediaLoader: loader,
    });
    expect(loader).not.toHaveBeenCalled();
    expect(assetsOf(doc)[0]?.mimeType).toBe('image/tiff');
  });

  it('detects EMF+ signatures', () => {
    expect(hasEmfPlusSignature(buildEmfPlus())).toBe(true);
    expect(hasEmfPlusSignature(buildEmfPlus().subarray(0, 88))).toBe(false);
    expect(hasEmfPlusSignature(new Uint8Array(4))).toBe(false);
  });

  describe.skipIf(wasmBytes === undefined)('with the real WASM module', () => {
    it('converts a TIFF in a DOCX to PNG', async () => {
      const bytes = buildDocx({ name: 'image1.tiff', bytes: buildTiff2x2() });
      // Sync parse keeps the raw TIFF.
      expect(assetsOf(parseDocument(bytes))[0]?.mimeType).toBe('image/tiff');
      const wasm = await loadWasmMedia(wasmBytes);
      const doc = await parseDocumentAsync(bytes, { wasmMedia: wasm });
      const asset = assetsOf(doc)[0]!;
      expect(asset.mimeType).toBe('image/png');
      expect([...asset.bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    });

    it('converts an EMF+ in a DOCX to a safe SVG', async () => {
      const bytes = buildDocx({ name: 'image1.emf', bytes: buildEmfPlus() });
      expect(assetsOf(parseDocument(bytes))[0]?.mimeType).toBe('image/x-emf');
      const wasm = await loadWasmMedia(wasmBytes);
      const doc = await parseDocumentAsync(bytes, { wasmMediaLoader: async () => wasm });
      const asset = assetsOf(doc)[0]!;
      expect(asset.mimeType).toBe('image/svg+xml');
      const svg = new TextDecoder().decode(asset.bytes);
      expect(svg).toContain('<svg');
      expect(svg).not.toContain('<script');
    });

    it('keeps a corrupt TIFF and records a warning instead of throwing', async () => {
      const corrupt = buildTiff2x2().subarray(0, 40);
      const wasm = await loadWasmMedia(wasmBytes);
      const doc = await parseDocumentAsync(buildDocx({ name: 'image1.tiff', bytes: corrupt }), { wasmMedia: wasm });
      const asset = assetsOf(doc)[0]!;
      expect(asset.mimeType).toBe('image/tiff');
      expect(asset.bytes).toEqual(corrupt);
      const diag = doc.diagnostics.find((d) => d.code === 'LEGACY_MEDIA_DECODE_FAILED');
      expect(diag?.severity).toBe('warning');
    });
  });

  it('records a warning when the loader itself fails', async () => {
    const doc = await parseDocumentAsync(buildDocx({ name: 'image1.tiff', bytes: buildTiff2x2() }), {
      wasmMediaLoader: async () => {
        throw new Error('no wasm');
      },
    });
    expect(assetsOf(doc)[0]?.mimeType).toBe('image/tiff');
    expect(doc.diagnostics.some((d) => d.code === 'LEGACY_MEDIA_DECODE_FAILED')).toBe(true);
  });
});
