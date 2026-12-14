import { DocumentParseError } from '../../errors.js';
import { findDescendant, getAttr, parseXml, type XmlElement } from '../../xml/parser.js';
import type { WasmCryptoModule } from '../odf/decrypt.js';

const ENDOFCHAIN = 0xffff_fffe;
const FREESECT = 0xffff_ffff;
const FATSECT = 0xffff_fffd;
const ENCRYPTED_MSG = 'Invalid password or corrupted encrypted OOXML package';

const ENC_XML_NS = 'http://schemas.microsoft.com/office/2006/encryption';
const ENC_P_NS = 'http://schemas.microsoft.com/office/2006/keyEncryptor/password';

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)
  ) >>> 0;
}

function readU64LE(bytes: Uint8Array, offset: number): bigint {
  const lo = BigInt(readU32LE(bytes, offset));
  const hi = BigInt(readU32LE(bytes, offset + 4));
  return lo | (hi << 32n);
}

interface DirectoryEntry {
  readonly name: string;
  readonly objectType: number;
  readonly startSector: number;
  readonly streamSize: number;
}

function sectorSize(header: Uint8Array): number {
  const shift = readU16LE(header, 30);
  if (shift < 7 || shift > 22) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
  return 1 << shift;
}

function miniSectorSize(header: Uint8Array): number {
  const shift = readU16LE(header, 32);
  if (shift < 6 || shift > 20) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
  return 1 << shift;
}

function readFat(header: Uint8Array, bytes: Uint8Array, ssize: number): number[] {
  const fat: number[] = [];
  for (let i = 0; i < 109; i++) {
    const sec = readU32LE(header, 76 + i * 4);
    if (sec === FREESECT || sec === ENDOFCHAIN || sec === FATSECT || sec === 0) continue;
    const off = (sec + 1) * ssize;
    if (off + ssize > bytes.length) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
    for (let j = 0; j < ssize / 4; j++) fat.push(readU32LE(bytes, off + j * 4));
  }
  return fat;
}

function readChain(
  start: number,
  fat: readonly number[],
  maxSectors: number,
): number[] {
  const chain: number[] = [];
  const seen = new Set<number>();
  let sector = start;
  while (sector !== ENDOFCHAIN && sector !== FREESECT) {
    if (seen.has(sector)) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
    seen.add(sector);
    chain.push(sector);
    if (chain.length > maxSectors) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
    if (sector < 0 || sector >= fat.length) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
    sector = fat[sector]!;
  }
  return chain;
}

function readDirectory(bytes: Uint8Array, header: Uint8Array, ssize: number, fat: readonly number[]): DirectoryEntry[] {
  const dirStart = readU32LE(header, 48);
  const chain = readChain(dirStart, fat, 1024);
  const entries: DirectoryEntry[] = [];
  for (const sec of chain) {
    const off = (sec + 1) * ssize;
    if (off + ssize > bytes.length) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
    for (let i = 0; i < ssize; i += 128) {
      const base = off + i;
      let nameLen = readU16LE(bytes, base + 64);
      if (nameLen < 2) {
        entries.push({ name: '', objectType: 0, startSector: 0, streamSize: 0 });
        continue;
      }
      nameLen = Math.min(nameLen, 64);
      const nameChars: string[] = [];
      for (let j = 0; j + 1 < nameLen; j += 2) {
        const code = bytes[base + j]! | (bytes[base + j + 1]! << 8);
        if (code === 0) break;
        nameChars.push(String.fromCharCode(code));
      }
      const name = nameChars.join('');
      const objectType = bytes[base + 66]!;
      const startSector = readU32LE(bytes, base + 116);
      const streamSize = readU32LE(bytes, base + 120);
      entries.push({ name, objectType, startSector, streamSize });
    }
  }
  return entries;
}

function readStreamData(
  entry: DirectoryEntry,
  bytes: Uint8Array,
  header: Uint8Array,
  ssize: number,
  mssize: number,
  fat: readonly number[],
  miniFat: readonly number[],
  rootEntry: DirectoryEntry,
): Uint8Array {
  const size = entry.streamSize;
  if (size === 0) return new Uint8Array();

  const readMain = (start: number): Uint8Array => {
    const chain = readChain(start, fat, Math.ceil(size / ssize) + 4);
    const out = new Uint8Array(size);
    let written = 0;
    for (const sec of chain) {
      const off = (sec + 1) * ssize;
      if (off + ssize > bytes.length) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
      const take = Math.min(ssize, size - written);
      out.set(bytes.subarray(off, off + take), written);
      written += take;
      if (written >= size) break;
    }
    return out;
  };

  if (size < readU32LE(header, 56) && entry.objectType === 2 && miniFat.length > 0) {
    const miniChain = readChain(entry.startSector, miniFat, Math.ceil(size / mssize) + 8);
    const miniStream = readMain(rootEntry.startSector);
    const out = new Uint8Array(size);
    let written = 0;
    for (const sec of miniChain) {
      const off = sec * mssize;
      if (off + mssize > miniStream.length) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
      const take = Math.min(mssize, size - written);
      out.set(miniStream.subarray(off, off + take), written);
      written += take;
      if (written >= size) break;
    }
    return out;
  }
  return readMain(entry.startSector);
}

function readMiniFat(header: Uint8Array, bytes: Uint8Array, ssize: number, fat: readonly number[]): number[] {
  const start = readU32LE(header, 60);
  const count = readU32LE(header, 64);
  if (start === ENDOFCHAIN || count === 0) return [];
  const chain = readChain(start, fat, count + 8);
  const miniFat: number[] = [];
  for (const sec of chain) {
    const off = (sec + 1) * ssize;
    if (off + ssize > bytes.length) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
    for (let j = 0; j < ssize / 4; j++) miniFat.push(readU32LE(bytes, off + j * 4));
  }
  return miniFat;
}

export function readCfbfStreams(bytes: Uint8Array): Map<string, Uint8Array> {
  const magic = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  if (bytes.length < 512 || !magic.every((b, i) => bytes[i] === b)) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
  }
  const header = bytes.subarray(0, 512);
  const ssize = sectorSize(header);
  const mssize = miniSectorSize(header);
  let fat = readFat(header, bytes, ssize);
  const sectorCount = Math.max(0, Math.floor((bytes.length - 512) / 512));
  if (fat.length > sectorCount) fat = fat.slice(0, sectorCount);
  while (fat.length < sectorCount) fat.push(FREESECT);
  const miniFat = readMiniFat(header, bytes, ssize, fat);
  const dirEntries = readDirectory(bytes, header, ssize, fat);
  const root = dirEntries[0];
  if (root === undefined) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);

  const out = new Map<string, Uint8Array>();
  for (const entry of dirEntries) {
    if (entry.objectType !== 2 || entry.name === '') continue;
    const data = readStreamData(entry, bytes, header, ssize, mssize, fat, miniFat, root);
    out.set(entry.name, data);
  }
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  b[0] = n & 0xff;
  b[1] = (n >> 8) & 0xff;
  b[2] = (n >> 16) & 0xff;
  b[3] = (n >> 24) & 0xff;
  return b;
}

type HashAlgo = 'sha1' | 'sha256' | 'sha512';

function normalizeHash(name: string | undefined): HashAlgo {
  const n = (name ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (n.includes('512')) return 'sha512';
  if (n.includes('256')) return 'sha256';
  return 'sha1';
}

async function digest(algo: HashAlgo, data: Uint8Array, wasm: WasmCryptoModule): Promise<Uint8Array> {
  if (algo === 'sha1') return wasm.sha1(data);
  if (algo === 'sha256') return wasm.sha256(data);
  if (typeof globalThis.crypto?.subtle !== 'undefined') {
    const buf = await globalThis.crypto.subtle.digest('SHA-512', data);
    return new Uint8Array(buf);
  }
  throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
}

interface AgileKeyData {
  readonly salt: Uint8Array;
  readonly hash: HashAlgo;
  readonly keyBits: number;
  readonly blockSize: number;
}

interface AgileEncryptedKey {
  readonly spinCount: number;
  readonly salt: Uint8Array;
  readonly hash: HashAlgo;
  readonly encryptedVerifierHashInput: Uint8Array;
  readonly encryptedVerifierHashValue: Uint8Array;
  readonly encryptedKeyValue: Uint8Array;
}

function parseAgileEncryptionInfo(stream: Uint8Array): { keyData: AgileKeyData; encryptedKey: AgileEncryptedKey } {
  if (stream.length < 8) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
  const verMajor = readU32LE(stream, 0);
  const verMinor = readU32LE(stream, 4);
  if (verMajor !== 4 || verMinor !== 4) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Unsupported or corrupt EncryptionInfo header');
  }
  const xml = new TextDecoder().decode(stream.subarray(8));
  const root = parseXml(xml, 'EncryptionInfo');
  const keyDataEl = findDescendant(root, ENC_XML_NS, 'keyData');
  if (keyDataEl === undefined) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);

  const attr = (el: XmlElement, name: string): string | undefined =>
    getAttr(el, ENC_XML_NS, name) ?? getAttr(el, ENC_P_NS, name) ?? getAttr(el, null, name);

  const salt = base64ToBytes(attr(keyDataEl, 'saltValue') ?? '');
  const hash = normalizeHash(attr(keyDataEl, 'hashAlgorithm'));
  const keyBits = Number(attr(keyDataEl, 'keyBits'));
  const blockSize = Number(attr(keyDataEl, 'blockSize'));

  const ke = findDescendant(root, ENC_XML_NS, 'keyEncryptor');
  const encKey = ke === undefined ? undefined : findDescendant(ke, ENC_P_NS, 'encryptedKey');
  if (encKey === undefined) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);

  const ekSalt = base64ToBytes(attr(encKey, 'saltValue') ?? '');
  const spinCount = Number(attr(encKey, 'spinCount'));
  const ekHash = normalizeHash(attr(encKey, 'hashAlgorithm'));
  return {
    keyData: { salt, hash, keyBits, blockSize },
    encryptedKey: {
      spinCount,
      salt: ekSalt,
      hash: ekHash,
      encryptedVerifierHashInput: base64ToBytes(attr(encKey, 'encryptedVerifierHashInput') ?? ''),
      encryptedVerifierHashValue: base64ToBytes(attr(encKey, 'encryptedVerifierHashValue') ?? ''),
      encryptedKeyValue: base64ToBytes(attr(encKey, 'encryptedKeyValue') ?? ''),
    },
  };
}

function base64ToBytes(b64: string): Uint8Array {
  const normalized = b64.replace(/\s+/g, '');
  if (normalized.length === 0) return new Uint8Array();
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(normalized, 'base64'));
  }
  const bin = atob(normalized);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function utf16lePassword(password: string): Uint8Array {
  const out = new Uint8Array(password.length * 2);
  for (let i = 0; i < password.length; i++) {
    const code = password.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = code >> 8;
  }
  return out;
}

async function agilePasswordKey(
  password: string,
  salt: Uint8Array,
  hash: HashAlgo,
  spinCount: number,
  wasm: WasmCryptoModule,
): Promise<Uint8Array> {
  const pw = utf16lePassword(password);
  let h = await digest(hash, concatBytes([salt, pw]), wasm);
  for (let i = 0; i < spinCount; i++) {
    h = await digest(hash, concatBytes([u32le(i), h]), wasm);
  }
  return h;
}

async function agileBlockKey(hash: HashAlgo, salt: Uint8Array, block: number, wasm: WasmCryptoModule): Promise<Uint8Array> {
  return digest(hash, concatBytes([salt, u32le(block)]), wasm);
}

async function defaultWasm(): Promise<WasmCryptoModule & { sha1(d: Uint8Array): Uint8Array; sha256(d: Uint8Array): Uint8Array }> {
  // @ts-expect-error Resolved at runtime by the host bundler / vitest alias (optional peer package).
  const mod = await import('@office-document-viewer/wasm-crypto');
  return mod.loadWasmCrypto();
}

export async function decryptOoxmlCfbf(
  bytes: Uint8Array,
  password: string,
  crypto?: WasmCryptoModule,
): Promise<Uint8Array> {
  const streams = readCfbfStreams(bytes);
  const encInfo = streams.get('EncryptionInfo');
  const encPackage = streams.get('EncryptedPackage');
  if (encInfo === undefined || encPackage === undefined) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
  }

  const wasm = (crypto ?? (await defaultWasm())) as WasmCryptoModule & {
    sha1(d: Uint8Array): Uint8Array;
    sha256(d: Uint8Array): Uint8Array;
    decryptAes256Cbc(p: { key: Uint8Array; iv: Uint8Array; ciphertext: Uint8Array; unpadPkcs7?: boolean }): Uint8Array;
  };

  const { keyData, encryptedKey } = parseAgileEncryptionInfo(encInfo);
  const hash = encryptedKey.hash;
  const pwdKey = await agilePasswordKey(password, encryptedKey.salt, hash, encryptedKey.spinCount, wasm);

  const decryptBlob = async (cipher: Uint8Array, block: number): Promise<Uint8Array> => {
    const ivFull = await agileBlockKey(hash, encryptedKey.salt, block, wasm);
    const iv = ivFull.subarray(0, 16);
    try {
      return wasm.decryptAes256Cbc({ key: pwdKey.subarray(0, 32), iv, ciphertext: cipher, unpadPkcs7: true });
    } catch {
      throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
    }
  };

  const verifierInput = await decryptBlob(encryptedKey.encryptedVerifierHashInput, 0);
  const verifierHash = await decryptBlob(encryptedKey.encryptedVerifierHashValue, 1);
  const expected = await digest(hash, verifierInput, wasm);
  const compareLen = Math.min(expected.length, verifierHash.length);
  let diff = 0;
  for (let i = 0; i < compareLen; i++) diff |= expected[i]! ^ verifierHash[i]!;
  if (diff !== 0 || expected.length !== verifierHash.length) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
  }

  const intermediate = await decryptBlob(encryptedKey.encryptedKeyValue, 2);
  const segKey = intermediate.subarray(0, 32);

  const segmentSize = 4096;
  const plainParts: Uint8Array[] = [];
  for (let seg = 0; seg * segmentSize < encPackage.length; seg++) {
    const start = seg * segmentSize;
    const chunk = encPackage.subarray(start, Math.min(start + segmentSize, encPackage.length));
    if (chunk.length === 0) break;
    const ivFull = await agileBlockKey(hash, keyData.salt, seg, wasm);
    const iv = ivFull.subarray(0, 16);
    try {
      plainParts.push(wasm.decryptAes256Cbc({ key: segKey, iv, ciphertext: chunk, unpadPkcs7: false }));
    } catch {
      throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
    }
  }

  const combined = concatBytes(plainParts);
  if (combined.length < 8) throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
  const plainSize = Number(readU64LE(combined, 0));
  if (!Number.isSafeInteger(plainSize) || plainSize < 0 || plainSize > combined.length - 8) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MSG);
  }
  return combined.subarray(8, 8 + plainSize);
}