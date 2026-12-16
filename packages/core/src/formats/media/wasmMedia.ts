import type { AssetEntry, Diagnostic, OfficeDocumentIR } from '../../ir/types.js';

/** Subset of `@office-document-viewer/wasm-media` used here (injectable in tests and hosts). */
export interface WasmMediaModuleLike {
  /** Decode the first image of a baseline TIFF to PNG bytes. */
  decodeTiffToPng(bytes: Uint8Array): Uint8Array;
  /** Convert the EMF+ records embedded in an EMF file to a safe SVG string. */
  decodeEmfPlusToSvg(bytes: Uint8Array): string;
  /** Convert an Aldus Placeable or standard WMF metafile to a safe SVG string. */
  decodeWmfToSvg?(bytes: Uint8Array): string;
  /** Decode a JBIG2 stream (plus optional PDF `JBIG2Globals`) into an 8-bit grayscale PNG. */
  decodeJbig2ToPng?(bytes: Uint8Array, globals?: Uint8Array): Uint8Array;
  /** Decode a CCITT T.4/T.6 fax stream (`CCITTFaxDecode`) into an 8-bit grayscale PNG. */
  decodeCcittToPng?(
    bytes: Uint8Array,
    params?: {
      readonly columns?: number;
      readonly rows?: number;
      readonly k?: number;
      readonly blackIs1?: boolean;
      readonly encodedByteAlign?: boolean;
      readonly endOfLine?: boolean;
      readonly endOfBlock?: boolean;
    },
  ): Uint8Array;
}

const JBIG2_PDF_ASSET_MAGIC = Uint8Array.of(0x4a, 0x42, 0x32, 0x47); // "JB2G"
const CCITT_PDF_ASSET_MAGIC = Uint8Array.of(0x43, 0x43, 0x49, 0x54); // "CCIT"

export interface PackedCcittParams {
  readonly columns: number;
  readonly rows: number;
  readonly k: number;
  readonly blackIs1: boolean;
  readonly encodedByteAlign: boolean;
  readonly endOfLine: boolean;
  readonly endOfBlock: boolean;
}

/** Bundles a PDF `CCITTFaxDecode` stream with its `/DecodeParms` for deferred browser upgrade. */
export function packCcittPdfAsset(stream: Uint8Array, params: PackedCcittParams): Uint8Array {
  const out = new Uint8Array(20 + stream.length);
  const v = new DataView(out.buffer);
  out.set(CCITT_PDF_ASSET_MAGIC, 0);
  v.setUint32(4, params.columns >>> 0, true);
  v.setUint32(8, params.rows >>> 0, true);
  v.setInt32(12, params.k | 0, true);
  const flags =
    (params.blackIs1 ? 1 : 0) |
    (params.encodedByteAlign ? 2 : 0) |
    (params.endOfLine ? 4 : 0) |
    (params.endOfBlock ? 0 : 8);
  v.setUint32(16, flags, true);
  out.set(stream, 20);
  return out;
}

export function unpackCcittPdfAsset(bytes: Uint8Array): { readonly stream: Uint8Array; readonly params: PackedCcittParams } {
  if (
    bytes.length >= 20 &&
    bytes[0] === CCITT_PDF_ASSET_MAGIC[0] &&
    bytes[1] === CCITT_PDF_ASSET_MAGIC[1] &&
    bytes[2] === CCITT_PDF_ASSET_MAGIC[2] &&
    bytes[3] === CCITT_PDF_ASSET_MAGIC[3]
  ) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const flags = v.getUint32(16, true);
    return {
      stream: bytes.subarray(20),
      params: {
        columns: v.getUint32(4, true),
        rows: v.getUint32(8, true),
        k: v.getInt32(12, true),
        blackIs1: (flags & 1) !== 0,
        encodedByteAlign: (flags & 2) !== 0,
        endOfLine: (flags & 4) !== 0,
        endOfBlock: (flags & 8) === 0,
      },
    };
  }
  return {
    stream: bytes,
    params: { columns: 1728, rows: 0, k: 0, blackIs1: false, encodedByteAlign: false, endOfLine: false, endOfBlock: true },
  };
}

/** Bundles a PDF `JBIG2Decode` stream with optional `/JBIG2Globals` for deferred browser upgrade. */
export function packJbig2PdfAsset(stream: Uint8Array, globals?: Uint8Array): Uint8Array {
  const g = globals ?? new Uint8Array(0);
  const out = new Uint8Array(JBIG2_PDF_ASSET_MAGIC.length + 4 + g.length + stream.length);
  out.set(JBIG2_PDF_ASSET_MAGIC, 0);
  new DataView(out.buffer).setUint32(JBIG2_PDF_ASSET_MAGIC.length, g.length, true);
  out.set(g, JBIG2_PDF_ASSET_MAGIC.length + 4);
  out.set(stream, JBIG2_PDF_ASSET_MAGIC.length + 4 + g.length);
  return out;
}

export function unpackJbig2PdfAsset(bytes: Uint8Array): { readonly stream: Uint8Array; readonly globals?: Uint8Array } {
  if (
    bytes.length >= 8 &&
    bytes[0] === JBIG2_PDF_ASSET_MAGIC[0] &&
    bytes[1] === JBIG2_PDF_ASSET_MAGIC[1] &&
    bytes[2] === JBIG2_PDF_ASSET_MAGIC[2] &&
    bytes[3] === JBIG2_PDF_ASSET_MAGIC[3]
  ) {
    const gLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
    const gStart = 8;
    const gEnd = gStart + gLen;
    if (gEnd > bytes.length) throw new Error('corrupt JBIG2 asset bundle');
    if (gLen > 0) {
      return { stream: bytes.subarray(gEnd), globals: bytes.subarray(gStart, gEnd) };
    }
    return { stream: bytes.subarray(gEnd) };
  }
  return { stream: bytes };
}

/** Subset of `@office-document-viewer/wasm-jpx` used here (injectable in tests and hosts). */
export interface WasmJpxModuleLike {
  /** Decode a JPEG2000 (JP2 / J2K) codestream to PNG bytes. */
  decodeJpxToPng(bytes: Uint8Array): Uint8Array;
}

export interface UpgradeLegacyMediaOptions {
  readonly wasmMedia?: WasmMediaModuleLike;
  readonly wasmMediaLoader?: () => Promise<WasmMediaModuleLike>;
  readonly wasmJpx?: WasmJpxModuleLike;
  readonly wasmJpxLoader?: () => Promise<WasmJpxModuleLike>;
}

const EMR_HEADER = 1;
const EMR_EOF = 14;
const EMR_COMMENT = 70;
const EMF_PLUS_ID = 0x2b464d45;

/** Cheap check: EMF starts with EMR_HEADER and carries an `EMR_COMMENT` record with the `EMF+` identifier. */
export function hasEmfPlusSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(0, true) !== EMR_HEADER) return false;
  let p = 0;
  while (p + 8 <= bytes.length) {
    const type = v.getUint32(p, true);
    const size = v.getUint32(p + 4, true);
    if (size < 8 || p + size > bytes.length) return false;
    if (type === EMR_COMMENT && size >= 16 && v.getUint32(p + 12, true) === EMF_PLUS_ID) return true;
    if (type === EMR_EOF) return false;
    p += size;
  }
  return false;
}

async function defaultLoader(): Promise<WasmMediaModuleLike> {
  const mod = await import('@office-document-viewer/wasm-media');
  return mod.loadWasmMedia();
}

async function defaultJpxLoader(): Promise<WasmJpxModuleLike> {
  const mod = await import('@office-document-viewer/wasm-jpx');
  return mod.loadWasmJpx();
}

type Candidate = { readonly kind: 'tiff' | 'emf' | 'wmf' | 'jbig2' | 'ccitt' | 'jpx'; readonly asset: AssetEntry };

/**
 * Upgrades legacy raster/vector assets that browsers cannot paint (TIFF, EMF+, WMF, JBIG2, JPX) using lazy WASM islands.
 * With no candidates neither WASM module is imported. Per-asset failures keep the original asset and add a warning.
 */
export async function upgradeLegacyMediaAssets(
  doc: OfficeDocumentIR,
  options: UpgradeLegacyMediaOptions = {},
): Promise<OfficeDocumentIR> {
  const mediaCandidates: Candidate[] = [];
  const jpxCandidates: Candidate[] = [];
  for (const asset of Object.values(doc.assets)) {
    const mime = asset.mimeType;
    if (mime === 'image/tiff' || mime === 'image/tif') mediaCandidates.push({ kind: 'tiff', asset });
    else if (mime === 'image/x-emf' || mime === 'image/emf') mediaCandidates.push({ kind: 'emf', asset });
    else if (mime === 'image/x-wmf' || mime === 'image/wmf') mediaCandidates.push({ kind: 'wmf', asset });
    else if (mime === 'image/x-jbig2') mediaCandidates.push({ kind: 'jbig2', asset });
    else if (mime === 'image/x-ccitt') mediaCandidates.push({ kind: 'ccitt', asset });
    else if (mime === 'image/jp2' || mime === 'image/jpx') jpxCandidates.push({ kind: 'jpx', asset });
  }
  if (mediaCandidates.length === 0 && jpxCandidates.length === 0) return doc;

  const failDiagnostics: Diagnostic[] = [];
  const fail = (asset: AssetEntry, message: string): void => {
    failDiagnostics.push({
      severity: 'warning',
      code: 'LEGACY_MEDIA_DECODE_FAILED',
      part: asset.id,
      message,
      count: 1,
    });
  };

  const assets: Record<string, AssetEntry> = { ...doc.assets };
  const encoder = new TextEncoder();

  if (mediaCandidates.length > 0) {
    let media: WasmMediaModuleLike | undefined = options.wasmMedia;
    if (media === undefined) {
      try {
        media = await (options.wasmMediaLoader ?? defaultLoader)();
      } catch (e) {
        for (const c of mediaCandidates) fail(c.asset, `Media decoder unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (media !== undefined) {
      for (const { kind, asset } of mediaCandidates) {
        try {
          if (kind === 'tiff') {
            assets[asset.id] = { ...asset, mimeType: 'image/png', bytes: media.decodeTiffToPng(asset.bytes) };
          } else if (kind === 'wmf') {
            if (media.decodeWmfToSvg === undefined) continue;
            assets[asset.id] = { ...asset, mimeType: 'image/svg+xml', bytes: encoder.encode(media.decodeWmfToSvg(asset.bytes)) };
          } else if (kind === 'jbig2') {
            if (media.decodeJbig2ToPng === undefined) continue;
            const { stream, globals } = unpackJbig2PdfAsset(asset.bytes);
            assets[asset.id] = { ...asset, mimeType: 'image/png', bytes: media.decodeJbig2ToPng(stream, globals) };
          } else if (kind === 'ccitt') {
            if (media.decodeCcittToPng === undefined) continue;
            const { stream, params } = unpackCcittPdfAsset(asset.bytes);
            assets[asset.id] = { ...asset, mimeType: 'image/png', bytes: media.decodeCcittToPng(stream, params) };
          } else {
            if (!hasEmfPlusSignature(asset.bytes)) continue;
            assets[asset.id] = { ...asset, mimeType: 'image/svg+xml', bytes: encoder.encode(media.decodeEmfPlusToSvg(asset.bytes)) };
          }
        } catch (e) {
          const label = kind === 'tiff' ? 'TIFF' : kind === 'wmf' ? 'WMF' : kind === 'jbig2' ? 'JBIG2' : kind === 'ccitt' ? 'CCITT' : 'EMF+';
          fail(asset, `Could not decode ${label} image: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }

  if (jpxCandidates.length > 0) {
    let jpx: WasmJpxModuleLike | undefined = options.wasmJpx;
    if (jpx === undefined) {
      try {
        jpx = await (options.wasmJpxLoader ?? defaultJpxLoader)();
      } catch (e) {
        for (const c of jpxCandidates) fail(c.asset, `JPX decoder unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (jpx !== undefined) {
      for (const { asset } of jpxCandidates) {
        try {
          assets[asset.id] = { ...asset, mimeType: 'image/png', bytes: jpx.decodeJpxToPng(asset.bytes) };
        } catch (e) {
          fail(asset, `Could not decode JPX image: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }

  return { ...doc, assets, diagnostics: [...doc.diagnostics, ...failDiagnostics] };
}
