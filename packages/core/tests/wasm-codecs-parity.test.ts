import { existsSync, readFileSync } from 'node:fs';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import { decodeJbig2ToPng, decodeWmfToSvg, isWmfBytes, loadWasmMediaSync } from '@office-document-viewer/wasm-media';
import { packJbig2PdfAsset } from '../src/formats/media/wasmMedia.js';
import { parseDocumentAsync, parsePdf, upgradeLegacyMediaAssets, type PdfDocumentIR } from '../src/index.js';

const PDFJS = resolve(fileURLToPath(new URL('../../../tools/validation/corpus/pdfjs', import.meta.url)));
const ieeeDocxPath = fileURLToPath(
  new URL('../../../apps/viewer/public/test-documents/ieee-transactions-two-column.docx', import.meta.url),
);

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

type Body = string | { readonly dict: string; readonly data: Uint8Array };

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
        : cat(
            enc(`${n} 0 obj\n<< ${body.dict} /Length ${body.data.length} >>\nstream\n`),
            body.data,
            enc('\nendstream\nendobj\n'),
          );
    chunks.push(piece);
    len += piece.length;
  }
  const max = Math.max(...offsets.keys());
  let xref = `xref\n0 ${max + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= max; i += 1) {
    const off = offsets.get(i);
    xref += off === undefined ? '0000000000 00000 f \n' : `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${max + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(enc(xref));
  return cat(...chunks);
}

function onePage(content: string, extra: Record<number, Body>, resources: string): Uint8Array {
  return buildPdf({
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << ${resources} >> /Contents 4 0 R >>`,
    4: { dict: '', data: enc(content) },
    ...extra,
  });
}

function extractZipEntry(zip: Uint8Array, targetName: string): Uint8Array {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let p = 0;
  while (p + 30 <= zip.length) {
    if (v.getUint32(p, true) !== 0x04034b50) break;
    const method = v.getUint16(p + 8, true);
    const compSize = v.getUint32(p + 18, true);
    const nameLen = v.getUint16(p + 26, true);
    const extraLen = v.getUint16(p + 28, true);
    const name = new TextDecoder().decode(zip.subarray(p + 30, p + 30 + nameLen));
    const dataStart = p + 30 + nameLen + extraLen;
    const payload = zip.subarray(dataStart, dataStart + compSize);
    if (name === targetName) {
      if (method === 0) return payload;
      if (method === 8) return new Uint8Array(inflateRawSync(payload));
      throw new Error(`unsupported zip method ${method}`);
    }
    p = dataStart + compSize;
  }
  throw new Error(`entry not found: ${targetName}`);
}

function buildDocxWmf(wmf: Uint8Array): Uint8Array {
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="wmf" ContentType="image/x-wmf"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    'word/_rels/document.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.wmf"/></Relationships>',
    ),
    'word/media/image1.wmf': wmf,
    'word/document.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body><w:p><w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><wp:docPr id="1" name="Picture 1"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:body></w:document>',
    ),
  };
  return zipSync(files);
}

const pngIdatRaw = (png: Uint8Array): Uint8Array => {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let o = 8;
  while (o < png.length) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    if (type === 'IDAT') return inflateSync(png.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  throw new Error('IDAT missing');
};

/** Returns packed RGBA bytes (no per-row filter bytes) for 8-bit truecolour+alpha PNGs. */
const pngRgbaPixels = (png: Uint8Array, width: number, height: number, channels: 3 | 4): Uint8Array => {
  const raw = pngIdatRaw(png);
  const rowBytes = width * channels;
  const out = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y += 1) {
    out.set(raw.subarray(y * (rowBytes + 1) + 1, y * (rowBytes + 1) + 1 + rowBytes), y * rowBytes);
  }
  return out;
};

const pngColorType = (png: Uint8Array): number => {
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let o = 8;
  while (o < png.length) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    if (type === 'IHDR') return png[o + 8 + 9] as number;
    o += 12 + len;
  }
  throw new Error('IHDR missing');
};

function syntheticJbig2Stream(): Uint8Array {
  const segHdr = (num: number, typ: number, refs: number[], page: number, len: number) => [
    (num >>> 24) & 255,
    (num >>> 16) & 255,
    (num >>> 8) & 255,
    num & 255,
    typ & 0x3f,
    ((refs.length & 7) << 5) | 1,
    ...refs,
    page,
    (len >>> 24) & 255,
    (len >>> 16) & 255,
    (len >>> 8) & 255,
    len & 255,
  ];
  return Uint8Array.from([
    ...segHdr(1, 48, [], 1, 19),
    0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0, 72, 0, 0, 0, 72, 0, 0, 0,
    ...segHdr(2, 38, [], 1, 22),
    0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 4, 1, 0x91, 0xf8, 0x00, 0x10,
    ...segHdr(3, 49, [], 1, 0),
  ]);
}

describe('Wave 2 WASM codecs parity', () => {
  it('wires JBIG2Decode, colour-key /Mask, and image /SMask into RGBA PNGs', () => {
    expect(loadWasmMediaSync()).toBeDefined();

    const colorkeyPath = resolve(PDFJS, 'colorkeymask.pdf');
    expect(existsSync(colorkeyPath)).toBe(true);
    const colorDoc = parsePdf(new Uint8Array(readFileSync(colorkeyPath))) as PdfDocumentIR;
    expect(colorDoc.pages[0]!.images.length).toBeGreaterThan(0);
    const colorAsset = colorDoc.assets[colorDoc.pages[0]!.images[0]!.assetId]!;
    expect(colorAsset.mimeType).toBe('image/png');
    expect(pngColorType(colorAsset.bytes)).toBe(6);

    const jbig2 = syntheticJbig2Stream();
    expect(decodeJbig2ToPng(jbig2).length).toBeGreaterThan(0);
    const jbigDoc = parsePdf(
      onePage(
        'q 72 0 0 72 10 10 cm /Im1 Do Q',
        {
          10: {
            dict: '/Type /XObject /Subtype /Image /Width 4 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /JBIG2Decode',
            data: jbig2,
          },
        },
        '/XObject << /Im1 10 0 R >>',
      ),
    ) as PdfDocumentIR;
    expect(jbigDoc.pages[0]!.images).toHaveLength(1);
    const jAsset = jbigDoc.assets[jbigDoc.pages[0]!.images[0]!.assetId]!;
    expect(jAsset.mimeType).toBe('image/png');

    const rgb = Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 255, 0);
    const smask = Uint8Array.of(0, 128, 255, 0);
    const smaskDoc = parsePdf(
      onePage(
        'q 50 0 0 50 20 20 cm /Im1 Do Q',
        {
          10: {
            dict: '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask 11 0 R',
            data: rgb,
          },
          11: {
            dict: '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8',
            data: smask,
          },
        },
        '/XObject << /Im1 10 0 R >>',
      ),
    ) as PdfDocumentIR;
    const sAsset = smaskDoc.assets[smaskDoc.pages[0]!.images[0]!.assetId]!;
    expect(pngColorType(sAsset.bytes)).toBe(6);
    const px = pngRgbaPixels(sAsset.bytes, 2, 2, 4);
    expect(px[3]).toBe(0);
    expect(px[7]).toBe(128);
    expect(px[15]).toBe(0);

    const maskDoc = parsePdf(
      onePage(
        'q 40 0 0 20 0 0 cm /Im1 Do Q',
        {
          10: {
            dict: '/Type /XObject /Subtype /Image /Width 2 /Height 1 /ImageMask true /BitsPerComponent 1 /Decode [1 0]',
            data: Uint8Array.of(0b10000000),
          },
        },
        '/XObject << /Im1 10 0 R >>',
      ),
    ) as PdfDocumentIR;
    const mPx = pngRgbaPixels(maskDoc.assets[maskDoc.pages[0]!.images[0]!.assetId]!.bytes, 2, 1, 4);
    expect(mPx[3]).toBe(255);
    expect(mPx[7]).toBe(0);
  });

  it('upgrades deferred image/x-jbig2 PDF assets via upgradeLegacyMediaAssets', async () => {
    const wasm = loadWasmMediaSync()!;
    const stream = syntheticJbig2Stream();
    const packed = packJbig2PdfAsset(stream);
    const doc = {
      format: 'pdf' as const,
      metadata: { title: 't' },
      diagnostics: [],
      assets: {
        j1: { id: 'j1', mimeType: 'image/x-jbig2', bytes: packed },
      },
      pages: [],
    };
    const upgraded = await upgradeLegacyMediaAssets(doc, { wasmMedia: wasm });
    expect(upgraded.assets.j1?.mimeType).toBe('image/png');
    expect([...upgraded.assets.j1!.bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it('upgrades real ieee WMF clip art to SVG', async () => {
    expect(existsSync(ieeeDocxPath)).toBe(true);
    const wmf = extractZipEntry(readFileSync(ieeeDocxPath), 'word/media/image4.wmf');
    expect(isWmfBytes(wmf)).toBe(true);
    const wasm = loadWasmMediaSync()!;
    const upgraded = await parseDocumentAsync(buildDocxWmf(wmf), { wasmMedia: wasm });
    const asset = Object.values(upgraded.assets)[0]!;
    expect(asset.mimeType).toBe('image/svg+xml');
    const svg = new TextDecoder().decode(asset.bytes);
    expect(svg).toContain('<svg');
    expect(svg).not.toContain('<script');
    expect(decodeWmfToSvg(wmf)).toContain('<svg');
  });

  it('decodes real PDF.js JPXDecode fixtures via @office-document-viewer/wasm-jpx', () => {
    for (const file of ['jpx_smaskindata.pdf', 'jpx_subsampling.pdf']) {
      const pdfPath = resolve(PDFJS, file);
      expect(existsSync(pdfPath)).toBe(true);
      const doc = parsePdf(new Uint8Array(readFileSync(pdfPath))) as PdfDocumentIR;
      const images = doc.pages.flatMap((p) => p.images);
      expect(images).toHaveLength(4);
      for (const img of images) {
        const asset = doc.assets[img.assetId]!;
        expect(asset.mimeType).toBe('image/png');
        expect([...asset.bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      }
    }
  });
});