import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readArchive } from '../src/archive/zip.js';
import { DocumentParseError } from '../src/errors.js';
import {
  inspectIworkArchive,
  loadIworkGraph,
} from '../src/formats/iwork/container.js';
import {
  decodeProtoFields,
  getBool,
  getDouble,
  getField,
  getFields,
  getFloat,
  getInt,
  getRefId,
  getString,
  getUint,
  parseIwaArchives,
  readFloat32,
  readFloat64,
  readSignedVarint32,
  readVarint,
} from '../src/formats/iwork/protobuf.js';
import { decodeIwaStream, decodeSnappyBlock } from '../src/formats/iwork/snappy.js';
import {
  IWORK_MESSAGE_TYPES,
  parseTsdFill,
  parseTsdGeometry,
  parseTsdImageDataRef,
  parseTsdPathToSvg,
  parseTsdStroke,
  parseTspColor,
  parseTstTable,
} from '../src/formats/iwork/tsd.js';

// --- Minimal protobuf & Snappy test encoders (self-contained fixtures) ---

function encodeVarint(val: bigint | number): number[] {
  let n = typeof val === 'bigint' ? val : BigInt(val >>> 0);
  const out: number[] = [];
  while (n >= 0x80n) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
  return out;
}

function encodeSignedVarint(val: number): number[] {
  return encodeVarint(BigInt.asUintN(64, BigInt(val)));
}

function fVarint(fieldNumber: number, val: bigint | number): number[] {
  return [...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(val)];
}

function fFloat(fieldNumber: number, val: number): number[] {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setFloat32(0, val, true);
  return [...encodeVarint((fieldNumber << 3) | 5), ...buf];
}

function fDouble(fieldNumber: number, val: number): number[] {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setFloat64(0, val, true);
  return [...encodeVarint((fieldNumber << 3) | 1), ...buf];
}

function fBytes(fieldNumber: number, data: Uint8Array | number[]): number[] {
  return [...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(data.length), ...data];
}

function fString(fieldNumber: number, text: string): number[] {
  return fBytes(fieldNumber, strToU8(text));
}

function fRef(fieldNumber: number, id: number): number[] {
  return fBytes(fieldNumber, fVarint(1, id));
}

function concatBytes(...parts: (Uint8Array | number[])[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/** Encodes raw bytes as a single literal Snappy block (supporting >60 byte literals). */
function encodeSnappyLiteralBlock(payload: Uint8Array): Uint8Array {
  const header = encodeVarint(payload.length);
  if (payload.length === 0) return new Uint8Array(header);
  const lenMinusOne = payload.length - 1;
  if (lenMinusOne < 60) {
    return concatBytes(header, [(lenMinusOne << 2) | 0], payload);
  }
  const extra: number[] = [];
  let rem = lenMinusOne;
  while (rem > 0) {
    extra.push(rem & 0xff);
    rem >>>= 8;
  }
  return concatBytes(header, [((59 + extra.length) << 2) | 0], extra, payload);
}

function encodeIwaArchiveFrame(
  identifier: number,
  messages: readonly { type: number; bytes: Uint8Array; version?: number }[],
): Uint8Array {
  const messageInfoBytes: number[] = [];
  const payloadParts: Uint8Array[] = [];
  for (const msg of messages) {
    const mi = [
      ...fVarint(1, msg.type),
      ...fVarint(2, msg.version ?? 1),
      ...fVarint(3, msg.bytes.length),
    ];
    messageInfoBytes.push(...fBytes(2, mi));
    payloadParts.push(msg.bytes);
  }
  const archiveInfo = new Uint8Array([...fVarint(1, identifier), ...messageInfoBytes]);
  return concatBytes(encodeVarint(archiveInfo.length), archiveInfo, ...payloadParts);
}

function wrapIwaSnappyChunk(uncompressed: Uint8Array): Uint8Array {
  const block = encodeSnappyLiteralBlock(uncompressed);
  const len = block.length;
  return concatBytes([0x00, len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff], block);
}

const MINIMAL_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const MINIMAL_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

describe('iWork Snappy & IWA stream framing', () => {
  it('decodes literals (short and extended) and 1-, 2-, and 4-byte copies including overlapping RLE', () => {
    // 1. Short literal "AB" + overlapping RLE copy (offset=2, len=8) -> "ABABABABAB" (10 bytes)
    // tag 00 for len=2: ((2-1)<<2)|0 = 0x04
    // tag 01 for len=8, offset=2: len-4=4 -> ((4)<<2)|1 = 0x11, offset byte=2
    const rleBlock = new Uint8Array([10, 0x04, 0x41, 0x42, 0x11, 0x02]);
    expect(strToU8('ABABABABAB')).toEqual(decodeSnappyBlock(rleBlock));

    // 2. Extended literal (70 bytes) + 2-byte offset copy + 4-byte offset copy
    const lit70 = new Uint8Array(70);
    for (let i = 0; i < 70; i++) lit70[i] = 65 + (i % 26);
    // tag 00 with 1 extra length byte: (60<<2)|0 = 0xf0, extra = 69 (70-1)
    // 2-byte copy: len=5 -> ((5-1)<<2)|2 = 0x12, offset=70 (0x46, 0x00)
    // 4-byte copy: len=4 -> ((4-1)<<2)|3 = 0x0f, offset=75 (0x4b, 0x00, 0x00, 0x00)
    const block = concatBytes(
      [79, 0xf0, 69],
      lit70,
      [0x12, 0x46, 0x00],
      [0x0f, 0x4b, 0x00, 0x00, 0x00],
    );
    const decoded = decodeSnappyBlock(block);
    expect(decoded.length).toBe(79);
    expect(decoded.subarray(0, 70)).toEqual(lit70);
    expect(decoded.subarray(70, 75)).toEqual(lit70.subarray(0, 5));
    expect(decoded.subarray(75, 79)).toEqual(lit70.subarray(0, 4));
  });

  it('enforces maxOutputBytes decompression bomb guard and rejects corrupt offsets', () => {
    // Varint declaring 1000 bytes
    const bomb = new Uint8Array([...encodeVarint(1000), 0x00, 0x41]);
    expect(() => decodeSnappyBlock(bomb, 512)).toThrowError(DocumentParseError);
    try {
      decodeSnappyBlock(bomb, 512);
    } catch (err) {
      expect((err as DocumentParseError).code).toBe('ZIP_LIMIT_EXCEEDED');
    }

    // Invalid copy offset beyond outPos
    const badOffset = new Uint8Array([6, 0x00, 0x41, 0x05, 0x05]); // 1 byte literal 'A', copy offset=5
    expect(() => decodeSnappyBlock(badOffset)).toThrowError(DocumentParseError);
  });

  it('decodes multi-chunk IWA streams, uncompressed chunks, and trailing zero padding', () => {
    const part1 = strToU8('Hello ');
    const part2 = strToU8('iWork!');
    const snappy1 = encodeSnappyLiteralBlock(part1);
    const stream = concatBytes(
      [0x00, snappy1.length & 0xff, (snappy1.length >> 8) & 0xff, (snappy1.length >> 16) & 0xff],
      snappy1,
      // Uncompressed chunk type 0x01
      [0x01, part2.length & 0xff, 0, 0],
      part2,
      // Trailing zero padding
      [0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    );
    const decoded = decodeIwaStream(stream);
    expect(new TextDecoder().decode(decoded)).toBe('Hello iWork!');

    // Unsupported chunk type throws DocumentParseError
    expect(() => decodeIwaStream(new Uint8Array([0xff, 0x02, 0x00, 0x00, 0x01, 0x02]))).toThrowError(
      DocumentParseError,
    );
  });
});

describe('Protobuf wire decoder & ArchiveInfo framer', () => {
  it('decodes primitives, unknown fields, and bails cleanly on deprecated groups / truncation', () => {
    const msg = new Uint8Array([
      ...fVarint(1, 42),
      ...encodeVarint((2 << 3) | 0),
      ...encodeSignedVarint(-7),
      ...fVarint(3, 1), // bool true
      ...fFloat(4, 12.5),
      ...fDouble(5, -3.25),
      ...fString(6, 'Keynote'),
      ...fRef(7, 9001),
      ...fVarint(99, 12345), // unknown field
    ]);

    const fields = decodeProtoFields(msg);
    expect(getUint(fields, 1)).toBe(42);
    expect(getInt(fields, 2)).toBe(-7);
    expect(getBool(fields, 3)).toBe(true);
    expect(getFloat(fields, 4)).toBeCloseTo(12.5, 5);
    expect(getDouble(fields, 5)).toBeCloseTo(-3.25, 10);
    expect(getString(fields, 6)).toBe('Keynote');
    expect(getRefId(fields, 7)).toBe(9001);
    expect(getField(fields, 99)?.varint).toBe(12345n);
    expect(getFields(fields, 1)).toHaveLength(1);

    const v = readVarint(new Uint8Array(encodeVarint(300)));
    expect(v.value).toBe(300n);
    const sv = readSignedVarint32(new Uint8Array(encodeSignedVarint(-42)));
    expect(sv.value).toBe(-42);

    const fBuf = new Uint8Array(4);
    new DataView(fBuf.buffer).setFloat32(0, 1.5, true);
    expect(readFloat32(fBuf)).toBeCloseTo(1.5, 6);
    const dBuf = new Uint8Array(8);
    new DataView(dBuf.buffer).setFloat64(0, 9.75, true);
    expect(readFloat64(dBuf)).toBeCloseTo(9.75, 12);

    // Deprecated group wireType 3 must bail cleanly
    expect(() => decodeProtoFields(new Uint8Array([(1 << 3) | 3]))).toThrowError(DocumentParseError);
    // Deprecated group wireType 4 must bail cleanly
    expect(() => decodeProtoFields(new Uint8Array([(1 << 3) | 4]))).toThrowError(DocumentParseError);
    // Truncated length-delimited field
    expect(() => decodeProtoFields(new Uint8Array([(1 << 3) | 2, 10, 1, 2]))).toThrowError(DocumentParseError);
  });

  it('parses ArchiveInfo / MessageInfo frames into IwaArchiveObject[]', () => {
    const obj1 = encodeIwaArchiveFrame(1, [
      { type: 10000, bytes: new Uint8Array([...fRef(2, 55)]) },
    ]);
    const obj55 = encodeIwaArchiveFrame(55, [
      { type: 2001, bytes: new Uint8Array([...fString(3, 'Hello Pages')]) },
    ]);
    const objs = parseIwaArchives(concatBytes(obj1, obj55));
    expect(objs).toHaveLength(2);
    expect(objs[0]!.identifier).toBe(1);
    expect(objs[0]!.messages[0]!.type).toBe(10000);
    expect(getRefId(objs[0]!.messages[0]!.fields, 2)).toBe(55);
    expect(objs[1]!.identifier).toBe(55);
    expect(getString(objs[1]!.messages[0]!.fields, 3)).toBe('Hello Pages');
  });
});

describe('iWork container inspection and object graph loading', () => {
  it('loads flat IWA Pages package with Metadata.iwa media mapping and XML plist metadata', () => {
    const docIwa = wrapIwaSnappyChunk(
      encodeIwaArchiveFrame(1, [{ type: IWORK_MESSAGE_TYPES.TP_DOCUMENT, bytes: new Uint8Array(fVarint(1, 1)) }]),
    );
    const dataInfo = new Uint8Array([
      ...fVarint(1, 42),
      ...fString(3, 'logo.png'),
      ...fString(4, 'logo-42.png'),
    ]);
    const metaIwa = wrapIwaSnappyChunk(
      encodeIwaArchiveFrame(2, [
        { type: IWORK_MESSAGE_TYPES.TSP_PACKAGE_METADATA, bytes: new Uint8Array(fBytes(4, dataInfo)) },
      ]),
    );
    const propsPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>fileFormatVersion</key><string>2.0.24</string>
  <key>title</key><string>Synthetic Pages</string>
</dict></plist>`;
    const buildPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><array><string>M11.2-7032.0.145-1</string></array></plist>`;

    const zipBytes = zipSync({
      'Index/Document.iwa': docIwa,
      'Index/Metadata.iwa': metaIwa,
      'Data/logo-42.png': MINIMAL_PNG,
      'Metadata/DocumentIdentifier': strToU8('UUID-123'),
      'Metadata/Properties.plist': strToU8(propsPlist),
      'Metadata/BuildVersionHistory.plist': strToU8(buildPlist),
      'preview.jpg': MINIMAL_JPEG,
    });

    const archive = readArchive(zipBytes);
    const inspection = inspectIworkArchive(archive);
    expect(inspection.era).toBe('iwork-13-iwa');
    expect(inspection.encrypted).toBe(false);

    const graph = loadIworkGraph(archive);
    expect(graph.era).toBe('iwork-13-iwa');
    expect(graph.app).toBe('pages');
    expect(graph.rootId).toBe(1);
    expect(graph.objects.size).toBe(2);
    expect(graph.mediaById.get(42)?.mimeType).toBe('image/png');
    expect(graph.mediaById.get(42)?.fileName).toBe('logo-42.png');
    expect(graph.mediaByName.get('Data/logo-42.png')).toEqual(MINIMAL_PNG);
    expect(graph.metadata.title).toBe('Synthetic Pages');
    expect(graph.metadata.officeVersion).toBe('2.0.24');
    expect(graph.metadata.application).toBe('M11.2-7032.0.145-1');
    expect(graph.previewImage?.mimeType).toBe('image/jpeg');
  });

  it('handles package-prefixed Keynote 2018 nested Index.zip', () => {
    const docIwa = wrapIwaSnappyChunk(
      encodeIwaArchiveFrame(1, [{ type: IWORK_MESSAGE_TYPES.KN_DOCUMENT, bytes: new Uint8Array(fRef(2, 10)) }]),
    );
    const slideIwa = wrapIwaSnappyChunk(
      encodeIwaArchiveFrame(10, [{ type: IWORK_MESSAGE_TYPES.KN_SLIDE, bytes: new Uint8Array(fString(1, 'Slide 1')) }]),
    );
    const innerIndexZip = zipSync({
      'Index/Document.iwa': docIwa,
      'Index/Slide-10.iwa': slideIwa,
    });
    const outerZip = zipSync({
      'Presentation.key/Index.zip': innerIndexZip,
      'Presentation.key/Metadata/DocumentIdentifier': strToU8('KEY-UUID'),
    });

    const archive = readArchive(outerZip);
    const inspection = inspectIworkArchive(archive);
    expect(inspection.era).toBe('iwork-18-indexzip');
    expect(inspection.app).toBe('key');
    expect(inspection.packagePrefix).toBe('Presentation.key/');

    const graph = loadIworkGraph(archive);
    expect(graph.app).toBe('key');
    expect(graph.objects.get(10)?.messages[0]?.type).toBe(IWORK_MESSAGE_TYPES.KN_SLIDE);
  });

  it("handles legacy iWork '09 XML (index.xml and index.apxl.gz) and QuickLook assets", () => {
    const pages09Zip = zipSync({
      'index.xml': strToU8('<sl:document xmlns:sl="http://developer.apple.com/namespaces/sl"/>'),
      'QuickLook/Thumbnail.jpg': MINIMAL_JPEG,
      'QuickLook/Preview.pdf': strToU8('%PDF-1.4\n'),
    });
    const pagesGraph = loadIworkGraph(readArchive(pages09Zip));
    expect(pagesGraph.era).toBe('iwork-09-xml');
    expect(pagesGraph.app).toBe('pages');
    expect(pagesGraph.previewImage?.mimeType).toBe('image/jpeg');
    expect(pagesGraph.previewPdf).toBeDefined();

    const key09Zip = zipSync({
      'index.apxl.gz': gzipSync(strToU8('<key:presentation xmlns:key="http://developer.apple.com/namespaces/keynote2"/>')),
      'QuickLook/Thumbnail.jpg': MINIMAL_JPEG,
    });
    const keyGraph = loadIworkGraph(readArchive(key09Zip));
    expect(keyGraph.era).toBe('iwork-09-xml');
    expect(keyGraph.app).toBe('key');
  });

  it('rejects encrypted iWork packages with ENCRYPTED_DOCUMENT', () => {
    const missingDocIwa = readArchive(
      zipSync({
        'Index/ViewState.iwa': new Uint8Array([0xff, 0x01, 0x02, 0x03]),
        'Metadata/DocumentIdentifier': strToU8('ENC-ID'),
      }),
    );
    expect(inspectIworkArchive(missingDocIwa).encrypted).toBe(true);
    try {
      loadIworkGraph(missingDocIwa);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentParseError);
      expect((err as DocumentParseError).code).toBe('ENCRYPTED_DOCUMENT');
    }

    const legacyEncrypted = readArchive(
      zipSync({
        'index.xml': strToU8('<sl:document><sf:encrypted/></sl:document>'),
      }),
    );
    try {
      loadIworkGraph(legacyEncrypted);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentParseError);
      expect((err as DocumentParseError).code).toBe('ENCRYPTED_DOCUMENT');
    }
  });
});

describe('TSD, TSS, and TST helpers', () => {
  it('parses TSP.Color, TSD.GeometryArchive, TSD.FillArchive, TSD.StrokeArchive, and TSD.PathSourceArchive', () => {
    const colorBytes = new Uint8Array([
      ...fVarint(1, 1),
      ...fFloat(3, 1.0),
      ...fFloat(4, 0.5),
      ...fFloat(5, 0.0),
      ...fFloat(6, 1.0),
    ]);
    expect(parseTspColor(colorBytes)).toBe('#ff8000');

    const translucentColor = new Uint8Array([
      ...fVarint(1, 1),
      ...fFloat(3, 0),
      ...fFloat(4, 0),
      ...fFloat(5, 1),
      ...fFloat(6, 0.5),
    ]);
    expect(parseTspColor(translucentColor)).toBe('rgba(0, 0, 255, 0.5)');

    const geomBytes = new Uint8Array([
      ...fBytes(1, [...fFloat(1, 100), ...fFloat(2, 50)]),
      ...fBytes(2, [...fFloat(1, 300), ...fFloat(2, 150)]),
      ...fVarint(3, 3),
      ...fFloat(4, 45),
    ]);
    expect(parseTsdGeometry(geomBytes)).toEqual({
      xPt: 100,
      yPt: 50,
      widthPt: 300,
      heightPt: 150,
      angleDeg: 45,
      flags: 3,
    });

    const gradFillBytes = new Uint8Array([
      ...fBytes(2, [
        ...fVarint(1, 0),
        ...fBytes(2, [...fBytes(1, colorBytes), ...fFloat(2, 0)]),
        ...fBytes(2, [...fBytes(1, translucentColor), ...fFloat(2, 1)]),
        ...fFloat(3, 1),
        ...fBytes(5, fFloat(2, Math.PI / 2)),
      ]),
    ]);
    const grad = parseTsdFill(gradFillBytes);
    expect(grad?.kind).toBe('gradient');
    if (grad?.kind === 'gradient') {
      expect(grad.angleDeg).toBeCloseTo(90, 2);
      expect(grad.stops).toHaveLength(2);
      expect(grad.stops[0]?.color).toBe('#ff8000');
    }

    const strokeBytes = new Uint8Array([
      ...fBytes(1, colorBytes),
      ...fFloat(2, 2.5),
      ...fVarint(3, 1), // round cap
      ...fVarint(4, 2), // bevel join
      ...fBytes(6, [
        ...fVarint(1, 0), // dashed
        ...fFloat(2, 1),
        ...fVarint(3, 2),
        ...fFloat(4, 4),
        ...fFloat(4, 2),
      ]),
    ]);
    const stroke = parseTsdStroke(strokeBytes);
    expect(stroke).toEqual({
      color: '#ff8000',
      widthPt: 2.5,
      dashStyle: 'dashed',
      dashArray: [4, 2],
      dashPhasePt: 1,
      lineCap: 'round',
      lineJoin: 'bevel',
    });

    // Bezier PathSourceArchive
    const pathBytes = new Uint8Array([
      ...fBytes(5, [
        ...fBytes(2, [...fFloat(1, 100), ...fFloat(2, 100)]),
        ...fBytes(3, [
          ...fBytes(1, [...fVarint(1, 1), ...fBytes(2, [...fFloat(1, 0), ...fFloat(2, 0)])]),
          ...fBytes(1, [...fVarint(1, 2), ...fBytes(2, [...fFloat(1, 100), ...fFloat(2, 0)])]),
          ...fBytes(1, [...fVarint(1, 2), ...fBytes(2, [...fFloat(1, 100), ...fFloat(2, 100)])]),
          ...fBytes(1, [...fVarint(1, 5)]),
        ]),
      ]),
    ]);
    expect(parseTsdPathToSvg(pathBytes, 200, 50)).toBe('M 0 0 L 200 0 L 200 50 Z');

    // Scalar rounded rectangle & Point arrow & Callout
    const scalarRounded = new Uint8Array([
      ...fBytes(4, [...fVarint(1, 0), ...fFloat(2, 10)]),
    ]);
    expect(parseTsdPathToSvg(scalarRounded, 100, 40)).toContain('A 10 10');

    const pointArrow = new Uint8Array([
      ...fBytes(3, [
        ...fVarint(1, 0),
        ...fBytes(2, [...fFloat(1, 60), ...fFloat(2, 10)]),
        ...fBytes(3, [...fFloat(1, 100), ...fFloat(2, 40)]),
      ]),
    ]);
    expect(parseTsdPathToSvg(pointArrow, 100, 40)).toBe(
      'M 0 10 L 60 10 L 60 0 L 100 20 L 60 40 L 60 30 L 0 30 Z',
    );

    const callout = new Uint8Array([...fBytes(6, [...fFloat(3, 5)])]);
    expect(parseTsdPathToSvg(callout, 80, 40)).toContain('A 5 5');
  });

  it('decodes pre-BNC (v4) TST table cells with float64 numbers, dates, and strings', () => {
    const strListObj = encodeIwaArchiveFrame(300, [
      {
        type: IWORK_MESSAGE_TYPES.TST_TABLE_DATA_LIST,
        bytes: new Uint8Array([
          ...fVarint(1, 1),
          ...fBytes(3, [...fVarint(1, 1), ...fVarint(2, 1), ...fString(3, 'Amount')]),
        ]),
      },
    ]);

    // Pre-BNC text cell (ver=4, type=3, flags=0x14 -> explicit4 + style4 + stringKey4)
    const c0 = new Uint8Array(20);
    c0[0] = 4;
    c0[1] = 3;
    new DataView(c0.buffer).setUint32(4, 0x14, true);
    new DataView(c0.buffer).setUint32(12, 1, true);
    new DataView(c0.buffer).setUint32(16, 1, true);

    // Pre-BNC number cell (ver=4, type=2, flags=0x24 -> explicit4 + style4 + float64)
    const c1 = new Uint8Array(24);
    c1[0] = 4;
    c1[1] = 2;
    new DataView(c1.buffer).setUint32(4, 0x24, true);
    new DataView(c1.buffer).setUint32(12, 1, true);
    new DataView(c1.buffer).setFloat64(16, -42.5, true);

    const rowBuf = concatBytes(c0, c1);
    const rowOffs = new Uint8Array(4);
    new DataView(rowOffs.buffer).setUint16(0, 0, true);
    new DataView(rowOffs.buffer).setUint16(2, 20, true);

    const tileObj = encodeIwaArchiveFrame(301, [
      {
        type: IWORK_MESSAGE_TYPES.TST_TILE,
        bytes: new Uint8Array([
          ...fVarint(4, 1),
          ...fBytes(5, [...fVarint(1, 0), ...fVarint(2, 2), ...fBytes(3, rowBuf), ...fBytes(4, rowOffs), ...fVarint(5, 4)]),
        ]),
      },
    ]);

    const tableModelObj = encodeIwaArchiveFrame(302, [
      {
        type: IWORK_MESSAGE_TYPES.TST_TABLE_MODEL,
        bytes: new Uint8Array([
          ...fString(8, 'LegacyV4'),
          ...fVarint(6, 1),
          ...fVarint(7, 2),
          ...fBytes(4, [
            ...fBytes(3, [...fBytes(1, [...fVarint(1, 0), ...fRef(2, 301)]), ...fVarint(2, 256)]),
            ...fRef(4, 300),
          ]),
        ]),
      },
    ]);

    const rootObj = encodeIwaArchiveFrame(1, [
      { type: IWORK_MESSAGE_TYPES.TN_DOCUMENT, bytes: new Uint8Array(fRef(1, 302)) },
    ]);

    const graph = loadIworkGraph(
      readArchive(
        zipSync({
          'Index/Document.iwa': wrapIwaSnappyChunk(concatBytes(rootObj, strListObj, tileObj, tableModelObj)),
        }),
      ),
    );
    const table = parseTstTable(graph.objects.get(302)!, graph);
    expect(table.cells).toEqual([['Amount', '-42.5']]);
  });

  it('resolves TSD.ImageArchive data references and decodes synthetic v5 TST table cells', () => {
    // Build synthetic table with text, Decimal128 number, date, bool, and rich-text cells
    const storageObj = encodeIwaArchiveFrame(200, [
      { type: IWORK_MESSAGE_TYPES.TSWP_STORAGE, bytes: new Uint8Array(fString(3, 'Rich Cell')) },
    ]);
    const rtPayloadObj = encodeIwaArchiveFrame(201, [
      { type: IWORK_MESSAGE_TYPES.TST_RICH_TEXT_PAYLOAD, bytes: new Uint8Array(fRef(1, 200)) },
    ]);
    const strListObj = encodeIwaArchiveFrame(202, [
      {
        type: IWORK_MESSAGE_TYPES.TST_TABLE_DATA_LIST,
        bytes: new Uint8Array([
          ...fVarint(1, 1),
          ...fBytes(3, [...fVarint(1, 1), ...fVarint(2, 1), ...fString(3, 'Header')]),
        ]),
      },
    ]);
    const rtListObj = encodeIwaArchiveFrame(203, [
      {
        type: IWORK_MESSAGE_TYPES.TST_TABLE_DATA_LIST,
        bytes: new Uint8Array([
          ...fVarint(1, 8),
          ...fBytes(3, [...fVarint(1, 1), ...fVarint(2, 1), ...fRef(9, 201)]),
        ]),
      },
    ]);

    // Encode Decimal128 for 12.34: coeff=1234, exp=-2 => biasedExp = 6176 - 2 = 6174
    const dec128 = new Uint8Array(16);
    const decView = new DataView(dec128.buffer);
    decView.setBigUint64(0, 1234n, true);
    decView.setBigUint64(8, BigInt(6174) << 49n, true);

    // Row 0: col 0 = text (key 1), col 1 = number (12.34 Decimal128)
    const row0Cell0 = new Uint8Array(16);
    row0Cell0[0] = 5;
    row0Cell0[1] = 3;
    new DataView(row0Cell0.buffer).setUint32(8, 0x0008, true);
    new DataView(row0Cell0.buffer).setUint32(12, 1, true);

    const row0Cell1 = new Uint8Array(28);
    row0Cell1[0] = 5;
    row0Cell1[1] = 2;
    new DataView(row0Cell1.buffer).setUint32(8, 0x0001, true);
    row0Cell1.set(dec128, 12);

    const row0Buf = concatBytes(row0Cell0, row0Cell1);
    const row0Offs = new Uint8Array(4);
    new DataView(row0Offs.buffer).setUint16(0, 0, true);
    new DataView(row0Offs.buffer).setUint16(2, 16, true);

    // Row 1: col 0 = richText (key 1), col 1 = bool (1.0)
    const row1Cell0 = new Uint8Array(16);
    row1Cell0[0] = 5;
    row1Cell0[1] = 9;
    new DataView(row1Cell0.buffer).setUint32(8, 0x0010, true);
    new DataView(row1Cell0.buffer).setUint32(12, 1, true);

    const row1Cell1 = new Uint8Array(20);
    row1Cell1[0] = 5;
    row1Cell1[1] = 6;
    new DataView(row1Cell1.buffer).setUint32(8, 0x0002, true);
    new DataView(row1Cell1.buffer).setFloat64(12, 1, true);

    const row1Buf = concatBytes(row1Cell0, row1Cell1);
    const row1Offs = new Uint8Array(4);
    new DataView(row1Offs.buffer).setUint16(0, 0, true);
    new DataView(row1Offs.buffer).setUint16(2, 16, true);

    const tileObj = encodeIwaArchiveFrame(204, [
      {
        type: IWORK_MESSAGE_TYPES.TST_TILE,
        bytes: new Uint8Array([
          ...fVarint(4, 2),
          ...fBytes(5, [...fVarint(1, 0), ...fVarint(2, 2), ...fVarint(5, 5), ...fBytes(6, row0Buf), ...fBytes(7, row0Offs)]),
          ...fBytes(5, [...fVarint(1, 1), ...fVarint(2, 2), ...fVarint(5, 5), ...fBytes(6, row1Buf), ...fBytes(7, row1Offs)]),
        ]),
      },
    ]);

    const tableModelObj = encodeIwaArchiveFrame(205, [
      {
        type: IWORK_MESSAGE_TYPES.TST_TABLE_MODEL,
        bytes: new Uint8Array([
          ...fString(8, 'Budget'),
          ...fVarint(6, 2),
          ...fVarint(7, 2),
          ...fVarint(9, 1),
          ...fBytes(4, [
            ...fBytes(3, [...fBytes(1, [...fVarint(1, 0), ...fRef(2, 204)]), ...fVarint(2, 256)]),
            ...fRef(4, 202),
            ...fRef(17, 203),
          ]),
        ]),
      },
    ]);

    const dataInfo = new Uint8Array([...fVarint(1, 7), ...fString(4, 'photo-7.png')]);
    const metaObj = encodeIwaArchiveFrame(2, [
      { type: IWORK_MESSAGE_TYPES.TSP_PACKAGE_METADATA, bytes: new Uint8Array(fBytes(4, dataInfo)) },
    ]);
    const rootObj = encodeIwaArchiveFrame(1, [
      { type: IWORK_MESSAGE_TYPES.TP_DOCUMENT, bytes: new Uint8Array(fRef(1, 205)) },
    ]);

    const docIwa = wrapIwaSnappyChunk(
      concatBytes(rootObj, storageObj, rtPayloadObj, strListObj, rtListObj, tileObj, tableModelObj),
    );
    const metaIwa = wrapIwaSnappyChunk(metaObj);

    const graph = loadIworkGraph(
      readArchive(
        zipSync({
          'Index/Document.iwa': docIwa,
          'Index/Metadata.iwa': metaIwa,
          'Data/photo-7.png': MINIMAL_PNG,
        }),
      ),
    );

    const imgArchiveBytes = new Uint8Array(fRef(11, 7));
    const asset = parseTsdImageDataRef(imgArchiveBytes, graph);
    expect(asset?.mimeType).toBe('image/png');
    expect(asset?.bytes).toEqual(MINIMAL_PNG);

    const table = parseTstTable(graph.objects.get(205)!, graph);
    expect(table.tableName).toBe('Budget');
    expect(table.headerRows).toBe(1);
    expect(table.cells).toEqual([
      ['Header', '12.34'],
      ['Rich Cell', 'TRUE'],
    ]);
  });
});

// Conditional real-corpus integration tests (skipped automatically in CI if cache absent)
const CACHE_DIR = path.resolve(import.meta.dirname, '../../../tools/validation/.cache/iwork-candidates');
const REAL_CANDIDATES: readonly { file: string; app: 'pages' | 'key'; expectMedia: boolean }[] = [
  { file: 'pages-hamsci-methodology.pages', app: 'pages', expectMedia: true },
  { file: 'pages-rdm-data-journey.pages', app: 'pages', expectMedia: false },
  { file: 'pages-esatt-ethics.pages', app: 'pages', expectMedia: true },
  { file: 'pages-myh3-validation.pages', app: 'pages', expectMedia: false },
  { file: 'pages-rdm-elixir-tools.pages', app: 'pages', expectMedia: false },
  { file: 'key-docker-compose-lecture.key', app: 'key', expectMedia: true },
  { file: 'key-lsst-pytest.key', app: 'key', expectMedia: true },
  { file: 'key-python-packaging.key', app: 'key', expectMedia: true },
  { file: 'key-pybind11-basics.key', app: 'key', expectMedia: true },
];

const hasRealCache = fs.existsSync(path.join(CACHE_DIR, REAL_CANDIDATES[0]!.file));

describe.skipIf(!hasRealCache)('real iWork corpus empirical verification', () => {
  it('decodes all 6 cached .pages/.key files cleanly with media assets and real TST table cells', () => {
    for (const candidate of REAL_CANDIDATES) {
      const fullPath = path.join(CACHE_DIR, candidate.file);
      if (!fs.existsSync(fullPath)) continue;
      const bytes = new Uint8Array(fs.readFileSync(fullPath));
      const graph = loadIworkGraph(readArchive(bytes));
      expect(graph.app).toBe(candidate.app);
      expect(graph.objects.size).toBeGreaterThan(0);
      expect(graph.rootId).toBe(1);
      expect(graph.previewImage).toBeDefined();
      if (candidate.expectMedia) {
        expect(graph.mediaById.size).toBeGreaterThan(0);
      }
    }

    // Verify real TST table decoding in pages-rdm-data-journey.pages
    const rdmBytes = new Uint8Array(fs.readFileSync(path.join(CACHE_DIR, 'pages-rdm-data-journey.pages')));
    const rdmGraph = loadIworkGraph(readArchive(rdmBytes));
    const tableModels = rdmGraph.byType.get(IWORK_MESSAGE_TYPES.TST_TABLE_MODEL) ?? [];
    expect(tableModels.length).toBeGreaterThan(0);
    const parsedTable = parseTstTable(tableModels[0]!, rdmGraph);
    expect(parsedTable.tableName).toBe('Tabelle 1');
    expect(parsedTable.rows).toBe(13);
    expect(parsedTable.columns).toBe(2);
    expect(parsedTable.cells[0]![0]).toBe('Challenge / Question?');
    expect(parsedTable.cells[0]![1]).toBe('Potentially helpful practice?');
    expect(parsedTable.cells[1]![0]).toContain('1. Creation / Collection');
  });
});
