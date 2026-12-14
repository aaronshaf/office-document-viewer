import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, parseXml, transcodeMetafileToSvg, type BlockNode, type FlowDocumentIR, type InlineNode } from '../../src/index.js';

const ACADEMIC = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus/academic');

// ---------------------------------------------------------------------------------------------
// Synthetic payload builders
// ---------------------------------------------------------------------------------------------

class Buf {
  readonly bytes: number[] = [];
  u8(v: number): this {
    this.bytes.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v).u8(v >> 8);
  }
  u32(v: number): this {
    return this.u16(v & 0xffff).u16(v >>> 16);
  }
  i16(v: number): this {
    return this.u16(v & 0xffff);
  }
  i32(v: number): this {
    return this.u32(v >>> 0);
  }
  raw(b: ArrayLike<number>): this {
    for (let i = 0; i < b.length; i++) this.u8(b[i]!);
    return this;
  }
  get length(): number {
    return this.bytes.length;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

function wmfRecord(fn: number, params: Buf | number[] = []): Buf {
  const body = params instanceof Buf ? params.bytes : params;
  const padded = body.length % 2 === 0 ? body : [...body, 0];
  return new Buf().u32((6 + padded.length) / 2).u16(fn).raw(padded);
}

function wmf(records: Buf[], placeable = true): Uint8Array {
  const body = new Buf();
  for (const r of records) body.raw(r.bytes);
  body.raw(wmfRecord(0).bytes);
  const header = new Buf().u16(1).u16(9).u16(0x0300).u32((18 + body.length) / 2).u16(1).u32(0).u16(0);
  const out = new Buf();
  if (placeable) out.u32(0x9ac6cdd7).u16(0).i16(0).i16(0).i16(1000).i16(500).u16(1000).u32(0).u16(0);
  return out.raw(header.bytes).raw(body.bytes).done();
}

const colorRef = (r: number, g: number, b: number): number => (b << 16) | (g << 8) | r;

function emfRecord(type: number, payload: Buf = new Buf()): Buf {
  const total = 8 + payload.length;
  const pad = (4 - (total % 4)) % 4;
  return new Buf().u32(type).u32(total + pad).raw(payload.bytes).raw(new Array(pad).fill(0));
}

function emf(records: Buf[], bounds: [number, number, number, number] = [0, 0, 999, 499]): Uint8Array {
  const header = new Buf()
    .i32(bounds[0]).i32(bounds[1]).i32(bounds[2]).i32(bounds[3])
    .i32(0).i32(0).i32(26458).i32(13229) // frame in 0.01 mm
    .u32(0x464d4520).u32(0x10000).u32(0).u32(1).u16(1).u16(0).u32(0).u32(0).u32(0)
    .i32(1000).i32(500).i32(265).i32(132);
  const first = emfRecord(1, header);
  const body = new Buf().raw(first.bytes);
  for (const r of records) body.raw(r.bytes);
  body.raw(emfRecord(14, new Buf().u32(0).u32(0).u32(0)).bytes);
  const bytes = body.done();
  new DataView(bytes.buffer).setUint32(48, bytes.length, true);
  return bytes;
}

const text = (u8: Uint8Array | undefined): string => (u8 === undefined ? '' : strFromU8(u8));

// ---------------------------------------------------------------------------------------------

describe('transcodeMetafileToSvg — WMF', () => {
  it('replays pens, brushes, shapes and text from a placeable WMF', () => {
    const bytes = wmf([
      wmfRecord(0x020b, [0, 0, 0, 0]),
      wmfRecord(0x020c, new Buf().i16(500).i16(1000)),
      wmfRecord(0x02fa, new Buf().u16(0).i16(3).i16(0).u32(colorRef(255, 0, 0))),
      wmfRecord(0x02fc, new Buf().u16(0).u32(colorRef(0, 128, 255)).u16(0)),
      wmfRecord(0x012d, new Buf().u16(0)),
      wmfRecord(0x012d, new Buf().u16(1)),
      wmfRecord(0x041b, new Buf().i16(400).i16(900).i16(100).i16(100)),
      wmfRecord(0x0418, new Buf().i16(300).i16(600).i16(200).i16(300)),
      wmfRecord(0x0214, new Buf().i16(10).i16(20)),
      wmfRecord(0x0213, new Buf().i16(100).i16(200)),
      wmfRecord(0x0213, new Buf().i16(150).i16(250)),
      wmfRecord(0x0324, new Buf().i16(3).i16(0).i16(0).i16(50).i16(0).i16(25).i16(40)),
      wmfRecord(0x0325, new Buf().i16(2).i16(0).i16(0).i16(80).i16(80)),
      wmfRecord(0x061c, new Buf().i16(20).i16(30).i16(480).i16(480).i16(400).i16(400)),
      wmfRecord(0x0209, new Buf().u32(colorRef(0, 0, 0))),
      wmfRecord(0x0521, new Buf().i16(5).raw([...'a<b&c'].map((c) => c.charCodeAt(0))).u8(0).i16(100).i16(50)),
    ]);
    const svg = text(transcodeMetafileToSvg(bytes, 'image/x-wmf'));
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 500"')).toBe(true);
    expect(svg).toContain('<rect x="100" y="100" width="800" height="300" fill="#0080ff" stroke="#ff0000" stroke-width="3"/>');
    expect(svg).toContain('<ellipse');
    expect(svg).toContain('<polygon');
    expect(svg).toContain('<polyline');
    expect(svg).toContain('rx="15" ry="10"');
    // MoveTo/LineTo runs coalesce into a single path.
    expect(svg).toContain('d="M20 10 L200 100 L250 150"');
    expect(svg).toContain('>a&lt;b&amp;c</text>');
    expect(svg).not.toMatch(/<script|javascript:|href=/i);
  });

  it('wraps an uncompressed DIB as a BMP data URI image and rejects compressed or oversized DIBs', () => {
    const dib = new Buf().u32(40).i32(2).i32(2).u16(1).u16(24).u32(0).u32(16).i32(0).i32(0).u32(0).u32(0);
    dib.raw(new Array(16).fill(0x80)); // 2 rows * stride 8
    const rec = (d: Buf, compression = 0): Buf => {
      const copy = new Buf().raw(d.bytes);
      copy.bytes[16] = compression;
      return wmfRecord(0x0f43, new Buf().u32(0xcc0020).u16(0).i16(2).i16(2).i16(0).i16(0).i16(100).i16(100).i16(10).i16(10).raw(copy.bytes));
    };
    const ok = text(transcodeMetafileToSvg(wmf([rec(dib), wmfRecord(0x041b, new Buf().i16(1).i16(1).i16(0).i16(0))])));
    expect(ok).toMatch(/<image x="10" y="10" width="100" height="100" [^>]*href="data:image\/bmp;base64,Qk[A-Za-z0-9+/=]+"/);
    const compressed = text(transcodeMetafileToSvg(wmf([rec(dib, 1), wmfRecord(0x041b, new Buf().i16(1).i16(1).i16(0).i16(0))])));
    expect(compressed).not.toContain('<image');
    const huge = new Buf().u32(40).i32(5000).i32(5000).u16(1).u16(32).u32(0).u32(0).i32(0).i32(0).u32(0).u32(0);
    huge.raw(new Array(64).fill(0));
    const big = text(transcodeMetafileToSvg(wmf([rec(huge), wmfRecord(0x041b, new Buf().i16(1).i16(1).i16(0).i16(0))])));
    expect(big).not.toContain('<image');
  });

  it('decodes a non-placeable WMF and caps the number of records', () => {
    const rects = Array.from({ length: 50_100 }, () => wmfRecord(0x041b, new Buf().i16(5).i16(5).i16(0).i16(0)));
    const svg = text(transcodeMetafileToSvg(wmf(rects, false)));
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="')).toBe(true);
    // Output elements are capped at 10,000 regardless of how many records are accepted.
    expect((svg.match(/<rect /g) ?? []).length).toBeLessThanOrEqual(10_000);
    expect((svg.match(/<rect /g) ?? []).length).toBeGreaterThan(9_000);
  });

  it('sanitizes hostile font names and text, and survives truncation', () => {
    const face = '"/><script>alert(1)</script>';
    const logfont = new Buf().i16(-20).i16(0).i16(0).i16(0).i16(400).u8(0).u8(0).u8(0).u8(0).u8(0).u8(0).u8(0).u8(0);
    logfont.raw([...face].map((c) => c.charCodeAt(0)));
    while (logfont.length < 18 + 32) logfont.u8(0);
    const hostile = '<script>x</script>onload="1"';
    const bytes = wmf([
      wmfRecord(0x02fb, logfont),
      wmfRecord(0x012d, new Buf().u16(0)),
      wmfRecord(0x0521, new Buf().i16(hostile.length).raw([...hostile].map((c) => c.charCodeAt(0))).u8(0).i16(100).i16(50)),
      wmfRecord(0x041b, new Buf().i16(9).i16(9).i16(1).i16(1)),
    ]);
    const svg = text(transcodeMetafileToSvg(bytes));
    expect(svg).toContain('<text');
    expect(svg).not.toContain('<script');
    expect(svg).toContain('&lt;script&gt;x&lt;/script&gt;onload=&quot;1&quot;');
    expect(transcodeMetafileToSvg(bytes.subarray(0, bytes.length - 11))).toBeDefined();
  });
});

describe('transcodeMetafileToSvg — EMF', () => {
  it('replays shapes, pens, brushes, text and polypolygons from an EMF', () => {
    const rect = (type: number, l: number, t: number, r: number, b: number): Buf => emfRecord(type, new Buf().i32(l).i32(t).i32(r).i32(b));
    const poly16 = (type: number, pts: Array<[number, number]>): Buf => {
      const p = new Buf().i32(0).i32(0).i32(100).i32(100).u32(pts.length);
      for (const [x, y] of pts) p.i16(x).i16(y);
      return emfRecord(type, p);
    };
    const faceUtf16 = (s: string): number[] => {
      const out: number[] = [];
      for (let i = 0; i < 32; i++) {
        const c = i < s.length ? s.charCodeAt(i) : 0;
        out.push(c & 0xff, c >> 8);
      }
      return out;
    };
    const str = 'Hi & <you>';
    const strBytes: number[] = [];
    for (const ch of str) strBytes.push(ch.charCodeAt(0), 0);
    while (strBytes.length % 4) strBytes.push(0);
    const exttext = new Buf()
      .i32(0).i32(0).i32(0).i32(0) // bounds
      .u32(1).u32(0).u32(0) // graphics mode, exScale, eyScale
      .i32(300).i32(400) // reference
      .u32(str.length).u32(76).u32(0) // chars, offString (from record start), options
      .i32(0).i32(0).i32(0).i32(0) // rcl
      .u32(0) // offDx
      .raw(strBytes);
    const polypoly = new Buf().i32(0).i32(0).i32(0).i32(0).u32(2).u32(7).u32(3).u32(4);
    for (const [x, y] of [[0, 0], [90, 0], [45, 90], [10, 10], [30, 10], [30, 30], [10, 30]] as const) polypoly.i16(x).i16(y);
    const bytes = emf([
      emfRecord(38, new Buf().u32(1).u32(0).i32(2).i32(0).u32(colorRef(10, 20, 30))),
      emfRecord(39, new Buf().u32(2).u32(0).u32(colorRef(250, 240, 230)).u32(0)),
      emfRecord(82, new Buf().u32(3).i32(-24).i32(0).i32(0).i32(0).i32(700).u8(1).u8(0).u8(0).u8(0).u8(0).u8(0).u8(0).u8(0).raw(faceUtf16('Times New Roman'))),
      emfRecord(37, new Buf().u32(1)),
      emfRecord(37, new Buf().u32(2)),
      emfRecord(37, new Buf().u32(3)),
      emfRecord(24, new Buf().u32(colorRef(255, 0, 255))),
      rect(43, 10, 20, 210, 120),
      rect(42, 300, 100, 500, 200),
      emfRecord(44, new Buf().i32(600).i32(100).i32(800).i32(200).i32(40).i32(20)),
      emfRecord(27, new Buf().i32(0).i32(0)),
      emfRecord(54, new Buf().i32(100).i32(100)),
      emfRecord(54, new Buf().i32(200).i32(50)),
      poly16(86, [[0, 0], [50, 0], [25, 40]]),
      poly16(87, [[5, 5], [60, 60]]),
      emfRecord(3, new Buf().i32(0).i32(0).i32(0).i32(0).u32(3).i32(700).i32(300).i32(750).i32(300).i32(725).i32(350)),
      emfRecord(2, new Buf().i32(0).i32(0).i32(0).i32(0).u32(4).i32(0).i32(0).i32(10).i32(50).i32(60).i32(50).i32(70).i32(0)),
      emfRecord(91, polypoly),
      emfRecord(84, exttext),
    ]);
    const svg = text(transcodeMetafileToSvg(bytes, 'image/x-emf'));
    expect(svg.slice(0, 160)).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 1000 500" width="999.9\d" height="499.9\d">/);
    expect(svg).toContain('<rect x="10" y="20" width="200" height="100" fill="#faf0e6" stroke="#0a141e" stroke-width="2"/>');
    expect(svg).toContain('<ellipse cx="400" cy="150" rx="100" ry="50"');
    expect(svg).toContain('rx="20" ry="10"');
    expect(svg).toContain('d="M0 0 L100 100 L200 50"');
    expect(svg).toContain('<polygon points="0,0 50,0 25,40"');
    expect(svg).toContain('<polyline points="5,5 60,60"');
    expect(svg).toContain('<polygon points="700,300 750,300 725,350"');
    expect(svg).toContain('C10 50 60 50 70 0');
    expect(svg).toContain('d="M0 0 L90 0 L45 90 Z M10 10 L30 10 L30 30 L10 30 Z"');
    expect(svg).toContain('font-family="Times New Roman, serif" font-size="24" font-weight="bold" font-style="italic" fill="#ff00ff"');
    expect(svg).toContain('>Hi &amp; &lt;you&gt;</text>');
  });

  it('applies window extents as the viewBox and supports stock objects', () => {
    const bytes = emf([
      emfRecord(10, new Buf().i32(0).i32(0)),
      emfRecord(9, new Buf().i32(2000).i32(1000)),
      emfRecord(37, new Buf().u32(0x80000005)), // NULL_BRUSH
      emfRecord(37, new Buf().u32(0x80000008)), // NULL_PEN
      emfRecord(43, new Buf().i32(0).i32(0).i32(2000).i32(1000)),
      emfRecord(37, new Buf().u32(0x80000007)), // BLACK_PEN
      emfRecord(42, new Buf().i32(10).i32(10).i32(30).i32(30)),
    ]);
    const svg = text(transcodeMetafileToSvg(bytes));
    expect(svg).toContain('viewBox="0 0 2000 1000"');
    expect(svg).toContain('fill="none" stroke="none"');
    expect(svg).toContain('stroke="#000000"');
  });

  it('survives a trailing record whose declared size runs past the buffer', () => {
    const good = emf([emfRecord(43, new Buf().i32(1).i32(1).i32(9).i32(9))]);
    const eofStart = good.length - 20;
    const bad = new Uint8Array(eofStart + 8);
    bad.set(good.subarray(0, eofStart));
    new DataView(bad.buffer).setUint32(eofStart, 43, true);
    new DataView(bad.buffer).setUint32(eofStart + 4, 0xfffffff0, true);
    expect(text(transcodeMetafileToSvg(bad))).toContain('<rect');
  });
});

describe('transcodeMetafileToSvg — rejection and fuzzing', () => {
  it('returns undefined for empty, unrecognised, header-only and wrong-magic inputs', () => {
    expect(transcodeMetafileToSvg(new Uint8Array(0))).toBeUndefined();
    expect(transcodeMetafileToSvg(new Uint8Array(200))).toBeUndefined();
    expect(transcodeMetafileToSvg(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeUndefined();
    expect(transcodeMetafileToSvg(wmf([]))).toBeUndefined(); // draws nothing
    expect(transcodeMetafileToSvg(emf([]))).toBeUndefined();
  });

  it('never throws on random mutations of valid WMF/EMF payloads', () => {
    const seeds = [
      wmf([wmfRecord(0x041b, new Buf().i16(400).i16(900).i16(100).i16(100)), wmfRecord(0x0324, new Buf().i16(3).i16(0).i16(0).i16(50).i16(0).i16(25).i16(40))]),
      emf([emfRecord(43, new Buf().i32(10).i32(20).i32(210).i32(120)), emfRecord(86, new Buf().i32(0).i32(0).i32(1).i32(1).u32(2).i16(0).i16(0).i16(9).i16(9))]),
    ];
    let state = 0x12345678;
    const rnd = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
    for (const seed of seeds) {
      for (let i = 0; i < 400; i++) {
        const copy = Uint8Array.from(seed);
        const flips = 1 + Math.floor(rnd() * 8);
        for (let f = 0; f < flips; f++) copy[Math.floor(rnd() * copy.length)] = Math.floor(rnd() * 256);
        const cut = rnd() < 0.3 ? copy.subarray(0, Math.floor(rnd() * copy.length)) : copy;
        const out = transcodeMetafileToSvg(cut);
        if (out !== undefined) {
          const svg = strFromU8(out);
          expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="')).toBe(true);
          expect(svg).not.toMatch(/NaN|Infinity|<script|javascript:/);
        }
      }
    }
  });
});

describe('docx integration — corpus metafiles', () => {
  const files = ['bme-engineering-thesis.docx', 'ieee-transactions-two-column.docx', 'lo-docx-embedded-chart.docx'];
  for (const name of files) {
    const path = resolve(ACADEMIC, name);
    it.skipIf(!existsSync(path))(`${name}: metafile parts either transcode cleanly to SVG assets or are left untouched`, () => {
      const bytes = new Uint8Array(readFileSync(path));
      const zip = unzipSync(bytes);
      const metafiles = Object.keys(zip).filter((k) => /\.(wmf|emf)$/i.test(k));
      const doc = parseDocument(bytes) as FlowDocumentIR;
      const report: string[] = [];
      for (const part of metafiles) {
        const svg = transcodeMetafileToSvg(zip[part]!);
        report.push(`${part}: ${svg === undefined ? 'NOT transcoded' : `SVG ${svg.length} bytes`}`);
        if (svg !== undefined) {
          const root = parseXml(strFromU8(svg)); // strict XML parse: the output must be well-formed
          expect(root.localName).toBe('svg');
          expect(strFromU8(svg)).not.toMatch(/NaN|Infinity|<script|javascript:|href="https?:/i);
        }
        const asset = doc.assets[`img:${part}`];
        if (asset !== undefined) {
          if (svg === undefined) expect(asset.mimeType).toMatch(/wmf|emf/);
          else expect(asset.mimeType).toBe('image/svg+xml');
        }
      }
      console.info(`[metafile-corpus] ${name} -> ${metafiles.length === 0 ? 'no metafile parts' : report.join('; ')}`);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Synthetic DOCX wiring: drawing / VML picture / OLE preview all go through the transcoder
// ---------------------------------------------------------------------------------------------

const NSW = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const NSR = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NSA = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NSWP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const NSPIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const NSV = 'urn:schemas-microsoft-com:vml';
const NSO = 'urn:schemas-microsoft-com:office:office';
const RELNS = 'http://schemas.openxmlformats.org/package/2006/relationships';

function docxWith(body: string, media: Record<string, Uint8Array>, relTarget: string): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${NSW}" xmlns:r="${NSR}" xmlns:wp="${NSWP}" xmlns:a="${NSA}" xmlns:pic="${NSPIC}" xmlns:v="${NSV}" xmlns:o="${NSO}"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${RELNS}"><Relationship Id="rId1" Type="${NSR}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${RELNS}"><Relationship Id="rId9" Type="${NSR}/image" Target="${relTarget}"/></Relationships>`),
    ...media,
  });
}

function allInlines(doc: FlowDocumentIR): InlineNode[] {
  const out: InlineNode[] = [];
  const walk = (blocks: readonly BlockNode[]): void => {
    for (const b of blocks) {
      if (b.kind === 'paragraph') out.push(...b.children);
      else if (b.kind === 'table') for (const row of b.rows) for (const cell of row.cells) walk(cell.blocks);
    }
  };
  for (const section of doc.sections) walk(section.blocks);
  return out;
}

describe('docx metafile wiring', () => {
  const emfBytes = emf([emfRecord(43, new Buf().i32(10).i32(20).i32(210).i32(120))]);
  const wmfBytes = wmf([wmfRecord(0x041b, new Buf().i16(400).i16(900).i16(100).i16(100))]);

  const inlineDrawing = `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1270000" cy="635000"/><wp:docPr id="1" name="Pic"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rId9"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  const vmlPicture = `<w:p><w:r><w:pict><v:shape style="width:50pt;height:20pt"><v:imagedata r:id="rId9" o:title="t"/></v:shape></w:pict></w:r></w:p>`;
  const oleObject = `<w:p><w:r><w:object><v:shape style="width:77.25pt;height:50.25pt"><v:imagedata r:id="rId9"/></v:shape><o:OLEObject Type="Embed" ProgID="Equation.3"/></w:object></w:r></w:p>`;

  const cases: ReadonlyArray<readonly [string, string, string, Uint8Array]> = [
    ['inline drawing (EMF)', inlineDrawing, 'media/image1.emf', emfBytes],
    ['inline drawing (WMF)', inlineDrawing, 'media/image1.wmf', wmfBytes],
    ['VML picture (WMF)', vmlPicture, 'media/image1.wmf', wmfBytes],
    ['OLE preview (EMF)', oleObject, 'media/image1.emf', emfBytes],
    ['OLE preview (WMF)', oleObject, 'media/image1.wmf', wmfBytes],
  ];
  for (const [label, body, target, bytes] of cases) {
    it(`${label} becomes an ImageNode backed by an image/svg+xml asset`, () => {
      const doc = parseDocument(docxWith(body, { [`word/${target}`]: bytes }, target)) as FlowDocumentIR;
      const image = allInlines(doc).find((n) => n.kind === 'image');
      expect(image).toBeDefined();
      const asset = doc.assets[(image as { assetId: string }).assetId]!;
      expect(asset.mimeType).toBe('image/svg+xml');
      expect(strFromU8(asset.bytes)).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="/);
      expect(doc.diagnostics.some((d) => d.code === 'LEGACY_OLE_OBJECT')).toBe(false);
    });
  }

  it('keeps the original bytes and LEGACY_OLE_OBJECT diagnostic when the metafile cannot be transcoded', () => {
    const junk = Uint8Array.from([1, 0, 0, 0, 0x6c, 0, 0, 0]);
    const doc = parseDocument(docxWith(oleObject, { 'word/media/image1.emf': junk }, 'media/image1.emf')) as FlowDocumentIR;
    expect(allInlines(doc).some((n) => n.kind === 'image')).toBe(false);
    expect(doc.diagnostics.some((d) => d.code === 'LEGACY_OLE_OBJECT')).toBe(true);
    const asset = Object.values(doc.assets)[0];
    if (asset !== undefined) expect(asset.mimeType).toMatch(/emf/);
  });
});
