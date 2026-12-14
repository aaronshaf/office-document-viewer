import { inflateSync } from 'fflate';
import { getPartBytes, getPartText, hasPart, type Archive } from '../../archive/zip.js';
import { DocumentParseError } from '../../errors.js';
import { childElements, getAttr, parseXml, type XmlElement } from '../../xml/parser.js';

const MANIFEST_NS = 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0';

/** Subset of `@office-document-viewer/wasm-crypto` used for ODF decryption (injected in tests). */
export interface WasmCryptoModule {
  sha1(data: Uint8Array): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  decryptAes256Cbc(params: {
    key: Uint8Array;
    iv: Uint8Array;
    ciphertext: Uint8Array;
    unpadPkcs7?: boolean;
  }): Uint8Array;
  decryptOdfStream(params: {
    readonly password: string;
    readonly salt: Uint8Array;
    readonly ciphertext: Uint8Array;
    readonly cipher: 'blowfish-cfb' | 'aes256-cbc' | 'aes256-gcm';
    readonly iv: Uint8Array;
    readonly startKeyHash?: 'sha1' | 'sha256';
    readonly keyDerivation:
      | { readonly kind: 'pbkdf2'; readonly iterations: number; readonly keySize: number }
      | {
          readonly kind: 'argon2id';
          readonly iterations: number;
          readonly memoryKiB: number;
          readonly lanes: number;
          readonly keySize: number;
        };
    readonly checksum?: Uint8Array;
    readonly checksumType?: string;
    readonly unpadPkcs7?: boolean;
  }): Uint8Array;
}

const ENCRYPTED_MESSAGE = 'Invalid password or corrupted encrypted ODF stream';

function manifestAttr(el: XmlElement | undefined, name: string): string | undefined {
  return getAttr(el, MANIFEST_NS, name);
}

function hasEncryptionData(root: XmlElement): boolean {
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const el = stack.pop() as XmlElement;
    if (el.localName === 'encryption-data') return true;
    for (const child of el.children) {
      if (child.type === 'element') stack.push(child);
    }
  }
  return false;
}

export function isEncryptedOdfArchive(archive: Archive): boolean {
  if (!hasPart(archive, 'META-INF/manifest.xml')) return false;
  try {
    const root = parseXml(getPartText(archive, 'META-INF/manifest.xml'), 'META-INF/manifest.xml');
    return hasEncryptionData(root);
  } catch {
    return false;
  }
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

function normalizeFullPath(raw: string): string {
  return raw.startsWith('/') ? raw.slice(1) : raw;
}

function parseCipher(algorithmName: string | undefined): 'blowfish-cfb' | 'aes256-cbc' | 'aes256-gcm' | undefined {
  if (algorithmName === undefined) return undefined;
  const lower = algorithmName.toLowerCase();
  if (lower.includes('blowfish')) return 'blowfish-cfb';
  if (lower.includes('aes256-gcm') || lower.includes('gcm')) return 'aes256-gcm';
  if (lower.includes('aes256-cbc') || lower.includes('aes256') || lower.includes('xmlenc#aes')) return 'aes256-cbc';
  return undefined;
}

function parseStartKeyHash(enc: XmlElement): 'sha1' | 'sha256' {
  const start = childElements(enc, MANIFEST_NS, 'start-key-generation')[0];
  const name = manifestAttr(start, 'start-key-generation-name')?.toLowerCase() ?? '';
  if (name.includes('sha-256') || name.includes('sha256')) return 'sha256';
  return 'sha1';
}

function parseKeyDerivation(enc: XmlElement):
  | { kind: 'pbkdf2'; iterations: number; keySize: number }
  | { kind: 'argon2id'; iterations: number; memoryKiB: number; lanes: number; keySize: number }
  | undefined {
  const kdf = childElements(enc, MANIFEST_NS, 'key-derivation')[0];
  if (kdf === undefined) return undefined;
  const name = (manifestAttr(kdf, 'key-derivation-name') ?? '').toLowerCase();
  const keySize = Number(manifestAttr(kdf, 'key-size'));
  if (!Number.isFinite(keySize) || keySize <= 0) return undefined;
  if (name.includes('argon2')) {
    const iterations = Number(manifestAttr(kdf, 'iteration-count'));
    const memoryKiB = Number(manifestAttr(kdf, 'memory') ?? manifestAttr(kdf, 'memory-kib'));
    const lanes = Number(manifestAttr(kdf, 'lanes') ?? 1);
    if (!Number.isFinite(iterations) || !Number.isFinite(memoryKiB)) return undefined;
    return {
      kind: 'argon2id',
      iterations,
      memoryKiB,
      lanes: Number.isFinite(lanes) && lanes > 0 ? lanes : 1,
      keySize,
    };
  }
  const iterations = Number(manifestAttr(kdf, 'iteration-count'));
  if (!Number.isFinite(iterations)) return undefined;
  return { kind: 'pbkdf2', iterations, keySize };
}

function stripEncryptionFromManifest(manifestXml: string): string {
  return manifestXml.replace(/<(?:[\w.-]+:)?encryption-data\b[^>]*>[\s\S]*?<\/(?:[\w.-]+:)?encryption-data>/gi, '');
}

function cloneArchiveParts(archive: Archive): { parts: Map<string, Uint8Array>; lowerIndex: Map<string, string>; totalBytes: number } {
  const parts = new Map<string, Uint8Array>();
  const lowerIndex = new Map<string, string>();
  let totalBytes = 0;
  for (const [path, bytes] of archive.parts) {
    const copy = new Uint8Array(bytes);
    parts.set(path, copy);
    totalBytes += copy.length;
    const lower = path.toLowerCase();
    if (!lowerIndex.has(lower)) lowerIndex.set(lower, path);
  }
  return { parts, lowerIndex, totalBytes };
}

async function defaultWasm(): Promise<WasmCryptoModule> {
  // @ts-expect-error Resolved at runtime by the host bundler / vitest alias (optional peer package).
  const mod = await import('@office-document-viewer/wasm-crypto');
  return mod.loadWasmCrypto();
}

function mapCryptoError(e: unknown): never {
  throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MESSAGE, { cause: e });
}

export async function decryptOdfArchive(
  archive: Archive,
  password: string,
  crypto?: WasmCryptoModule,
): Promise<Archive> {
  if (!hasPart(archive, 'META-INF/manifest.xml')) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', ENCRYPTED_MESSAGE, { part: 'META-INF/manifest.xml' });
  }
  const manifestText = getPartText(archive, 'META-INF/manifest.xml');
  const root = parseXml(manifestText, 'META-INF/manifest.xml');
  const wasm = crypto ?? (await defaultWasm());
  const { parts, lowerIndex, totalBytes: startTotal } = cloneArchiveParts(archive);
  let totalBytes = startTotal;

  for (const entry of childElements(root, MANIFEST_NS, 'file-entry')) {
    const enc = childElements(entry, MANIFEST_NS, 'encryption-data')[0];
    if (enc === undefined) continue;

    const fullPath = manifestAttr(entry, 'full-path');
    if (fullPath === undefined) continue;
    const partPath = normalizeFullPath(fullPath);
    if (partPath === '' || !parts.has(partPath)) continue;

    const algorithm = childElements(enc, MANIFEST_NS, 'algorithm')[0];
    const cipher = parseCipher(manifestAttr(algorithm, 'algorithm-name'));
    if (cipher === undefined) mapCryptoError(new Error('unsupported cipher'));

    const ivB64 =
      manifestAttr(algorithm, 'initialisation-vector') ?? manifestAttr(algorithm, 'initialization-vector');
    if (ivB64 === undefined) mapCryptoError(new Error('missing IV'));
    const iv = base64ToBytes(ivB64);

    const kdf = parseKeyDerivation(enc);
    if (kdf === undefined) mapCryptoError(new Error('missing key derivation'));

    const kdfSaltB64 = manifestAttr(childElements(enc, MANIFEST_NS, 'key-derivation')[0], 'salt');
    if (kdfSaltB64 === undefined) mapCryptoError(new Error('missing salt'));
    const salt = base64ToBytes(kdfSaltB64);

    const checksumEl = childElements(enc, MANIFEST_NS, 'checksum')[0];
    const checksumB64 = checksumEl === undefined ? undefined : textContentOf(checksumEl);
    const checksumType = checksumEl === undefined ? undefined : manifestAttr(checksumEl, 'checksum-type');
    const checksum = checksumB64 === undefined || checksumB64 === '' ? undefined : base64ToBytes(checksumB64);

    const ciphertext = parts.get(partPath) as Uint8Array;
    let deflated: Uint8Array;
    try {
      deflated = wasm.decryptOdfStream({
        password,
        salt,
        ciphertext,
        cipher,
        iv,
        startKeyHash: parseStartKeyHash(enc),
        keyDerivation: kdf,
        ...(checksum !== undefined ? { checksum } : {}),
        ...(checksumType !== undefined ? { checksumType } : {}),
      });
    } catch (e) {
      mapCryptoError(e);
    }

    let plain: Uint8Array;
    try {
      plain = inflateSync(deflated);
    } catch (e) {
      mapCryptoError(e);
    }

    totalBytes -= ciphertext.length;
    totalBytes += plain.length;
    parts.set(partPath, plain);
  }

  const cleanManifest = stripEncryptionFromManifest(manifestText);
  const manifestKey = parts.has('META-INF/manifest.xml')
    ? 'META-INF/manifest.xml'
    : (lowerIndex.get('meta-inf/manifest.xml') ?? 'META-INF/manifest.xml');
  totalBytes -= (parts.get(manifestKey)?.length ?? 0);
  const manifestBytes = new TextEncoder().encode(cleanManifest);
  totalBytes += manifestBytes.length;
  parts.set(manifestKey, manifestBytes);

  return { parts, totalBytes, lowerIndex };
}

function textContentOf(el: XmlElement): string {
  let s = '';
  for (const child of el.children) {
    if (child.type === 'text') s += child.text;
    else if (child.type === 'element') s += textContentOf(child);
  }
  return s.trim();
}