/**
 * Zero-dependency, bounded MS-CFB (OLE2 Compound File Binary) sniffer and directory reader.
 *
 * Implements read-only inspection per MS-CFB §2 with strict anti-DoS bounds:
 * - Zero execution of macros, ActiveX/COM servers, or external link monikers.
 * - Zero Node-only APIs (pure browser-safe Uint8Array / DataView-free bit operations).
 * - Cycle protection (visited sets) and physical sector caps on DIFAT, FAT, MiniFAT,
 *   directory sectors, and red-black directory sibling/child links.
 */

/** Exact 8-byte MS-CFB header signature: D0 CF 11 E0 A1 B1 1A E1. */
export const OLE2_CFB_SIGNATURE: readonly number[] = [
  0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1,
];

/** MS-CFB §2.1 sector number sentinels. */
export const CFB_MAX_REG_SECT = 0xffff_fffa;
export const CFB_DIFSECT = 0xffff_fffc;
export const CFB_FATSECT = 0xffff_fffd;
export const CFB_ENDOFCHAIN = 0xffff_fffe;
export const CFB_FREESECT = 0xffff_ffff;
export const CFB_NOSTREAM = 0xffff_ffff;

/** MS-CFB §2.6.1 directory entry object types. */
export const OLE2_OBJECT_UNKNOWN = 0;
export const OLE2_OBJECT_STORAGE = 1;
export const OLE2_OBJECT_STREAM = 2;
export const OLE2_OBJECT_ROOT_STORAGE = 5;

export type Ole2ObjectTypeName = 'Unknown' | 'Storage' | 'Stream' | 'RootStorage';

export type Ole2KnownClsidKind =
  | 'Equation.3'
  | 'MathType'
  | 'Word.Document'
  | 'Excel.Sheet'
  | 'PowerPoint.Show'
  | 'Package'
  | 'Visio'
  | 'AcroExch';

export interface Ole2KnownClsidInfo {
  readonly kind: Ole2KnownClsidKind;
  readonly label: string;
  readonly clsid: string;
}

export interface Ole2CfbHeader {
  readonly minorVersion: number;
  readonly majorVersion: 3 | 4;
  readonly byteOrder: number;
  readonly sectorShift: 9 | 12;
  readonly sectorSize: 512 | 4096;
  readonly miniSectorShift: 6;
  readonly miniSectorSize: 64;
  readonly numDirectorySectors: number;
  readonly numFatSectors: number;
  readonly firstDirSector: number;
  readonly transactionSignature: number;
  readonly miniStreamCutoffSize: 4096;
  readonly firstMiniFatSector: number;
  readonly numMiniFatSectors: number;
  readonly firstDifatSector: number;
  readonly numDifatSectors: number;
}

export interface Ole2DirectoryEntry {
  readonly id: number;
  readonly name: string;
  readonly objectType: number;
  readonly objectTypeName: Ole2ObjectTypeName;
  readonly colorFlag: number;
  readonly leftSiblingId: number;
  readonly rightSiblingId: number;
  readonly childId: number;
  readonly clsid: string | null;
  readonly knownClsid: Ole2KnownClsidInfo | null;
  readonly stateBits: number;
  readonly startSector: number;
  readonly streamSize: number;
  readonly usesMiniStream: boolean;
}

export interface Ole2CfbSummary {
  readonly header: Ole2CfbHeader;
  readonly entries: readonly Ole2DirectoryEntry[];
  readonly rootEntry: Ole2DirectoryEntry | null;
  readonly rootClsid: string | null;
  readonly knownClsids: readonly Ole2KnownClsidInfo[];
  readonly streamNames: readonly string[];
  readonly storageNames: readonly string[];
  readonly hasOle10Native: boolean;
  readonly hasEquationNative: boolean;
  readonly hasCompObj: boolean;
  readonly hasWordDocument: boolean;
  readonly hasWorkbook: boolean;
  readonly hasPowerPointDocument: boolean;
  readonly hasEncryptedPackage: boolean;
  readonly hasEncryptionInfo: boolean;
  readonly hasSummaryInformation: boolean;
  readonly hasVbaProject: boolean;
  readonly hasCyclicChain: boolean;
  readonly physicalSectorCount: number;
}

const CFB_HEADER_BYTES = 512;
const CFB_HEADER_DIFAT_COUNT = 109;
const CFB_DIR_ENTRY_BYTES = 128;
const CFB_BYTE_ORDER_LE = 0xfffe;
const CFB_MINI_SECTOR_SHIFT = 6;
const CFB_MINI_SECTOR_SIZE = 64;
const CFB_MINI_STREAM_CUTOFF = 4096;

/** Hard anti-DoS bounds. */
const MAX_FAT_SECTORS = 65_536;
const MAX_DIFAT_SECTORS = 4_096;
const MAX_CHAIN_SECTORS = 1_048_576;
const MAX_DIR_ENTRIES = 16_384;
const DEFAULT_MAX_STREAM_BYTES = 64 * 1024 * 1024;

const KNOWN_CLSID_TABLE: Readonly<Record<string, Omit<Ole2KnownClsidInfo, 'clsid'>>> = {
  '{0002CE02-0000-0000-C000-000000000046}': {
    kind: 'Equation.3',
    label: 'Microsoft Equation 3.0 (Equation.3)',
  },
  '{0002CE03-0000-0000-C000-000000000046}': {
    kind: 'MathType',
    label: 'Design Science MathType Equation',
  },
  '{00020900-0000-0000-C000-000000000046}': {
    kind: 'Word.Document',
    label: 'Microsoft Word 6/95 Document',
  },
  '{00020906-0000-0000-C000-000000000046}': {
    kind: 'Word.Document',
    label: 'Microsoft Word 97-2003 Document (Word.Document.8)',
  },
  '{00020907-0000-0000-C000-000000000046}': {
    kind: 'Word.Document',
    label: 'Microsoft Word Picture (Word.Picture.8)',
  },
  '{F4754C9B-64F5-4B40-8AF4-679732AC0607}': {
    kind: 'Word.Document',
    label: 'Microsoft Word Document (Word.Document.12)',
  },
  '{18A06B6B-2F3F-4E2B-A611-52BE631B2D22}': {
    kind: 'Word.Document',
    label: 'Microsoft Word Macro-Enabled Document (Word.DocumentMacroEnabled.12)',
  },
  '{00020810-0000-0000-C000-000000000046}': {
    kind: 'Excel.Sheet',
    label: 'Microsoft Excel 5/95 Worksheet (Excel.Sheet.5)',
  },
  '{00020820-0000-0000-C000-000000000046}': {
    kind: 'Excel.Sheet',
    label: 'Microsoft Excel 97-2003 Worksheet (Excel.Sheet.8)',
  },
  '{00020821-0000-0000-C000-000000000046}': {
    kind: 'Excel.Sheet',
    label: 'Microsoft Excel Chart (Excel.Chart.8)',
  },
  '{00020830-0000-0000-C000-000000000046}': {
    kind: 'Excel.Sheet',
    label: 'Microsoft Excel Worksheet (Excel.Sheet.12)',
  },
  '{00020832-0000-0000-C000-000000000046}': {
    kind: 'Excel.Sheet',
    label: 'Microsoft Excel Macro-Enabled Worksheet (Excel.SheetMacroEnabled.12)',
  },
  '{00020833-0000-0000-C000-000000000046}': {
    kind: 'Excel.Sheet',
    label: 'Microsoft Excel Binary Worksheet (Excel.SheetBinaryMacroEnabled.12)',
  },
  '{64818D10-4F9B-11CF-86EA-00AA00B929E8}': {
    kind: 'PowerPoint.Show',
    label: 'Microsoft PowerPoint 97-2003 Presentation (PowerPoint.Show.8)',
  },
  '{64818D11-4F9B-11CF-86EA-00AA00B929E8}': {
    kind: 'PowerPoint.Show',
    label: 'Microsoft PowerPoint Slide (PowerPoint.Slide.8)',
  },
  '{CF4F55F4-8F87-4D47-80BB-5808164BB3F8}': {
    kind: 'PowerPoint.Show',
    label: 'Microsoft PowerPoint Presentation (PowerPoint.Show.12)',
  },
  '{DC020317-E6E2-4A62-B9FA-B3EFE16626F4}': {
    kind: 'PowerPoint.Show',
    label: 'Microsoft PowerPoint Macro-Enabled Presentation (PowerPoint.ShowMacroEnabled.12)',
  },
  '{0003000C-0000-0000-C000-000000000046}': {
    kind: 'Package',
    label: 'OLE Packager Object (Package)',
  },
  '{00021A13-0000-0000-C000-000000000046}': {
    kind: 'Visio',
    label: 'Microsoft Visio Drawing (Visio.Drawing.5)',
  },
  '{00021A14-0000-0000-C000-000000000046}': {
    kind: 'Visio',
    label: 'Microsoft Visio Drawing (Visio.Drawing.11)',
  },
  '{00021A20-0000-0000-C000-000000000046}': {
    kind: 'Visio',
    label: 'Microsoft Visio Drawing',
  },
  '{B801CA65-A1FC-11D0-85AD-444553540000}': {
    kind: 'AcroExch',
    label: 'Adobe Acrobat Document (AcroExch.Document)',
  },
};

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)
  ) >>> 0;
}

function readU64AsClampedNumber(bytes: Uint8Array, offset: number): number {
  const lo = readU32LE(bytes, offset);
  const hi = readU32LE(bytes, offset + 4);
  if (hi === 0) return lo;
  // Clamp beyond Number.MAX_SAFE_INTEGER (2^53 - 1 => hi > 0x1FFFFF).
  if (hi > 0x001f_ffff) return Number.MAX_SAFE_INTEGER;
  return hi * 0x1_0000_0000 + lo;
}

function hexByte(value: number): string {
  return value.toString(16).toUpperCase().padStart(2, '0');
}

function hexU16(value: number): string {
  return value.toString(16).toUpperCase().padStart(4, '0');
}

function hexU32(value: number): string {
  return value.toString(16).toUpperCase().padStart(8, '0');
}

/**
 * Formats a 16-byte mixed-endian Microsoft GUID at `offset` as
 * `{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}`.
 */
export function formatOle2Clsid(bytes: Uint8Array, offset = 0): string {
  const d1 = readU32LE(bytes, offset);
  const d2 = readU16LE(bytes, offset + 4);
  const d3 = readU16LE(bytes, offset + 6);
  const d4a =
    hexByte(bytes[offset + 8]!) +
    hexByte(bytes[offset + 9]!);
  let d4b = '';
  for (let i = 10; i < 16; i++) {
    d4b += hexByte(bytes[offset + i]!);
  }
  return `{${hexU32(d1)}-${hexU16(d2)}-${hexU16(d3)}-${d4a}-${d4b}}`;
}

function isAllZeroBytes(bytes: Uint8Array, offset: number, length: number): boolean {
  for (let i = 0; i < length; i++) {
    if (bytes[offset + i] !== 0) return false;
  }
  return true;
}

/** Looks up a formatted `{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}` CLSID against known Office embedded object classes. */
export function identifyOle2Clsid(clsid: string | null): Ole2KnownClsidInfo | null {
  if (!clsid) return null;
  const normalized = clsid.toUpperCase();
  const entry = KNOWN_CLSID_TABLE[normalized];
  if (!entry) return null;
  return {
    clsid: normalized,
    kind: entry.kind,
    label: entry.label,
  };
}

/** Returns `true` when `bytes` starts with the exact 8-byte OLE2 CFB signature `D0 CF 11 E0 A1 B1 1A E1`. */
export function isOle2Cfb(bytes: Uint8Array): boolean {
  if (bytes.length < OLE2_CFB_SIGNATURE.length) return false;
  for (let i = 0; i < OLE2_CFB_SIGNATURE.length; i++) {
    if (bytes[i] !== OLE2_CFB_SIGNATURE[i]) return false;
  }
  return true;
}

function parseHeader(bytes: Uint8Array): Ole2CfbHeader | null {
  if (bytes.length < CFB_HEADER_BYTES || !isOle2Cfb(bytes)) {
    return null;
  }

  const minorVersion = readU16LE(bytes, 0x18);
  const majorVersion = readU16LE(bytes, 0x1a);
  const byteOrder = readU16LE(bytes, 0x1c);
  const sectorShift = readU16LE(bytes, 0x1e);
  const miniSectorShift = readU16LE(bytes, 0x20);

  if (byteOrder !== CFB_BYTE_ORDER_LE) return null;
  if (majorVersion !== 3 && majorVersion !== 4) return null;
  if (majorVersion === 3 && sectorShift !== 9) return null;
  if (majorVersion === 4 && sectorShift !== 12) return null;
  if (miniSectorShift !== CFB_MINI_SECTOR_SHIFT) return null;

  const numDirectorySectors = readU32LE(bytes, 0x28);
  const numFatSectors = readU32LE(bytes, 0x2c);
  const firstDirSector = readU32LE(bytes, 0x30);
  const transactionSignature = readU32LE(bytes, 0x34);
  const miniStreamCutoffSize = readU32LE(bytes, 0x38);
  const firstMiniFatSector = readU32LE(bytes, 0x3c);
  const numMiniFatSectors = readU32LE(bytes, 0x40);
  const firstDifatSector = readU32LE(bytes, 0x44);
  const numDifatSectors = readU32LE(bytes, 0x48);

  if (miniStreamCutoffSize !== CFB_MINI_STREAM_CUTOFF) return null;

  return {
    minorVersion,
    majorVersion,
    byteOrder,
    sectorShift: sectorShift as 9 | 12,
    sectorSize: (1 << sectorShift) as 512 | 4096,
    miniSectorShift: CFB_MINI_SECTOR_SHIFT,
    miniSectorSize: CFB_MINI_SECTOR_SIZE,
    numDirectorySectors,
    numFatSectors,
    firstDirSector,
    transactionSignature,
    miniStreamCutoffSize: CFB_MINI_STREAM_CUTOFF,
    firstMiniFatSector,
    numMiniFatSectors,
    firstDifatSector,
    numDifatSectors,
  };
}

interface ChainResult {
  readonly sectors: readonly number[];
  readonly cyclic: boolean;
  readonly outOfBounds: boolean;
}

function readChain(
  startSector: number,
  table: readonly number[],
  maxValidSector: number,
  maxLength: number,
): ChainResult {
  if (startSector === CFB_ENDOFCHAIN || startSector === CFB_FREESECT) {
    return { sectors: [], cyclic: false, outOfBounds: false };
  }
  if (startSector > CFB_MAX_REG_SECT) {
    return { sectors: [], cyclic: false, outOfBounds: true };
  }

  const cap = Math.min(maxLength, MAX_CHAIN_SECTORS);
  const sectors: number[] = [];
  const visited = new Set<number>();
  let sector = startSector;

  while (sector !== CFB_ENDOFCHAIN) {
    if (sector > CFB_MAX_REG_SECT || sector < 0 || sector >= maxValidSector || sector >= table.length) {
      return { sectors, cyclic: false, outOfBounds: true };
    }
    if (visited.has(sector)) {
      return { sectors, cyclic: true, outOfBounds: false };
    }
    if (sectors.length >= cap) {
      return { sectors, cyclic: false, outOfBounds: false };
    }
    visited.add(sector);
    sectors.push(sector);
    sector = table[sector]!;
  }

  return { sectors, cyclic: false, outOfBounds: false };
}

interface FatBuildResult {
  readonly fat: readonly number[];
  readonly hasCyclicChain: boolean;
}

function buildFatTable(
  bytes: Uint8Array,
  header: Ole2CfbHeader,
  physicalSectorCount: number,
): FatBuildResult {
  const ssize = header.sectorSize;
  const entriesPerSector = ssize >> 2;
  const maxFatSectors = Math.min(header.numFatSectors, physicalSectorCount, MAX_FAT_SECTORS);

  const fatSectorIds: number[] = [];
  const seenFatSectors = new Set<number>();
  let hasCyclicChain = false;

  const pushFatSectorId = (sec: number): void => {
    if (fatSectorIds.length >= maxFatSectors) return;
    if (sec > CFB_MAX_REG_SECT || sec >= physicalSectorCount) return;
    if (seenFatSectors.has(sec)) {
      hasCyclicChain = true;
      return;
    }
    seenFatSectors.add(sec);
    fatSectorIds.push(sec);
  };

  for (let i = 0; i < CFB_HEADER_DIFAT_COUNT; i++) {
    if (fatSectorIds.length >= maxFatSectors) break;
    const sec = readU32LE(bytes, 0x4c + i * 4);
    if (sec === CFB_FREESECT || sec === CFB_ENDOFCHAIN) continue;
    pushFatSectorId(sec);
  }

  if (
    fatSectorIds.length < maxFatSectors &&
    header.numDifatSectors > 0 &&
    header.firstDifatSector <= CFB_MAX_REG_SECT
  ) {
    const maxDifatSectors = Math.min(header.numDifatSectors, physicalSectorCount, MAX_DIFAT_SECTORS);
    const visitedDifat = new Set<number>();
    let difatSec = header.firstDifatSector;
    const difatDataSlots = entriesPerSector - 1;

    while (
      difatSec <= CFB_MAX_REG_SECT &&
      difatSec < physicalSectorCount &&
      visitedDifat.size < maxDifatSectors &&
      fatSectorIds.length < maxFatSectors
    ) {
      if (visitedDifat.has(difatSec)) {
        hasCyclicChain = true;
        break;
      }
      visitedDifat.add(difatSec);

      const off = (difatSec + 1) * ssize;
      if (off + ssize > bytes.length) break;

      for (let i = 0; i < difatDataSlots; i++) {
        if (fatSectorIds.length >= maxFatSectors) break;
        const sec = readU32LE(bytes, off + i * 4);
        if (sec === CFB_FREESECT || sec === CFB_ENDOFCHAIN) continue;
        pushFatSectorId(sec);
      }

      difatSec = readU32LE(bytes, off + difatDataSlots * 4);
    }
  }

  const fat: number[] = [];
  for (const fatSec of fatSectorIds) {
    const off = (fatSec + 1) * ssize;
    if (off + ssize > bytes.length) break;
    for (let j = 0; j < entriesPerSector; j++) {
      fat.push(readU32LE(bytes, off + j * 4));
    }
  }

  return { fat, hasCyclicChain };
}

function buildMiniFatTable(
  bytes: Uint8Array,
  header: Ole2CfbHeader,
  fat: readonly number[],
  physicalSectorCount: number,
): FatBuildResult {
  if (
    header.firstMiniFatSector === CFB_ENDOFCHAIN ||
    header.firstMiniFatSector === CFB_FREESECT ||
    header.numMiniFatSectors === 0
  ) {
    return { fat: [], hasCyclicChain: false };
  }

  const ssize = header.sectorSize;
  const entriesPerSector = ssize >> 2;
  const maxSectors = Math.min(header.numMiniFatSectors, physicalSectorCount, MAX_FAT_SECTORS);
  const chain = readChain(header.firstMiniFatSector, fat, physicalSectorCount, maxSectors);

  const miniFat: number[] = [];
  for (const sec of chain.sectors) {
    const off = (sec + 1) * ssize;
    if (off + ssize > bytes.length) break;
    for (let j = 0; j < entriesPerSector; j++) {
      miniFat.push(readU32LE(bytes, off + j * 4));
    }
  }

  return { fat: miniFat, hasCyclicChain: chain.cyclic };
}

function objectTypeToName(objectType: number): Ole2ObjectTypeName {
  switch (objectType) {
    case OLE2_OBJECT_STORAGE:
      return 'Storage';
    case OLE2_OBJECT_STREAM:
      return 'Stream';
    case OLE2_OBJECT_ROOT_STORAGE:
      return 'RootStorage';
    default:
      return 'Unknown';
  }
}

function decodeEntryName(bytes: Uint8Array, base: number): string {
  const rawNameByteLen = readU16LE(bytes, base + 0x40);
  if (rawNameByteLen < 2) return '';
  const nameByteLen = Math.min(rawNameByteLen, 64);
  const chars: string[] = [];
  for (let i = 0; i + 1 < nameByteLen; i += 2) {
    const code = readU16LE(bytes, base + i);
    if (code === 0) break;
    chars.push(String.fromCharCode(code));
  }
  return chars.join('');
}

interface DirectoryReadResult {
  readonly entries: readonly Ole2DirectoryEntry[];
  readonly hasCyclicChain: boolean;
}

function readDirectoryEntries(
  bytes: Uint8Array,
  header: Ole2CfbHeader,
  fat: readonly number[],
  physicalSectorCount: number,
): DirectoryReadResult {
  const ssize = header.sectorSize;
  const entriesPerSector = ssize / CFB_DIR_ENTRY_BYTES;
  const maxDirSectors = Math.min(
    Math.ceil(MAX_DIR_ENTRIES / entriesPerSector),
    physicalSectorCount,
  );

  const dirChain = readChain(header.firstDirSector, fat, physicalSectorCount, maxDirSectors);
  const entries: Ole2DirectoryEntry[] = [];
  let entryId = 0;

  for (const sec of dirChain.sectors) {
    const secOff = (sec + 1) * ssize;
    if (secOff + ssize > bytes.length) break;

    for (let slotOff = 0; slotOff < ssize; slotOff += CFB_DIR_ENTRY_BYTES) {
      if (entries.length >= MAX_DIR_ENTRIES) break;
      const base = secOff + slotOff;
      const objectType = bytes[base + 0x42]!;
      const id = entryId++;

      if (objectType === OLE2_OBJECT_UNKNOWN) {
        continue;
      }

      const name = decodeEntryName(bytes, base);
      const colorFlag = bytes[base + 0x43]!;
      const leftSiblingId = readU32LE(bytes, base + 0x44);
      const rightSiblingId = readU32LE(bytes, base + 0x48);
      const childId = readU32LE(bytes, base + 0x4c);
      const clsid = isAllZeroBytes(bytes, base + 0x50, 16)
        ? null
        : formatOle2Clsid(bytes, base + 0x50);
      const knownClsid = identifyOle2Clsid(clsid);
      const stateBits = readU32LE(bytes, base + 0x60);
      const startSector = readU32LE(bytes, base + 0x74);
      const streamSize =
        header.majorVersion === 3
          ? readU32LE(bytes, base + 0x78)
          : readU64AsClampedNumber(bytes, base + 0x78);

      const usesMiniStream =
        objectType === OLE2_OBJECT_STREAM &&
        streamSize > 0 &&
        streamSize < header.miniStreamCutoffSize;

      entries.push({
        id,
        name,
        objectType,
        objectTypeName: objectTypeToName(objectType),
        colorFlag,
        leftSiblingId,
        rightSiblingId,
        childId,
        clsid,
        knownClsid,
        stateBits,
        startSector,
        streamSize,
        usesMiniStream,
      });
    }
  }

  return { entries, hasCyclicChain: dirChain.cyclic };
}

function collectTopLevelEntries(
  entries: readonly Ole2DirectoryEntry[],
  rootEntry: Ole2DirectoryEntry | null,
): readonly Ole2DirectoryEntry[] {
  if (!rootEntry || rootEntry.childId === CFB_NOSTREAM) {
    return entries.filter((entry) => entry.objectType !== OLE2_OBJECT_ROOT_STORAGE);
  }

  const byId = new Map<number, Ole2DirectoryEntry>();
  for (const entry of entries) {
    byId.set(entry.id, entry);
  }

  const topLevel: Ole2DirectoryEntry[] = [];
  const visited = new Set<number>();
  const stack: number[] = [rootEntry.childId];

  while (stack.length > 0 && visited.size < MAX_DIR_ENTRIES) {
    const id = stack.pop()!;
    if (id === CFB_NOSTREAM || visited.has(id)) continue;
    visited.add(id);

    const entry = byId.get(id);
    if (!entry) continue;
    topLevel.push(entry);

    if (entry.leftSiblingId !== CFB_NOSTREAM) stack.push(entry.leftSiblingId);
    if (entry.rightSiblingId !== CFB_NOSTREAM) stack.push(entry.rightSiblingId);
  }

  // Fallback if red-black childId points to a missing entry in a malformed synthetic file.
  if (topLevel.length === 0) {
    return entries.filter((entry) => entry.objectType !== OLE2_OBJECT_ROOT_STORAGE);
  }

  return topLevel;
}

function stripLeadingControlPrefix(name: string): string {
  if (name.length > 0 && name.charCodeAt(0) < 0x20) {
    return name.slice(1);
  }
  return name;
}

/**
 * Parses an OLE2 CFB container header, FAT/DIFAT chains, and directory stream
 * with strict bounds and cycle protection. Returns `null` when the input is not
 * a valid MS-CFB container.
 */
export function parseOle2CfbSummary(bytes: Uint8Array): Ole2CfbSummary | null {
  const header = parseHeader(bytes);
  if (!header) return null;

  const physicalSectorCount =
    bytes.length >= header.sectorSize
      ? Math.floor((bytes.length - header.sectorSize) / header.sectorSize)
      : 0;

  const fatResult = buildFatTable(bytes, header, physicalSectorCount);
  const dirResult = readDirectoryEntries(bytes, header, fatResult.fat, physicalSectorCount);
  const miniFatResult = buildMiniFatTable(bytes, header, fatResult.fat, physicalSectorCount);

  const entries = dirResult.entries;
  const rootEntry =
    entries.find((entry) => entry.objectType === OLE2_OBJECT_ROOT_STORAGE) ?? null;

  const knownClsidMap = new Map<string, Ole2KnownClsidInfo>();
  const streamNames: string[] = [];
  const storageNames: string[] = [];

  let hasOle10Native = false;
  let hasEquationNative = false;
  let hasCompObj = false;
  let hasWordDocument = false;
  let hasWorkbook = false;
  let hasPowerPointDocument = false;
  let hasEncryptedPackage = false;
  let hasEncryptionInfo = false;
  let hasSummaryInformation = false;
  let hasVbaProject = false;

  for (const entry of entries) {
    if (entry.knownClsid && !knownClsidMap.has(entry.knownClsid.clsid)) {
      knownClsidMap.set(entry.knownClsid.clsid, entry.knownClsid);
    }

    if (entry.objectType === OLE2_OBJECT_STREAM) {
      streamNames.push(entry.name);
    } else if (entry.objectType === OLE2_OBJECT_STORAGE) {
      storageNames.push(entry.name);
    }

    const stripped = stripLeadingControlPrefix(entry.name);
    const upper = entry.name.toUpperCase();

    if (upper === 'VBA' || upper === '_VBA_PROJECT') {
      hasVbaProject = true;
    }

    if (entry.objectType === OLE2_OBJECT_STREAM) {
      if (stripped === 'Ole10Native') hasOle10Native = true;
      else if (entry.name === 'Equation Native') hasEquationNative = true;
      else if (stripped === 'CompObj') hasCompObj = true;
      else if (entry.name === 'WordDocument') hasWordDocument = true;
      else if (entry.name === 'Workbook' || entry.name === 'Book') hasWorkbook = true;
      else if (entry.name === 'PowerPoint Document') hasPowerPointDocument = true;
      else if (entry.name === 'EncryptedPackage') hasEncryptedPackage = true;
      else if (entry.name === 'EncryptionInfo') hasEncryptionInfo = true;
      else if (
        stripped === 'SummaryInformation' ||
        stripped === 'DocumentSummaryInformation'
      ) {
        hasSummaryInformation = true;
      }
    }
  }

  return {
    header,
    entries,
    rootEntry,
    rootClsid: rootEntry?.clsid ?? null,
    knownClsids: Array.from(knownClsidMap.values()),
    streamNames,
    storageNames,
    hasOle10Native,
    hasEquationNative,
    hasCompObj,
    hasWordDocument,
    hasWorkbook,
    hasPowerPointDocument,
    hasEncryptedPackage,
    hasEncryptionInfo,
    hasSummaryInformation,
    hasVbaProject,
    hasCyclicChain:
      fatResult.hasCyclicChain || dirResult.hasCyclicChain || miniFatResult.hasCyclicChain,
    physicalSectorCount,
  };
}

/**
 * Bounded read of a top-level OLE2 CFB stream (supporting both regular FAT and
 * 64-byte MiniFAT streams). Returns `null` if the container is invalid, the
 * stream is absent, or its sector chain is cyclic/corrupt.
 */
export function readOle2Stream(
  bytes: Uint8Array,
  streamName: string,
  maxBytes: number = DEFAULT_MAX_STREAM_BYTES,
): Uint8Array | null {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return null;

  const header = parseHeader(bytes);
  if (!header) return null;

  const physicalSectorCount =
    bytes.length >= header.sectorSize
      ? Math.floor((bytes.length - header.sectorSize) / header.sectorSize)
      : 0;

  const fatResult = buildFatTable(bytes, header, physicalSectorCount);
  const dirResult = readDirectoryEntries(bytes, header, fatResult.fat, physicalSectorCount);
  const entries = dirResult.entries;
  if (entries.length === 0) return null;

  const rootEntry =
    entries.find((entry) => entry.objectType === OLE2_OBJECT_ROOT_STORAGE) ?? null;
  const topLevel = collectTopLevelEntries(entries, rootEntry);

  let target = topLevel.find(
    (entry) => entry.objectType === OLE2_OBJECT_STREAM && entry.name === streamName,
  );
  if (!target && streamName.length > 0 && streamName.charCodeAt(0) >= 0x20) {
    target = topLevel.find(
      (entry) =>
        entry.objectType === OLE2_OBJECT_STREAM &&
        stripLeadingControlPrefix(entry.name) === streamName,
    );
  }

  if (!target) return null;

  const effectiveCap = Math.floor(maxBytes);
  const requestedBytes = Math.min(target.streamSize, effectiveCap);
  if (requestedBytes <= 0) return new Uint8Array(0);

  if (
    target.startSector === CFB_ENDOFCHAIN ||
    target.startSector === CFB_FREESECT
  ) {
    return new Uint8Array(0);
  }

  const ssize = header.sectorSize;

  if (target.streamSize < header.miniStreamCutoffSize) {
    if (!rootEntry || rootEntry.streamSize === 0) return null;

    const miniFatResult = buildMiniFatTable(
      bytes,
      header,
      fatResult.fat,
      physicalSectorCount,
    );
    if (miniFatResult.hasCyclicChain || miniFatResult.fat.length === 0) {
      return null;
    }

    const rootMaxSectors = Math.min(
      Math.ceil(rootEntry.streamSize / ssize) + 1,
      physicalSectorCount,
      MAX_CHAIN_SECTORS,
    );
    const rootChain = readChain(
      rootEntry.startSector,
      fatResult.fat,
      physicalSectorCount,
      rootMaxSectors,
    );
    if (rootChain.cyclic || rootChain.outOfBounds || rootChain.sectors.length === 0) {
      return null;
    }

    const rootAvailableBytes = Math.min(
      rootEntry.streamSize,
      rootChain.sectors.length * ssize,
    );
    const maxMiniSectors = Math.floor(rootAvailableBytes / header.miniSectorSize);
    if (maxMiniSectors <= 0) return null;

    const neededMiniSectors = Math.min(
      Math.ceil(requestedBytes / header.miniSectorSize) + 1,
      maxMiniSectors,
      miniFatResult.fat.length,
    );
    const miniChain = readChain(
      target.startSector,
      miniFatResult.fat,
      maxMiniSectors,
      neededMiniSectors,
    );
    if (miniChain.cyclic || miniChain.outOfBounds) {
      return null;
    }

    const outputLength = Math.min(
      requestedBytes,
      miniChain.sectors.length * header.miniSectorSize,
      rootAvailableBytes,
    );
    const out = new Uint8Array(outputLength);
    let written = 0;

    for (const miniSec of miniChain.sectors) {
      if (written >= outputLength) break;
      const miniByteOffset = miniSec * header.miniSectorSize;
      const rootSectorIdx = Math.floor(miniByteOffset / ssize);
      const inSectorOff = miniByteOffset % ssize;
      const physSector = rootChain.sectors[rootSectorIdx];
      if (physSector === undefined) break;

      const fileOff = (physSector + 1) * ssize + inSectorOff;
      const availableInRoot = rootAvailableBytes - miniByteOffset;
      const take = Math.min(
        header.miniSectorSize,
        outputLength - written,
        availableInRoot,
        bytes.length - fileOff,
      );
      if (take <= 0) break;

      out.set(bytes.subarray(fileOff, fileOff + take), written);
      written += take;
    }

    return written === outputLength ? out : out.subarray(0, written);
  }

  const maxRegularSectors = Math.min(
    Math.ceil(requestedBytes / ssize) + 1,
    physicalSectorCount,
    MAX_CHAIN_SECTORS,
  );
  const chain = readChain(
    target.startSector,
    fatResult.fat,
    physicalSectorCount,
    maxRegularSectors,
  );
  if (chain.cyclic || chain.outOfBounds) {
    return null;
  }

  const outputLength = Math.min(requestedBytes, chain.sectors.length * ssize);
  const out = new Uint8Array(outputLength);
  let written = 0;

  for (const sec of chain.sectors) {
    if (written >= outputLength) break;
    const fileOff = (sec + 1) * ssize;
    const take = Math.min(ssize, outputLength - written, bytes.length - fileOff);
    if (take <= 0) break;
    out.set(bytes.subarray(fileOff, fileOff + take), written);
    written += take;
  }

  return written === outputLength ? out : out.subarray(0, written);
}

/** Parsed metadata from a `\u0001Ole10Native` stream (MS-OLEDS embedded-object wrapper). */
export interface Ole10NativeInfo {
  /** Object flags in the Ole10Native header (`2` = embedded, `1` = linked). */
  readonly flags: number;
  /** Short ANSI file name embedded in the wrapper, when present. */
  readonly embeddedFileName?: string;
}

/**
 * Reads the embedded short file name from an Ole10Native stream payload.
 * Returns `undefined` when the buffer is too short or not a recognized embedded-object layout.
 */
export function parseOle10NativeInfo(bytes: Uint8Array): Ole10NativeInfo | undefined {
  if (bytes.length < 8) return undefined;
  const flags = readU32LE(bytes, 4);
  if (flags !== 1 && flags !== 2 && flags !== 3) return undefined;
  let offset = 8;
  const readAsciiZ = (): string | undefined => {
    if (offset >= bytes.length) return undefined;
    let end = offset;
    while (end < bytes.length && bytes[end]! !== 0) end++;
    const slice = bytes.subarray(offset, end);
    offset = Math.min(bytes.length, end + 1);
    if (slice.length === 0) return undefined;
    let s = '';
    for (let i = 0; i < slice.length; i++) s += String.fromCharCode(slice[i]!);
    return s.length > 0 ? s : undefined;
  };
  const embeddedFileName = readAsciiZ();
  return {
    flags,
    ...(embeddedFileName !== undefined ? { embeddedFileName } : {}),
  };
}

/** High-level inspection of an OOXML OLE package part (`embeddings/oleObjectN.bin`). */
export interface OleEmbedPackageSummary {
  readonly progId?: string;
  readonly knownKind?: Ole2KnownClsidKind;
  readonly knownLabel?: string;
  readonly embeddedFileName?: string;
  readonly streamNames: readonly string[];
  readonly hasOle10Native: boolean;
  readonly hasEquationNative: boolean;
}

/**
 * Identifies legacy Office streams inside an OLE package without activating COM servers.
 * `progId` may come from the host `o:OLEObject/@ProgID` or `p:oleObj/@progId`.
 */
export function inspectOleEmbedPackage(bytes: Uint8Array, progId?: string): OleEmbedPackageSummary | undefined {
  if (!isOle2Cfb(bytes)) return undefined;
  const summary = parseOle2CfbSummary(bytes);
  if (summary === null) return undefined;
  const known = summary.knownClsids[0];
  const nativeBytes = readOle2Stream(bytes, 'Ole10Native', 64 * 1024);
  const ole10 = nativeBytes !== null ? parseOle10NativeInfo(nativeBytes) : undefined;
  const trimmedProg = progId !== undefined && progId.trim() !== '' ? progId.trim() : undefined;
  return {
    ...(trimmedProg !== undefined ? { progId: trimmedProg } : {}),
    ...(known !== undefined ? { knownKind: known.kind, knownLabel: known.label } : {}),
    ...(ole10?.embeddedFileName !== undefined ? { embeddedFileName: ole10.embeddedFileName } : {}),
    streamNames: summary.streamNames,
    hasOle10Native: summary.hasOle10Native,
    hasEquationNative: summary.hasEquationNative,
  };
}

/** Human-readable label for diagnostics and image alt text. */
export function formatOleEmbedLabel(summary: OleEmbedPackageSummary): string {
  const parts: string[] = [];
  if (summary.embeddedFileName !== undefined) parts.push(summary.embeddedFileName);
  const type =
    summary.progId ??
    summary.knownLabel ??
    (summary.hasEquationNative ? 'Equation' : summary.hasOle10Native ? 'OLE package' : undefined);
  if (type !== undefined) parts.push(`(${type})`);
  return parts.length > 0 ? parts.join(' ') : 'Embedded OLE object';
}
