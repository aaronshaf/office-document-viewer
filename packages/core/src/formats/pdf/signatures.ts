/**
 * PDF digital signature extraction and local PKCS#7 / CMS verification over `/ByteRange`
 * via the optional `@office-document-viewer/wasm-crypto` island (fail-soft when unavailable).
 */
import { DiagnosticCollector } from '../../diagnostics.js';
import type { PdfSignatureInfo } from '../../ir/types.js';
import { readAcroForm, readSignature, type FormFields } from './interactive.js';
import { decodePdfTextString, type PdfDict } from './lexer.js';
import { parsePdfDate } from './metadata.js';
import { findPdfHeader, openPdf, type PdfReader } from './xref.js';

export type PdfCmsCryptoStatus = 'intact' | 'modified' | 'unverified' | 'unsupported';

export interface PdfCmsVerificationResult {
  readonly cryptoStatus: PdfCmsCryptoStatus;
  readonly digestAlgorithm?: string;
  readonly digestMatches?: boolean;
  readonly signerSubject?: string;
  readonly issuerSubject?: string;
  readonly spkiDerBase64?: string;
  readonly certNotBefore?: string;
  readonly certNotAfter?: string;
  readonly signatureAlgorithm?: string;
  readonly signedAttrsDerBase64?: string;
  readonly signatureValueBase64?: string;
}

export interface PdfCmsPublicKeyVerifyResult {
  readonly signatureValid: boolean | null;
  readonly algorithm?: string;
  readonly reason?: string;
}

export interface PdfDssVriEntry {
  readonly key: string;
  readonly certCount: number;
  readonly ocspCount: number;
  readonly crlCount: number;
  readonly timestamp?: string;
  readonly hasTimestampStream: boolean;
}

export interface PdfDssSummary {
  readonly certCount: number;
  readonly ocspCount: number;
  readonly crlCount: number;
  readonly vriEntries: readonly PdfDssVriEntry[];
  readonly hasLtvMaterial: boolean;
}

export interface PdfSignatureLtvInfo {
  readonly dssPresent: boolean;
  readonly hasLtvMaterial: boolean;
  readonly certCount: number;
  readonly ocspCount: number;
  readonly crlCount: number;
  readonly vriCount: number;
  readonly vriMatched?: boolean;
  readonly vriTimestamp?: string;
  readonly hasTimestampToken?: boolean;
}

export interface PdfExtendedSignatureInfo extends PdfSignatureInfo {
  readonly ltv?: PdfSignatureLtvInfo;
}

export interface PdfSignatureVerificationInput extends PdfSignatureInfo {
  readonly byteRange?: readonly [number, number, number, number];
  readonly contents?: Uint8Array;
}

export interface PdfCryptoVerificationResult extends PdfExtendedSignatureInfo {
  readonly signatureValid: boolean | null;
  readonly signatureAlgorithm?: string;
  readonly certNotBefore?: string;
  readonly certNotAfter?: string;
  readonly verificationReason?: string;
}

/** Minimal subset of `@office-document-viewer/wasm-crypto` used by the PDF parser. */
export interface WasmCryptoSignatureVerifier {
  verifyPdfCmsSignature?(
    pdfBytes: Uint8Array,
    byteRange: readonly [number, number, number, number],
    cmsBytes: Uint8Array,
  ): PdfCmsVerificationResult;
  verifyCmsPublicKeySignature?(result: PdfCmsVerificationResult): Promise<PdfCmsPublicKeyVerifyResult>;
  sha1?(data: Uint8Array): Uint8Array;
}

const LOADED_CRYPTO_GLOBAL_KEY = Symbol.for('@office-document-viewer/wasm-crypto/loaded');
const MAX_VRI_ENTRIES = 256;

interface CachedSignaturePayload {
  readonly byteRange: readonly [number, number, number, number];
  readonly contents: Uint8Array;
  readonly crypto?: unknown;
}

const cachedSignaturePayloads = new WeakMap<PdfSignatureInfo, CachedSignaturePayload>();

interface WasmCryptoModuleShape {
  readonly loadWasmCryptoSync?: () => WasmCryptoSignatureVerifier | undefined;
  readonly loadWasmCrypto?: () => Promise<WasmCryptoSignatureVerifier>;
  readonly getLoadedWasmCrypto?: () => WasmCryptoSignatureVerifier | undefined;
  readonly verifyCmsPublicKeySignature?: (
    result: PdfCmsVerificationResult,
  ) => Promise<PdfCmsPublicKeyVerifyResult>;
}

function hasVerifier(
  mod: unknown,
): mod is WasmCryptoSignatureVerifier & Required<Pick<WasmCryptoSignatureVerifier, 'verifyPdfCmsSignature'>> {
  return (
    typeof mod === 'object' &&
    mod !== null &&
    typeof (mod as WasmCryptoSignatureVerifier).verifyPdfCmsSignature === 'function'
  );
}

type ResolvedVerifier = WasmCryptoSignatureVerifier &
  Required<Pick<WasmCryptoSignatureVerifier, 'verifyPdfCmsSignature'>>;

function resolveWasmCryptoSync(provided?: unknown): ResolvedVerifier | undefined {
  if (hasVerifier(provided)) return provided;

  const globalMod = (globalThis as Record<symbol, unknown>)[LOADED_CRYPTO_GLOBAL_KEY];
  if (hasVerifier(globalMod)) return globalMod;

  const proc = (
    globalThis as {
      process?: {
        getBuiltinModule?: (id: string) => unknown;
        versions?: { node?: string; bun?: string };
      };
    }
  ).process;
  if (
    proc?.getBuiltinModule === undefined ||
    (proc.versions?.node === undefined && proc.versions?.bun === undefined)
  ) {
    return undefined;
  }

  try {
    const nodeModule = proc.getBuiltinModule('node:module') as
      | { createRequire?: (url: string | URL) => (id: string) => unknown }
      | undefined;
    if (typeof nodeModule?.createRequire !== 'function') return undefined;
    const req = nodeModule.createRequire(import.meta.url);
    for (const candidate of [
      '@office-document-viewer/wasm-crypto',
      '../../../../wasm-crypto/dist/index.js',
      '../../../wasm-crypto/dist/index.js',
    ]) {
      try {
        const mod = req(candidate) as WasmCryptoModuleShape | undefined;
        const loaded = mod?.getLoadedWasmCrypto?.() ?? mod?.loadWasmCryptoSync?.();
        if (hasVerifier(loaded)) return loaded;
      } catch {
        // Try next candidate path; fail-soft if wasm-crypto is not present.
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function resolveWasmCryptoNamespace(): Promise<WasmCryptoModuleShape | undefined> {
  for (const candidate of [
    '@office-document-viewer/wasm-crypto',
    '../../../../wasm-crypto/dist/index.js',
    '../../../wasm-crypto/dist/index.js',
  ]) {
    try {
      const mod = (await import(/* @vite-ignore */ candidate)) as WasmCryptoModuleShape | undefined;
      if (mod !== undefined) return mod;
    } catch {
      // Try next candidate path; fail-soft if wasm-crypto is not present.
    }
  }
  return undefined;
}

async function resolveWasmCryptoAsync(
  provided?: unknown,
): Promise<ResolvedVerifier | undefined> {
  const sync = resolveWasmCryptoSync(provided);
  if (sync !== undefined) return sync;
  const ns = await resolveWasmCryptoNamespace();
  if (ns === undefined) return undefined;
  try {
    const loaded = ns.getLoadedWasmCrypto?.() ?? (await ns.loadWasmCrypto?.());
    return hasVerifier(loaded) ? loaded : undefined;
  } catch {
    return undefined;
  }
}

function isAllZero(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function toUpperHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] as number).toString(16).padStart(2, '0').toUpperCase();
  }
  return out;
}

export { isFieldLockedByMdp } from './interactive.js';

export function sha1Bytes(data: Uint8Array): Uint8Array {
  const words = new Uint32Array(80);
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const ml = data.length;
  const withOne = new Uint8Array(((ml + 9 + 63) & ~63));
  withOne.set(data);
  withOne[ml] = 0x80;
  const bitLen = ml * 8;
  withOne[withOne.length - 4] = (bitLen >>> 24) & 0xff;
  withOne[withOne.length - 3] = (bitLen >>> 16) & 0xff;
  withOne[withOne.length - 2] = (bitLen >>> 8) & 0xff;
  withOne[withOne.length - 1] = bitLen & 0xff;
  const rotl = (n: number, s: number): number => (n << s) | (n >>> (32 - s));
  for (let off = 0; off < withOne.length; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = off + i * 4;
      words[i] =
        ((withOne[j] as number) << 24) |
        ((withOne[j + 1] as number) << 16) |
        ((withOne[j + 2] as number) << 8) |
        (withOne[j + 3] as number);
    }
    for (let i = 16; i < 80; i += 1) words[i] = rotl(words[i - 3]! ^ words[i - 8]! ^ words[i - 14]! ^ words[i - 16]!, 1);
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      const f =
        i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const temp = (rotl(a, 5) + f + e + k + words[i]!) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, h0);
  dv.setUint32(4, h1);
  dv.setUint32(8, h2);
  dv.setUint32(12, h3);
  dv.setUint32(16, h4);
  return out;
}

function sha1UpperHex(data: Uint8Array): string {
  return toUpperHex(sha1Bytes(data));
}

export function effectivePdfEnd(bytes: Uint8Array): number {
  let end = bytes.length;
  while (end > 0) {
    const b = bytes[end - 1] as number;
    if (b !== 0x0a && b !== 0x0d && b !== 0x20 && b !== 0x09 && b !== 0x00) break;
    end -= 1;
  }
  return end;
}

export function detectPdfShadowAttackRisk(bytes: Uint8Array, signedEnd: number): boolean {
  if (signedEnd >= bytes.length) return false;
  const tail = new TextDecoder('latin1').decode(bytes.subarray(signedEnd, Math.min(bytes.length, signedEnd + 2_000_000)));
  if (tail.trim() === '') return false;
  if (!/\/Prev\s+\d+/.test(tail)) return false;
  return /\/Type\s*\/Page\b|\/Annots\b|\/Contents\b/.test(tail);
}

function vriKeyFromContents(contents: Uint8Array, verifier: ResolvedVerifier | undefined): string {
  return typeof verifier?.sha1 === 'function' ? toUpperHex(verifier.sha1(contents)) : sha1UpperHex(contents);
}

function derContentLength(bytes: Uint8Array): number | undefined {
  if (bytes.length < 2 || bytes[0] !== 0x30) return undefined;
  const lenByte = bytes[1] as number;
  if (lenByte < 0x80) {
    return 2 + lenByte <= bytes.length ? 2 + lenByte : undefined;
  }
  const numBytes = lenByte & 0x7f;
  if (numBytes === 0 || numBytes > 4 || 2 + numBytes > bytes.length) return undefined;
  let len = 0;
  for (let i = 0; i < numBytes; i += 1) {
    len = (len << 8) | (bytes[2 + i] as number);
  }
  const total = 2 + numBytes + len;
  return total <= bytes.length ? total : undefined;
}

function extractByteRange(reader: PdfReader, sigDict: PdfDict): readonly [number, number, number, number] {
  const br = reader.numbers(sigDict.m.get('ByteRange'));
  return br.length === 4 && br.every((n) => Number.isInteger(n) && n >= 0)
    ? [br[0] as number, br[1] as number, br[2] as number, br[3] as number]
    : [0, 0, 0, 0];
}

function buildSignatureLtvInfo(
  dss: PdfDssSummary,
  contents: Uint8Array | undefined,
  verifier: ResolvedVerifier | undefined,
): PdfSignatureLtvInfo {
  let matchedVri: PdfDssVriEntry | undefined;
  let canHashVri = false;
  if (contents !== undefined && contents.length > 0 && !isAllZero(contents) && dss.vriEntries.length > 0) {
    canHashVri = true;
    const fullHex = vriKeyFromContents(contents, verifier);
    matchedVri = dss.vriEntries.find((e) => e.key.toUpperCase() === fullHex);
    if (matchedVri === undefined) {
      const derLen = derContentLength(contents);
      if (derLen !== undefined && derLen < contents.length) {
        const derHex =
          typeof verifier?.sha1 === 'function'
            ? toUpperHex(verifier.sha1(contents.subarray(0, derLen)))
            : sha1UpperHex(contents.subarray(0, derLen));
        matchedVri = dss.vriEntries.find((e) => e.key.toUpperCase() === derHex);
      }
    }
  }

  return {
    dssPresent: true,
    hasLtvMaterial: dss.hasLtvMaterial,
    certCount: dss.certCount + (matchedVri?.certCount ?? 0),
    ocspCount: dss.ocspCount + (matchedVri?.ocspCount ?? 0),
    crlCount: dss.crlCount + (matchedVri?.crlCount ?? 0),
    vriCount: dss.vriEntries.length,
    ...(matchedVri !== undefined
      ? { vriMatched: true }
      : dss.vriEntries.length > 0 && canHashVri
        ? { vriMatched: false }
        : {}),
    ...(matchedVri?.timestamp !== undefined ? { vriTimestamp: matchedVri.timestamp } : {}),
    ...(matchedVri !== undefined ? { hasTimestampToken: matchedVri.hasTimestampStream } : {}),
  };
}

/**
 * Parses PAdES Document Security Store (`/DSS`) and Validation-Related Information (`/VRI`)
 * metadata from the PDF catalog (fail-soft when absent or malformed).
 */
export function parsePdfDssSummary(
  reader: PdfReader,
  catalog?: PdfDict,
): PdfDssSummary | undefined {
  const root = catalog ?? reader.dict(reader.trailer.m.get('Root'));
  const dss = root !== undefined ? reader.dict(root.m.get('DSS')) : undefined;
  if (dss === undefined) return undefined;

  const certCount = reader.array(dss.m.get('Certs'))?.length ?? 0;
  const ocspCount = reader.array(dss.m.get('OCSPs'))?.length ?? 0;
  const crlCount = reader.array(dss.m.get('CRLs'))?.length ?? 0;

  const vriEntries: PdfDssVriEntry[] = [];
  const vriDict = reader.dict(dss.m.get('VRI'));
  if (vriDict !== undefined) {
    for (const [key, rawVal] of vriDict.m) {
      if (vriEntries.length >= MAX_VRI_ENTRIES) break;
      const entryDict = reader.dict(rawVal);
      if (entryDict === undefined) continue;
      const eCert =
        (reader.array(entryDict.m.get('Cert')) ?? reader.array(entryDict.m.get('Certs')))?.length ?? 0;
      const eOcsp =
        (reader.array(entryDict.m.get('OCSP')) ?? reader.array(entryDict.m.get('OCSPs')))?.length ?? 0;
      const eCrl =
        (reader.array(entryDict.m.get('CRL')) ?? reader.array(entryDict.m.get('CRLs')))?.length ?? 0;
      const tuRaw = reader.str(entryDict.m.get('TU'));
      const tuDecoded = tuRaw !== undefined ? decodePdfTextString(tuRaw).trim() : '';
      const timestamp = tuDecoded !== '' ? (parsePdfDate(tuDecoded) ?? tuDecoded) : undefined;
      const hasTimestampStream =
        reader.stream(entryDict.m.get('TS')) !== undefined ||
        reader.dict(entryDict.m.get('TS')) !== undefined;

      vriEntries.push({
        key,
        certCount: eCert,
        ocspCount: eOcsp,
        crlCount: eCrl,
        ...(timestamp !== undefined ? { timestamp } : {}),
        hasTimestampStream,
      });
    }
  }

  const hasLtvMaterial =
    certCount > 0 ||
    ocspCount > 0 ||
    crlCount > 0 ||
    vriEntries.some(
      (e) => e.certCount > 0 || e.ocspCount > 0 || e.crlCount > 0 || e.hasTimestampStream,
    );

  return {
    certCount,
    ocspCount,
    crlCount,
    vriEntries,
    hasLtvMaterial,
  };
}

function verifySignatureDict(
  reader: PdfReader,
  sigDict: PdfDict,
  pdfBytes: Uint8Array,
  providedCrypto?: unknown,
  dss?: PdfDssSummary,
): PdfSignatureInfo | undefined {
  const base = readSignature(reader, sigDict, pdfBytes.length);
  if (base === undefined) return undefined;

  const contents = reader.str(sigDict.m.get('Contents'));
  const hasSignedContents = contents !== undefined && contents.length > 0 && !isAllZero(contents);
  const byteRange = extractByteRange(reader, sigDict);
  const verifier = resolveWasmCryptoSync(providedCrypto);
  const vriKeySha1 =
    hasSignedContents && contents !== undefined ? vriKeyFromContents(contents, verifier) : undefined;
  const signedEnd = byteRange[2] + byteRange[3];
  const ltv = dss !== undefined ? buildSignatureLtvInfo(dss, contents, verifier) : undefined;
  const cryptoExtras = {
    ...(vriKeySha1 !== undefined ? { vriKeySha1 } : {}),
    ...(signedEnd === effectivePdfEnd(pdfBytes) ? { coversFullFile: true } : {}),
    ...(detectPdfShadowAttackRisk(pdfBytes, signedEnd) ? { shadowAttackRisk: true } : {}),
  };

  const attachMetadata = (sigInfo: PdfExtendedSignatureInfo): PdfSignatureInfo => {
    const finalInfo: PdfExtendedSignatureInfo =
      ltv !== undefined ? { ...sigInfo, ltv } : sigInfo;
    if (hasSignedContents) {
      cachedSignaturePayloads.set(finalInfo, {
        byteRange,
        contents,
        crypto: providedCrypto,
      });
    }
    return finalInfo;
  };

  // Empty or all-zero `/Contents` is an unsigned PDF placeholder (ISO 32000-1 §12.8.1).
  if (!hasSignedContents || verifier === undefined) {
    return attachMetadata({ ...base, ...cryptoExtras });
  }

  try {
    const res = verifier.verifyPdfCmsSignature(pdfBytes, byteRange, contents);
    return attachMetadata({
      ...base,
      ...cryptoExtras,
      cryptoStatus: res.cryptoStatus,
      ...(res.digestAlgorithm !== undefined ? { digestAlgorithm: res.digestAlgorithm } : {}),
      ...(res.digestMatches !== undefined ? { digestMatches: res.digestMatches } : {}),
      ...(res.signerSubject !== undefined ? { signerSubject: res.signerSubject } : {}),
      ...(res.issuerSubject !== undefined ? { issuerSubject: res.issuerSubject } : {}),
    });
  } catch {
    return attachMetadata({ ...base, ...cryptoExtras });
  }
}

/**
 * Extracts all unique `/Type /Sig` dictionaries (AcroForm `/Fields`, page `/Annots` widgets,
 * and catalog `/Perms /DocMDP`) and runs local CMS verification when `wasm-crypto` is available.
 */
export function collectPdfSignatures(
  reader: PdfReader,
  catalog: PdfDict,
  form: FormFields,
  annotSigDicts: readonly PdfDict[],
  pdfBytes: Uint8Array,
  crypto?: unknown,
): PdfSignatureInfo[] {
  const dss = parsePdfDssSummary(reader, catalog);
  const signatures: PdfSignatureInfo[] = [];
  const seenSig = new Set<PdfDict>();

  const pushSig = (sigDict: PdfDict | undefined): void => {
    if (sigDict === undefined || seenSig.has(sigDict)) return;
    seenSig.add(sigDict);
    const info = verifySignatureDict(reader, sigDict, pdfBytes, crypto, dss);
    if (info !== undefined) signatures.push(info);
  };

  for (const f of form.signatureFields) {
    const v = reader.dict(f.m.get('V'));
    if (v !== undefined) {
      pushSig(v);
    } else if (reader.name(f.m.get('Type')) === 'Sig') {
      pushSig(f);
    }
  }

  for (const sigDict of annotSigDicts) {
    pushSig(sigDict);
  }

  const perms = reader.dict(catalog.m.get('Perms'));
  const docMdp = reader.dict(perms?.m.get('DocMDP'));
  pushSig(docMdp);

  return signatures;
}

function findPayloadFromPdfBytes(
  bytes: Uint8Array,
  sig: PdfSignatureInfo,
): CachedSignaturePayload | undefined {
  const header = findPdfHeader(bytes);
  if (header === undefined) return undefined;
  const reader = openPdf(bytes, header, new DiagnosticCollector());
  const catalog = reader.dict(reader.trailer.m.get('Root'));
  if (catalog === undefined) return undefined;
  const form = readAcroForm(reader, catalog);

  const candidates: PdfDict[] = [];
  const seen = new Set<PdfDict>();
  const addDict = (d: PdfDict | undefined): void => {
    if (d !== undefined && !seen.has(d)) {
      seen.add(d);
      candidates.push(d);
    }
  };

  for (const f of form.signatureFields) {
    const v = reader.dict(f.m.get('V'));
    if (v !== undefined) addDict(v);
    else if (reader.name(f.m.get('Type')) === 'Sig') addDict(f);
  }
  const perms = reader.dict(catalog.m.get('Perms'));
  addDict(reader.dict(perms?.m.get('DocMDP')));

  let fallback: CachedSignaturePayload | undefined;
  for (const d of candidates) {
    const contents = reader.str(d.m.get('Contents'));
    if (contents === undefined || contents.length === 0 || isAllZero(contents)) continue;
    const payload: CachedSignaturePayload = {
      byteRange: extractByteRange(reader, d),
      contents,
    };
    const info = readSignature(reader, d, bytes.length);
    if (
      info !== undefined &&
      info.name === sig.name &&
      info.reason === sig.reason &&
      info.location === sig.location
    ) {
      return payload;
    }
    if (fallback === undefined) fallback = payload;
  }
  return candidates.length === 1 ? fallback : undefined;
}

/**
 * Performs async WebCrypto RSA (`RSASSA-PKCS1-v1_5`) / ECDSA public-key signature verification
 * on top of `verifyPdfCmsSignature` (digest + CMS DER parsing).
 */
export async function verifyPdfSignatureCryptoAsync(
  bytes: Uint8Array,
  sig: PdfSignatureVerificationInput,
  options?: { readonly crypto?: unknown },
): Promise<PdfCryptoVerificationResult> {
  const cached = cachedSignaturePayloads.get(sig);
  const explicitPayload: CachedSignaturePayload | undefined =
    sig.byteRange !== undefined && sig.contents !== undefined
      ? { byteRange: sig.byteRange, contents: sig.contents }
      : undefined;
  const payload = cached ?? explicitPayload ?? findPayloadFromPdfBytes(bytes, sig);

  if (payload === undefined || payload.contents.length === 0 || isAllZero(payload.contents)) {
    return {
      ...sig,
      signatureValid: null,
      verificationReason: 'missing or empty signature /Contents',
    };
  }

  const verifier = await resolveWasmCryptoAsync(options?.crypto ?? payload.crypto);
  if (verifier === undefined) {
    return {
      ...sig,
      signatureValid: null,
      verificationReason: 'wasm-crypto module unavailable',
    };
  }

  const cmsRes = verifier.verifyPdfCmsSignature(bytes, payload.byteRange, payload.contents);

  let verifyPubFn = verifier.verifyCmsPublicKeySignature?.bind(verifier);
  if (verifyPubFn === undefined) {
    const ns = await resolveWasmCryptoNamespace();
    verifyPubFn = ns?.verifyCmsPublicKeySignature;
  }

  if (verifyPubFn === undefined) {
    return {
      ...sig,
      cryptoStatus: cmsRes.cryptoStatus,
      ...(cmsRes.digestAlgorithm !== undefined ? { digestAlgorithm: cmsRes.digestAlgorithm } : {}),
      ...(cmsRes.digestMatches !== undefined ? { digestMatches: cmsRes.digestMatches } : {}),
      ...(cmsRes.signerSubject !== undefined ? { signerSubject: cmsRes.signerSubject } : {}),
      ...(cmsRes.issuerSubject !== undefined ? { issuerSubject: cmsRes.issuerSubject } : {}),
      ...(cmsRes.certNotBefore !== undefined ? { certNotBefore: cmsRes.certNotBefore } : {}),
      ...(cmsRes.certNotAfter !== undefined ? { certNotAfter: cmsRes.certNotAfter } : {}),
      ...(cmsRes.signatureAlgorithm !== undefined
        ? { signatureAlgorithm: cmsRes.signatureAlgorithm }
        : {}),
      signatureValid: null,
      verificationReason: 'verifyCmsPublicKeySignature unavailable',
    };
  }

  const pubRes = await verifyPubFn(cmsRes);
  const finalCryptoStatus: PdfCmsCryptoStatus =
    pubRes.signatureValid === false && cmsRes.cryptoStatus === 'intact'
      ? 'modified'
      : cmsRes.cryptoStatus;

  return {
    ...sig,
    cryptoStatus: finalCryptoStatus,
    ...(cmsRes.digestAlgorithm !== undefined ? { digestAlgorithm: cmsRes.digestAlgorithm } : {}),
    ...(cmsRes.digestMatches !== undefined ? { digestMatches: cmsRes.digestMatches } : {}),
    ...(cmsRes.signerSubject !== undefined ? { signerSubject: cmsRes.signerSubject } : {}),
    ...(cmsRes.issuerSubject !== undefined ? { issuerSubject: cmsRes.issuerSubject } : {}),
    ...(cmsRes.certNotBefore !== undefined ? { certNotBefore: cmsRes.certNotBefore } : {}),
    ...(cmsRes.certNotAfter !== undefined ? { certNotAfter: cmsRes.certNotAfter } : {}),
    ...(cmsRes.signatureAlgorithm !== undefined
      ? { signatureAlgorithm: cmsRes.signatureAlgorithm }
      : {}),
    signatureValid: pubRes.signatureValid,
    ...(pubRes.reason !== undefined ? { verificationReason: pubRes.reason } : {}),
  };
}
