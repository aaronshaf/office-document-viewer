import { describe, expect, it } from 'vitest';
import {
  CFB_DIFSECT,
  CFB_ENDOFCHAIN,
  CFB_FATSECT,
  CFB_FREESECT,
  CFB_NOSTREAM,
  formatOle2Clsid,
  identifyOle2Clsid,
  isOle2Cfb,
  OLE2_CFB_SIGNATURE,
  OLE2_OBJECT_ROOT_STORAGE,
  OLE2_OBJECT_STORAGE,
  OLE2_OBJECT_STREAM,
  parseOle10NativeInfo,
  parseOle2CfbSummary,
  readOle2Stream,
} from '../src/archive/cfb.js';

interface SyntheticEntrySpec {
  readonly name: string;
  readonly objectType: number;
  readonly clsidBytes?: Uint8Array;
  readonly data?: Uint8Array;
  readonly leftSiblingId?: number;
  readonly rightSiblingId?: number;
  readonly childId?: number;
}

function writeU16LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >> 8) & 0xff;
}

function writeU32LE(buf: Uint8Array, offset: number, value: number): void {
  const v = value >>> 0;
  buf[offset] = v & 0xff;
  buf[offset + 1] = (v >>> 8) & 0xff;
  buf[offset + 2] = (v >>> 16) & 0xff;
  buf[offset + 3] = (v >>> 24) & 0xff;
}

function writeU64LE(buf: Uint8Array, offset: number, value: bigint): void {
  writeU32LE(buf, offset, Number(value & 0xffff_ffffn));
  writeU32LE(buf, offset + 4, Number((value >> 32n) & 0xffff_ffffn));
}

/** Encodes a standard `{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}` GUID string into 16 mixed-endian bytes. */
function encodeGuidBytes(guid: string): Uint8Array {
  const clean = guid.replace(/[{}]/g, '');
  const parts = clean.split('-');
  if (parts.length !== 5) throw new Error(`Invalid GUID: ${guid}`);
  const out = new Uint8Array(16);
  writeU32LE(out, 0, Number.parseInt(parts[0]!, 16));
  writeU16LE(out, 4, Number.parseInt(parts[1]!, 16));
  writeU16LE(out, 6, Number.parseInt(parts[2]!, 16));
  const d4 = parts[3]! + parts[4]!;
  for (let i = 0; i < 8; i++) {
    out[8 + i] = Number.parseInt(d4.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function writeDirectorySlot(
  buf: Uint8Array,
  offset: number,
  spec: {
    name: string;
    objectType: number;
    colorFlag?: number;
    leftSiblingId?: number;
    rightSiblingId?: number;
    childId?: number;
    clsidBytes?: Uint8Array;
    startSector: number;
    streamSize: bigint;
  },
): void {
  const maxUnits = 31;
  const chars = spec.name.slice(0, maxUnits);
  for (let i = 0; i < chars.length; i++) {
    writeU16LE(buf, offset + i * 2, chars.charCodeAt(i));
  }
  writeU16LE(buf, offset + chars.length * 2, 0);
  writeU16LE(buf, offset + 0x40, (chars.length + 1) * 2);
  buf[offset + 0x42] = spec.objectType & 0xff;
  buf[offset + 0x43] = spec.colorFlag ?? 1;
  writeU32LE(buf, offset + 0x44, spec.leftSiblingId ?? CFB_NOSTREAM);
  writeU32LE(buf, offset + 0x48, spec.rightSiblingId ?? CFB_NOSTREAM);
  writeU32LE(buf, offset + 0x4c, spec.childId ?? CFB_NOSTREAM);
  if (spec.clsidBytes) {
    buf.set(spec.clsidBytes.subarray(0, 16), offset + 0x50);
  }
  writeU32LE(buf, offset + 0x74, spec.startSector);
  writeU64LE(buf, offset + 0x78, spec.streamSize);
}

/**
 * Builds a valid MS-CFB v3 (512B sectors) or v4 (4096B sectors) binary container.
 * Automatically places streams < 4096 bytes into the Root Entry MiniStream + MiniFAT,
 * and streams >= 4096 bytes into regular FAT sectors.
 */
function buildSyntheticCfb(options: {
  version: 3 | 4;
  rootClsid?: string;
  entries: readonly SyntheticEntrySpec[];
}): Uint8Array {
  const sectorSize = options.version === 3 ? 512 : 4096;
  const sectorShift = options.version === 3 ? 9 : 12;
  const miniSectorSize = 64;
  const miniCutoff = 4096;

  // Partition streams into mini vs regular
  const miniChunks: Uint8Array[] = [];
  const miniFat: number[] = [];
  const entryMeta = options.entries.map((entry) => {
    const data = entry.data ?? new Uint8Array(0);
    const isStream = entry.objectType === OLE2_OBJECT_STREAM;
    if (!isStream || data.length === 0) {
      return {
        ...entry,
        startSector: CFB_ENDOFCHAIN,
        streamSize: BigInt(data.length),
        isMini: false,
        data,
      };
    }
    if (data.length < miniCutoff) {
      const startMini = miniFat.length;
      const count = Math.ceil(data.length / miniSectorSize);
      for (let i = 0; i < count; i++) {
        const chunk = new Uint8Array(miniSectorSize);
        chunk.set(data.subarray(i * miniSectorSize, (i + 1) * miniSectorSize));
        miniChunks.push(chunk);
        miniFat.push(i + 1 < count ? startMini + i + 1 : CFB_ENDOFCHAIN);
      }
      return {
        ...entry,
        startSector: startMini,
        streamSize: BigInt(data.length),
        isMini: true,
        data,
      };
    }
    return {
      ...entry,
      startSector: CFB_ENDOFCHAIN,
      streamSize: BigInt(data.length),
      isMini: false,
      data,
    };
  });

  const miniStreamBytes = new Uint8Array(miniChunks.length * miniSectorSize);
  for (let i = 0; i < miniChunks.length; i++) {
    miniStreamBytes.set(miniChunks[i]!, i * miniSectorSize);
  }

  // Build sectors (excluding header sector)
  const sectors: Uint8Array[] = [];
  const fatLinks: number[] = [];

  const allocChain = (payload: Uint8Array): number => {
    if (payload.length === 0) return CFB_ENDOFCHAIN;
    const count = Math.ceil(payload.length / sectorSize);
    const first = sectors.length;
    for (let i = 0; i < count; i++) {
      const sec = new Uint8Array(sectorSize);
      sec.set(payload.subarray(i * sectorSize, (i + 1) * sectorSize));
      sectors.push(sec);
      fatLinks.push(i + 1 < count ? first + i + 1 : CFB_ENDOFCHAIN);
    }
    return first;
  };

  // 1. MiniStream container (owned by Root Entry)
  const rootStartSector = allocChain(miniStreamBytes);

  // 2. MiniFAT sectors
  let firstMiniFatSector = CFB_ENDOFCHAIN;
  let numMiniFatSectors = 0;
  if (miniFat.length > 0) {
    const miniFatBytes = new Uint8Array(
      Math.ceil((miniFat.length * 4) / sectorSize) * sectorSize,
    );
    miniFatBytes.fill(0xff);
    for (let i = 0; i < miniFat.length; i++) {
      writeU32LE(miniFatBytes, i * 4, miniFat[i]!);
    }
    firstMiniFatSector = allocChain(miniFatBytes);
    numMiniFatSectors = Math.ceil(miniFatBytes.length / sectorSize);
  }

  // 3. Regular stream payloads
  for (const meta of entryMeta) {
    if (meta.objectType === OLE2_OBJECT_STREAM && !meta.isMini && meta.data.length > 0) {
      meta.startSector = allocChain(meta.data);
    }
  }

  // 4. Directory sectors (Root Entry + user entries)
  const totalDirEntries = 1 + entryMeta.length;
  const entriesPerSector = sectorSize / 128;
  const numDirSectors = Math.ceil(totalDirEntries / entriesPerSector);
  const dirBytes = new Uint8Array(numDirSectors * sectorSize);

  const rootChildId =
    entryMeta.length > 0
      ? 1
      : CFB_NOSTREAM;

  writeDirectorySlot(dirBytes, 0, {
    name: 'Root Entry',
    objectType: OLE2_OBJECT_ROOT_STORAGE,
    colorFlag: 1,
    childId: rootChildId,
    clsidBytes: options.rootClsid ? encodeGuidBytes(options.rootClsid) : undefined,
    startSector: rootStartSector,
    streamSize: BigInt(miniStreamBytes.length),
  });

  for (let i = 0; i < entryMeta.length; i++) {
    const meta = entryMeta[i]!;
    // Default sequential right-sibling tree if caller didn't specify custom tree IDs
    const defaultRight =
      meta.leftSiblingId === undefined &&
      meta.rightSiblingId === undefined &&
      i + 1 < entryMeta.length
        ? i + 2
        : meta.rightSiblingId;

    writeDirectorySlot(dirBytes, (i + 1) * 128, {
      name: meta.name,
      objectType: meta.objectType,
      colorFlag: 1,
      leftSiblingId: meta.leftSiblingId ?? CFB_NOSTREAM,
      rightSiblingId: defaultRight ?? CFB_NOSTREAM,
      childId: meta.childId ?? CFB_NOSTREAM,
      clsidBytes: meta.clsidBytes,
      startSector: meta.startSector,
      streamSize: meta.streamSize,
    });
  }

  const firstDirSector = allocChain(dirBytes);

  // 5. Allocate FAT sectors (assume <= 109 FAT sectors for synthetic builder)
  const entriesPerFatSector = sectorSize / 4;
  let numFatSectors = 1;
  while ((sectors.length + numFatSectors) > numFatSectors * entriesPerFatSector) {
    numFatSectors += 1;
  }

  const fatSectorIndices: number[] = [];
  for (let i = 0; i < numFatSectors; i++) {
    const secIdx = sectors.length;
    fatSectorIndices.push(secIdx);
    sectors.push(new Uint8Array(sectorSize));
    fatLinks.push(CFB_FATSECT);
  }

  // Write FAT sector contents
  for (let f = 0; f < numFatSectors; f++) {
    const sec = sectors[fatSectorIndices[f]!]!;
    for (let j = 0; j < entriesPerFatSector; j++) {
      const idx = f * entriesPerFatSector + j;
      writeU32LE(sec, j * 4, idx < fatLinks.length ? fatLinks[idx]! : CFB_FREESECT);
    }
  }

  // 6. Build 512-byte header (padded to sectorSize for v4)
  const header = new Uint8Array(sectorSize);
  for (let i = 0; i < OLE2_CFB_SIGNATURE.length; i++) {
    header[i] = OLE2_CFB_SIGNATURE[i]!;
  }
  writeU16LE(header, 0x18, 0x003e);
  writeU16LE(header, 0x1a, options.version);
  writeU16LE(header, 0x1c, 0xfffe);
  writeU16LE(header, 0x1e, sectorShift);
  writeU16LE(header, 0x20, 6);
  writeU32LE(header, 0x28, options.version === 4 ? numDirSectors : 0);
  writeU32LE(header, 0x2c, numFatSectors);
  writeU32LE(header, 0x30, firstDirSector);
  writeU32LE(header, 0x34, 0);
  writeU32LE(header, 0x38, miniCutoff);
  writeU32LE(header, 0x3c, firstMiniFatSector);
  writeU32LE(header, 0x40, numMiniFatSectors);
  writeU32LE(header, 0x44, CFB_ENDOFCHAIN);
  writeU32LE(header, 0x48, 0);
  for (let i = 0; i < 109; i++) {
    writeU32LE(header, 0x4c + i * 4, i < fatSectorIndices.length ? fatSectorIndices[i]! : CFB_FREESECT);
  }

  const out = new Uint8Array(sectorSize * (1 + sectors.length));
  out.set(header, 0);
  for (let i = 0; i < sectors.length; i++) {
    out.set(sectors[i]!, (i + 1) * sectorSize);
  }
  return out;
}

function makePatternBytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = (seed + i * 31) & 0xff;
  }
  return out;
}

describe('Wave 18F: OLE2 CFB sniffer, directory reader, and bounded stream reader', () => {
  it('parses Ole10Native embedded short file names', () => {
    const enc = new TextEncoder();
    const name = enc.encode('sheet.xlsx');
    const buf = new Uint8Array(8 + name.length + 1);
    writeU32LE(buf, 4, 2);
    buf.set(name, 8);
    expect(parseOle10NativeInfo(buf)?.embeddedFileName).toBe('sheet.xlsx');
  });

  it('detects the exact 8-byte MS-CFB magic signature', () => {
    expect(isOle2Cfb(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))).toBe(true);
    expect(isOle2Cfb(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a]))).toBe(false);
    expect(isOle2Cfb(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]))).toBe(false);
    expect(isOle2Cfb(new Uint8Array())).toBe(false);
  });

  it('formats mixed-endian Microsoft GUIDs accurately', () => {
    // Equation.3: {0002CE02-0000-0000-C000-000000000046}
    const raw = new Uint8Array([
      0x02, 0xce, 0x02, 0x00,
      0x00, 0x00,
      0x00, 0x00,
      0xc0, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x46,
    ]);
    expect(formatOle2Clsid(raw, 0)).toBe('{0002CE02-0000-0000-C000-000000000046}');

    const info = identifyOle2Clsid('{0002CE02-0000-0000-C000-000000000046}');
    expect(info?.kind).toBe('Equation.3');
  });

  it('recognizes all well-known Office embedded object CLSIDs', () => {
    const cases: Array<[string, string]> = [
      ['{0002CE02-0000-0000-C000-000000000046}', 'Equation.3'],
      ['{0002CE03-0000-0000-C000-000000000046}', 'MathType'],
      ['{00020906-0000-0000-C000-000000000046}', 'Word.Document'],
      ['{F4754C9B-64F5-4B40-8AF4-679732AC0607}', 'Word.Document'],
      ['{00020820-0000-0000-C000-000000000046}', 'Excel.Sheet'],
      ['{00020830-0000-0000-C000-000000000046}', 'Excel.Sheet'],
      ['{64818D10-4F9B-11CF-86EA-00AA00B929E8}', 'PowerPoint.Show'],
      ['{CF4F55F4-8F87-4D47-80BB-5808164BB3F8}', 'PowerPoint.Show'],
      ['{0003000C-0000-0000-C000-000000000046}', 'Package'],
      ['{00021A14-0000-0000-C000-000000000046}', 'Visio'],
      ['{00021A20-0000-0000-C000-000000000046}', 'Visio'],
      ['{B801CA65-A1FC-11D0-85AD-444553540000}', 'AcroExch'],
    ];

    for (const [clsid, expectedKind] of cases) {
      const bytes = encodeGuidBytes(clsid);
      expect(formatOle2Clsid(bytes)).toBe(clsid);
      const recognized = identifyOle2Clsid(clsid);
      expect(recognized?.kind).toBe(expectedKind);
    }
  });

  it('parses v3 (512B sector) CFB with Root CLSID, Equation Native, CompObj, Ole10Native, VBA, and reads mini & regular streams', () => {
    const eqPayload = makePatternBytes(300, 17); // < 4096 => miniFAT
    const compObjPayload = makePatternBytes(96, 42); // < 4096 => miniFAT
    const ole10Payload = makePatternBytes(1500, 99); // < 4096 => miniFAT
    const bigPayload = makePatternBytes(5500, 203); // >= 4096 => regular FAT

    const cfb = buildSyntheticCfb({
      version: 3,
      rootClsid: '{0002CE02-0000-0000-C000-000000000046}',
      entries: [
        {
          name: 'Equation Native',
          objectType: OLE2_OBJECT_STREAM,
          data: eqPayload,
        },
        {
          name: '\u0001CompObj',
          objectType: OLE2_OBJECT_STREAM,
          data: compObjPayload,
        },
        {
          name: '\u0001Ole10Native',
          objectType: OLE2_OBJECT_STREAM,
          data: ole10Payload,
        },
        {
          name: 'WordDocument',
          objectType: OLE2_OBJECT_STREAM,
          data: bigPayload,
        },
        {
          name: 'VBA',
          objectType: OLE2_OBJECT_STORAGE,
          childId: 6,
        },
        {
          name: '_VBA_PROJECT',
          objectType: OLE2_OBJECT_STREAM,
          data: new Uint8Array([0xcc, 0x61]),
          rightSiblingId: CFB_NOSTREAM,
        },
      ],
    });

    const summary = parseOle2CfbSummary(cfb);
    expect(summary).not.toBeNull();
    expect(summary!.header.majorVersion).toBe(3);
    expect(summary!.header.byteOrder).toBe(0xfffe);
    expect(summary!.header.sectorShift).toBe(9);
    expect(summary!.header.sectorSize).toBe(512);
    expect(summary!.header.miniSectorShift).toBe(6);
    expect(summary!.header.miniSectorSize).toBe(64);
    expect(summary!.header.miniStreamCutoffSize).toBe(4096);
    expect(summary!.rootClsid).toBe('{0002CE02-0000-0000-C000-000000000046}');
    expect(summary!.knownClsids.map((k) => k.kind)).toEqual(['Equation.3']);

    expect(summary!.hasEquationNative).toBe(true);
    expect(summary!.hasCompObj).toBe(true);
    expect(summary!.hasOle10Native).toBe(true);
    expect(summary!.hasWordDocument).toBe(true);
    expect(summary!.hasVbaProject).toBe(true);
    expect(summary!.hasWorkbook).toBe(false);
    expect(summary!.hasPowerPointDocument).toBe(false);
    expect(summary!.hasEncryptedPackage).toBe(false);
    expect(summary!.hasCyclicChain).toBe(false);

    // Read miniFAT streams
    expect(readOle2Stream(cfb, 'Equation Native')).toEqual(eqPayload);
    expect(readOle2Stream(cfb, '\u0001CompObj')).toEqual(compObjPayload);
    expect(readOle2Stream(cfb, 'CompObj')).toEqual(compObjPayload);
    expect(readOle2Stream(cfb, 'Ole10Native')).toEqual(ole10Payload);

    // Read regular FAT stream
    expect(readOle2Stream(cfb, 'WordDocument')).toEqual(bigPayload);

    // Bounded maxBytes truncation
    expect(readOle2Stream(cfb, 'WordDocument', 128)).toEqual(bigPayload.subarray(0, 128));
    expect(readOle2Stream(cfb, 'Equation Native', 64)).toEqual(eqPayload.subarray(0, 64));
    expect(readOle2Stream(cfb, 'Equation Native', 0)).toEqual(new Uint8Array(0));
    expect(readOle2Stream(cfb, 'MissingStream')).toBeNull();
  });

  it('parses v4 (4096B sector) CFB with 64-bit stream sizes and reads both mini and regular streams', () => {
    const miniPayload = makePatternBytes(700, 5);
    const largePayload = makePatternBytes(9000, 77); // spans 3 x 4096B sectors

    const cfb = buildSyntheticCfb({
      version: 4,
      rootClsid: '{F4754C9B-64F5-4B40-8AF4-679732AC0607}',
      entries: [
        {
          name: 'EncryptionInfo',
          objectType: OLE2_OBJECT_STREAM,
          data: miniPayload,
        },
        {
          name: 'EncryptedPackage',
          objectType: OLE2_OBJECT_STREAM,
          data: largePayload,
        },
        {
          name: 'Workbook',
          objectType: OLE2_OBJECT_STREAM,
          data: new Uint8Array(0),
        },
        {
          name: 'PowerPoint Document',
          objectType: OLE2_OBJECT_STREAM,
          data: new Uint8Array([1, 2, 3, 4]),
        },
      ],
    });

    const summary = parseOle2CfbSummary(cfb);
    expect(summary).not.toBeNull();
    expect(summary!.header.majorVersion).toBe(4);
    expect(summary!.header.sectorShift).toBe(12);
    expect(summary!.header.sectorSize).toBe(4096);
    expect(summary!.rootClsid).toBe('{F4754C9B-64F5-4B40-8AF4-679732AC0607}');
    expect(summary!.knownClsids.map((k) => k.kind)).toEqual(['Word.Document']);
    expect(summary!.hasEncryptionInfo).toBe(true);
    expect(summary!.hasEncryptedPackage).toBe(true);
    expect(summary!.hasWorkbook).toBe(true);
    expect(summary!.hasPowerPointDocument).toBe(true);
    expect(summary!.hasVbaProject).toBe(false);

    expect(readOle2Stream(cfb, 'EncryptionInfo')).toEqual(miniPayload);
    expect(readOle2Stream(cfb, 'EncryptedPackage')).toEqual(largePayload);
    expect(readOle2Stream(cfb, 'Workbook')).toEqual(new Uint8Array(0));
  });

  it('supports DIFAT spillover sectors cleanly', () => {
    // Build a v3 container with 110 FAT sectors (109 in header + 1 in DIFAT spillover sector).
    const sectorSize = 512;
    const numFatSectors = 110;
    // Sectors layout:
    // 0: Directory sector
    // 1..110: FAT sectors (110 sectors)
    // 111: DIFAT sector (points to FAT sector 110 in slot 0, ENDOFCHAIN in slot 127)
    // 112..120: 9 sectors of regular stream "BigData" (4500 bytes)
    const totalSectors = 121;
    const buf = new Uint8Array((1 + totalSectors) * sectorSize);

    for (let i = 0; i < OLE2_CFB_SIGNATURE.length; i++) buf[i] = OLE2_CFB_SIGNATURE[i]!;
    writeU16LE(buf, 0x18, 0x003e);
    writeU16LE(buf, 0x1a, 3);
    writeU16LE(buf, 0x1c, 0xfffe);
    writeU16LE(buf, 0x1e, 9);
    writeU16LE(buf, 0x20, 6);
    writeU32LE(buf, 0x2c, numFatSectors);
    writeU32LE(buf, 0x30, 0); // firstDirSector = 0
    writeU32LE(buf, 0x38, 4096);
    writeU32LE(buf, 0x3c, CFB_ENDOFCHAIN);
    writeU32LE(buf, 0x40, 0);
    writeU32LE(buf, 0x44, 111); // firstDifatSector = 111
    writeU32LE(buf, 0x48, 1); // numDifatSectors = 1
    for (let i = 0; i < 109; i++) {
      writeU32LE(buf, 0x4c + i * 4, 1 + i); // FAT sectors 1..109
    }

    // DIFAT sector 111
    const difatOff = (1 + 111) * sectorSize;
    for (let i = 0; i < 127; i++) {
      writeU32LE(buf, difatOff + i * 4, i === 0 ? 110 : CFB_FREESECT);
    }
    writeU32LE(buf, difatOff + 127 * 4, CFB_ENDOFCHAIN);

    // Populate FAT sector 1 (entries 0..127)
    const fat1Off = (1 + 1) * sectorSize;
    writeU32LE(buf, fat1Off + 0 * 4, CFB_ENDOFCHAIN); // dir sector 0
    for (let s = 1; s <= 110; s++) {
      writeU32LE(buf, fat1Off + s * 4, CFB_FATSECT);
    }
    writeU32LE(buf, fat1Off + 111 * 4, CFB_DIFSECT);
    for (let s = 112; s <= 120; s++) {
      writeU32LE(buf, fat1Off + s * 4, s < 120 ? s + 1 : CFB_ENDOFCHAIN);
    }
    for (let s = 121; s < 128; s++) {
      writeU32LE(buf, fat1Off + s * 4, CFB_FREESECT);
    }

    // Remaining FAT sectors 2..110 filled with FREESECT
    for (let f = 2; f <= 110; f++) {
      const fOff = (1 + f) * sectorSize;
      for (let j = 0; j < 128; j++) {
        writeU32LE(buf, fOff + j * 4, CFB_FREESECT);
      }
    }

    // Directory sector 0
    const dirOff = (1 + 0) * sectorSize;
    writeDirectorySlot(buf, dirOff, {
      name: 'Root Entry',
      objectType: OLE2_OBJECT_ROOT_STORAGE,
      childId: 1,
      startSector: CFB_ENDOFCHAIN,
      streamSize: 0n,
    });
    const bigData = makePatternBytes(4500, 13);
    writeDirectorySlot(buf, dirOff + 128, {
      name: 'BigData',
      objectType: OLE2_OBJECT_STREAM,
      startSector: 112,
      streamSize: BigInt(bigData.length),
    });
    for (let i = 0; i < 9; i++) {
      const secOff = (1 + 112 + i) * sectorSize;
      buf.set(bigData.subarray(i * sectorSize, (i + 1) * sectorSize), secOff);
    }

    const summary = parseOle2CfbSummary(buf);
    expect(summary).not.toBeNull();
    expect(summary!.header.numFatSectors).toBe(110);
    expect(summary!.header.numDifatSectors).toBe(1);
    expect(summary!.hasCyclicChain).toBe(false);
    expect(readOle2Stream(buf, 'BigData')).toEqual(bigData);
  });

  it('handles hostile and adversarial inputs cleanly without hanging or throwing', () => {
    // 1. Truncated headers
    expect(parseOle2CfbSummary(new Uint8Array(0))).toBeNull();
    expect(parseOle2CfbSummary(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))).toBeNull();
    expect(parseOle2CfbSummary(new Uint8Array(511))).toBeNull();
    expect(readOle2Stream(new Uint8Array(256), 'Any')).toBeNull();

    // Build a valid base v3 file with a regular stream + a mini stream
    const base = buildSyntheticCfb({
      version: 3,
      entries: [
        {
          name: 'MiniEvil',
          objectType: OLE2_OBJECT_STREAM,
          data: makePatternBytes(200, 3),
        },
        {
          name: 'BigEvil',
          objectType: OLE2_OBJECT_STREAM,
          data: makePatternBytes(5000, 9),
        },
      ],
    });

    // 2. Invalid byte order (big-endian 0xFEFF instead of 0xFFFE)
    const badByteOrder = new Uint8Array(base);
    writeU16LE(badByteOrder, 0x1c, 0xfeff);
    expect(parseOle2CfbSummary(badByteOrder)).toBeNull();
    expect(readOle2Stream(badByteOrder, 'BigEvil')).toBeNull();

    // 3. Invalid major version / mismatched sectorShift
    const badVersion = new Uint8Array(base);
    writeU16LE(badVersion, 0x1a, 5);
    expect(parseOle2CfbSummary(badVersion)).toBeNull();

    const badShift = new Uint8Array(base);
    writeU16LE(badShift, 0x1e, 12); // v3 must have shift 9
    expect(parseOle2CfbSummary(badShift)).toBeNull();

    // 4. Cyclic FAT sector chain on directory & on stream
    const validSummary = parseOle2CfbSummary(base)!;
    const fatSecIdx = readU32LEFrom(base, 0x4c);
    const fatOff = (fatSecIdx + 1) * 512;

    // 4a. Cyclic directory chain (dirSec -> dirSec)
    const cyclicDir = new Uint8Array(base);
    const dirSec = validSummary.header.firstDirSector;
    writeU32LE(cyclicDir, fatOff + dirSec * 4, dirSec);
    const cyclicDirSummary = parseOle2CfbSummary(cyclicDir);
    expect(cyclicDirSummary).not.toBeNull();
    expect(cyclicDirSummary!.hasCyclicChain).toBe(true);

    // 4b. Cyclic stream FAT chain (BigEvil startSector -> startSector)
    const bigEntry = validSummary.entries.find((e) => e.name === 'BigEvil')!;
    const cyclicStream = new Uint8Array(base);
    writeU32LE(cyclicStream, fatOff + bigEntry.startSector * 4, bigEntry.startSector);
    expect(readOle2Stream(cyclicStream, 'BigEvil')).toBeNull();

    // 4c. Cyclic MiniFAT chain
    const miniEntry = validSummary.entries.find((e) => e.name === 'MiniEvil')!;
    const miniFatSec = validSummary.header.firstMiniFatSector;
    const cyclicMini = new Uint8Array(base);
    writeU32LE(cyclicMini, (miniFatSec + 1) * 512 + miniEntry.startSector * 4, miniEntry.startSector);
    expect(readOle2Stream(cyclicMini, 'MiniEvil')).toBeNull();

    // 5. Oversized stream size in directory entry (0x7FFFFFFF = 2 GB)
    const oversized = new Uint8Array(base);
    const dirBase = (dirSec + 1) * 512 + bigEntry.id * 128;
    writeU32LE(oversized, dirBase + 0x78, 0x7fff_ffff);
    const clampedRead = readOle2Stream(oversized, 'BigEvil');
    expect(clampedRead).not.toBeNull();
    // Must clamp cleanly to actual chain bytes (10 sectors * 512 = 5120 bytes), never OOM!
    expect(clampedRead!.length).toBe(5120);

    // 6. Out-of-bounds firstDirSector & spoofed huge numFatSectors
    const oobDir = new Uint8Array(base);
    writeU32LE(oobDir, 0x2c, 0xffff_ffff);
    writeU32LE(oobDir, 0x30, 999_999);
    const oobSummary = parseOle2CfbSummary(oobDir);
    expect(oobSummary).not.toBeNull();
    expect(oobSummary!.entries).toEqual([]);
    expect(readOle2Stream(oobDir, 'BigEvil')).toBeNull();

    // 7. Cyclic DIFAT spillover chain (difatSec -> difatSec)
    const cyclicDifat = new Uint8Array(512 * 3);
    for (let i = 0; i < OLE2_CFB_SIGNATURE.length; i++) cyclicDifat[i] = OLE2_CFB_SIGNATURE[i]!;
    writeU16LE(cyclicDifat, 0x18, 0x003e);
    writeU16LE(cyclicDifat, 0x1a, 3);
    writeU16LE(cyclicDifat, 0x1c, 0xfffe);
    writeU16LE(cyclicDifat, 0x1e, 9);
    writeU16LE(cyclicDifat, 0x20, 6);
    writeU32LE(cyclicDifat, 0x2c, 200); // forces DIFAT spillover
    writeU32LE(cyclicDifat, 0x30, CFB_ENDOFCHAIN);
    writeU32LE(cyclicDifat, 0x38, 4096);
    writeU32LE(cyclicDifat, 0x3c, CFB_ENDOFCHAIN);
    writeU32LE(cyclicDifat, 0x44, 0); // firstDifatSector = 0
    writeU32LE(cyclicDifat, 0x48, 50); // numDifatSectors = 50
    for (let i = 0; i < 109; i++) writeU32LE(cyclicDifat, 0x4c + i * 4, CFB_FREESECT);
    // Sector 0 DIFAT trailing pointer points back to sector 0
    for (let i = 0; i < 127; i++) writeU32LE(cyclicDifat, 512 + i * 4, 1);
    writeU32LE(cyclicDifat, 512 + 127 * 4, 0);
    const cyclicDifatSummary = parseOle2CfbSummary(cyclicDifat);
    expect(cyclicDifatSummary).not.toBeNull();
    expect(cyclicDifatSummary!.hasCyclicChain).toBe(true);
  });
});

function readU32LEFrom(buf: Uint8Array, offset: number): number {
  return (
    buf[offset]! |
    (buf[offset + 1]! << 8) |
    (buf[offset + 2]! << 16) |
    (buf[offset + 3]! << 24)
  ) >>> 0;
}
