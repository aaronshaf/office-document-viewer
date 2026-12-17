import {
  CFB_ENDOFCHAIN,
  CFB_FATSECT,
  CFB_FREESECT,
  CFB_NOSTREAM,
  OLE2_CFB_SIGNATURE,
  OLE2_OBJECT_ROOT_STORAGE,
  OLE2_OBJECT_STREAM,
} from '../../src/archive/cfb.js';

export interface SyntheticEntrySpec {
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

/** Builds a valid MS-CFB v3/v4 container for unit tests (mini streams and regular FAT). */
export function buildSyntheticCfb(options: {
  version: 3 | 4;
  rootClsid?: string;
  entries: readonly SyntheticEntrySpec[];
}): Uint8Array {
  const sectorSize = options.version === 3 ? 512 : 4096;
  const sectorShift = options.version === 3 ? 9 : 12;
  const miniSectorSize = 64;
  const miniCutoff = 4096;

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

  const rootStartSector = allocChain(miniStreamBytes);

  let firstMiniFatSector = CFB_ENDOFCHAIN;
  let numMiniFatSectors = 0;
  if (miniFat.length > 0) {
    const miniFatBytes = new Uint8Array(Math.ceil((miniFat.length * 4) / sectorSize) * sectorSize);
    miniFatBytes.fill(0xff);
    for (let i = 0; i < miniFat.length; i++) {
      writeU32LE(miniFatBytes, i * 4, miniFat[i]!);
    }
    firstMiniFatSector = allocChain(miniFatBytes);
    numMiniFatSectors = Math.ceil(miniFatBytes.length / sectorSize);
  }

  for (const meta of entryMeta) {
    if (meta.objectType === OLE2_OBJECT_STREAM && !meta.isMini && meta.data.length > 0) {
      meta.startSector = allocChain(meta.data);
    }
  }

  const totalDirEntries = 1 + entryMeta.length;
  const entriesPerSector = sectorSize / 128;
  const numDirSectors = Math.ceil(totalDirEntries / entriesPerSector);
  const dirBytes = new Uint8Array(numDirSectors * sectorSize);

  const rootChildId = entryMeta.length > 0 ? 1 : CFB_NOSTREAM;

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
    const defaultRight =
      meta.leftSiblingId === undefined && meta.rightSiblingId === undefined && i + 1 < entryMeta.length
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

  const entriesPerFatSector = sectorSize / 4;
  let numFatSectors = 1;
  while (sectors.length + numFatSectors > numFatSectors * entriesPerFatSector) {
    numFatSectors += 1;
  }

  const fatSectorIndices: number[] = [];
  for (let i = 0; i < numFatSectors; i++) {
    const secIdx = sectors.length;
    fatSectorIndices.push(secIdx);
    sectors.push(new Uint8Array(sectorSize));
    fatLinks.push(CFB_FATSECT);
  }

  for (let f = 0; f < numFatSectors; f++) {
    const sec = sectors[fatSectorIndices[f]!]!;
    for (let j = 0; j < entriesPerFatSector; j++) {
      const idx = f * entriesPerFatSector + j;
      writeU32LE(sec, j * 4, idx < fatLinks.length ? fatLinks[idx]! : CFB_FREESECT);
    }
  }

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