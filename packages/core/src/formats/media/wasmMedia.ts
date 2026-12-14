import type { AssetEntry, Diagnostic, OfficeDocumentIR } from '../../ir/types.js';

/** Subset of `@office-document-viewer/wasm-media` used here (injectable in tests and hosts). */
export interface WasmMediaModuleLike {
  /** Decode the first image of a baseline TIFF to PNG bytes. */
  decodeTiffToPng(bytes: Uint8Array): Uint8Array;
  /** Convert the EMF+ records embedded in an EMF file to a safe SVG string. */
  decodeEmfPlusToSvg(bytes: Uint8Array): string;
}

export interface UpgradeLegacyMediaOptions {
  readonly wasmMedia?: WasmMediaModuleLike;
  readonly wasmMediaLoader?: () => Promise<WasmMediaModuleLike>;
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

type Candidate = { readonly kind: 'tiff' | 'emf'; readonly asset: AssetEntry };

/**
 * Upgrades legacy raster/vector assets that browsers cannot paint (TIFF, EMF+) using the lazy WASM media island.
 * With no candidates the module is never imported. Per-asset failures keep the original asset and add a warning.
 */
export async function upgradeLegacyMediaAssets(
  doc: OfficeDocumentIR,
  options: UpgradeLegacyMediaOptions = {},
): Promise<OfficeDocumentIR> {
  const candidates: Candidate[] = [];
  for (const asset of Object.values(doc.assets)) {
    const mime = asset.mimeType;
    if (mime === 'image/tiff' || mime === 'image/tif') candidates.push({ kind: 'tiff', asset });
    else if (mime === 'image/x-emf' || mime === 'image/emf') candidates.push({ kind: 'emf', asset });
  }
  if (candidates.length === 0) return doc;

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

  let media: WasmMediaModuleLike | undefined = options.wasmMedia;
  if (media === undefined) {
    try {
      media = await (options.wasmMediaLoader ?? defaultLoader)();
    } catch (e) {
      for (const c of candidates) fail(c.asset, `Media decoder unavailable: ${e instanceof Error ? e.message : String(e)}`);
      return { ...doc, diagnostics: [...doc.diagnostics, ...failDiagnostics] };
    }
  }

  const assets: Record<string, AssetEntry> = { ...doc.assets };
  const encoder = new TextEncoder();
  for (const { kind, asset } of candidates) {
    try {
      if (kind === 'tiff') {
        assets[asset.id] = { ...asset, mimeType: 'image/png', bytes: media.decodeTiffToPng(asset.bytes) };
      } else {
        if (!hasEmfPlusSignature(asset.bytes)) continue;
        assets[asset.id] = { ...asset, mimeType: 'image/svg+xml', bytes: encoder.encode(media.decodeEmfPlusToSvg(asset.bytes)) };
      }
    } catch (e) {
      fail(asset, `Could not decode ${kind === 'tiff' ? 'TIFF' : 'EMF+'} image: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { ...doc, assets, diagnostics: [...doc.diagnostics, ...failDiagnostics] };
}
