/**
 * PDF digital signature extraction and local PKCS#7 / CMS verification over `/ByteRange`
 * via the optional `@office-document-viewer/wasm-crypto` island (fail-soft when unavailable).
 */
import type { PdfSignatureInfo } from '../../ir/types.js';
import { readSignature, type FormFields } from './interactive.js';
import type { PdfDict } from './lexer.js';
import type { PdfReader } from './xref.js';

export type PdfCmsCryptoStatus = 'intact' | 'modified' | 'unverified' | 'unsupported';

export interface PdfCmsVerificationResult {
  readonly cryptoStatus: PdfCmsCryptoStatus;
  readonly digestAlgorithm?: string;
  readonly digestMatches?: boolean;
  readonly signerSubject?: string;
  readonly issuerSubject?: string;
}

/** Minimal synchronous subset of `@office-document-viewer/wasm-crypto` used by the PDF parser. */
export interface WasmCryptoSignatureVerifier {
  verifyPdfCmsSignature?(
    pdfBytes: Uint8Array,
    byteRange: readonly [number, number, number, number],
    cmsBytes: Uint8Array,
  ): PdfCmsVerificationResult;
}

const LOADED_CRYPTO_GLOBAL_KEY = Symbol.for('@office-document-viewer/wasm-crypto/loaded');

interface WasmCryptoModuleShape {
  readonly loadWasmCryptoSync?: () => WasmCryptoSignatureVerifier | undefined;
  readonly getLoadedWasmCrypto?: () => WasmCryptoSignatureVerifier | undefined;
}

function hasVerifier(
  mod: unknown,
): mod is Required<WasmCryptoSignatureVerifier> {
  return (
    typeof mod === 'object' &&
    mod !== null &&
    typeof (mod as WasmCryptoSignatureVerifier).verifyPdfCmsSignature === 'function'
  );
}

function resolveWasmCryptoSync(
  provided?: unknown,
): Required<WasmCryptoSignatureVerifier> | undefined {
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

function isAllZero(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function verifySignatureDict(
  reader: PdfReader,
  sigDict: PdfDict,
  pdfBytes: Uint8Array,
  providedCrypto?: unknown,
): PdfSignatureInfo | undefined {
  const base = readSignature(reader, sigDict, pdfBytes.length);
  if (base === undefined) return undefined;

  // Empty or all-zero `/Contents` is an unsigned PDF placeholder (ISO 32000-1 §12.8.1).
  const contents = reader.str(sigDict.m.get('Contents'));
  if (contents === undefined || contents.length === 0 || isAllZero(contents)) {
    return base;
  }

  const verifier = resolveWasmCryptoSync(providedCrypto);
  if (verifier === undefined) {
    return base;
  }

  const br = reader.numbers(sigDict.m.get('ByteRange'));
  const byteRange: readonly [number, number, number, number] =
    br.length === 4 && br.every((n) => Number.isInteger(n) && n >= 0)
      ? [br[0] as number, br[1] as number, br[2] as number, br[3] as number]
      : [0, 0, 0, 0];

  try {
    const res = verifier.verifyPdfCmsSignature(pdfBytes, byteRange, contents);
    return {
      ...base,
      cryptoStatus: res.cryptoStatus,
      ...(res.digestAlgorithm !== undefined ? { digestAlgorithm: res.digestAlgorithm } : {}),
      ...(res.digestMatches !== undefined ? { digestMatches: res.digestMatches } : {}),
      ...(res.signerSubject !== undefined ? { signerSubject: res.signerSubject } : {}),
      ...(res.issuerSubject !== undefined ? { issuerSubject: res.issuerSubject } : {}),
    };
  } catch {
    return base;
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
  const signatures: PdfSignatureInfo[] = [];
  const seenSig = new Set<PdfDict>();

  const pushSig = (sigDict: PdfDict | undefined): void => {
    if (sigDict === undefined || seenSig.has(sigDict)) return;
    seenSig.add(sigDict);
    const info = verifySignatureDict(reader, sigDict, pdfBytes, crypto);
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
