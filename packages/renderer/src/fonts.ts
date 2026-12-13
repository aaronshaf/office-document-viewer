import type { FontDescriptor, FontGenericFamily, OfficeDocumentIR } from '@office-document-viewer/core';

const OFFICE_FONT_STACKS: Readonly<Record<string, string>> = {
  calibri: "'Calibri', 'Carlito', 'Liberation Sans', system-ui, sans-serif",
  cambria: "'Cambria', 'Caladea', 'Liberation Serif', Georgia, serif",
  arial: "'Arial', 'Liberation Sans', 'Arimo', Helvetica, sans-serif",
  'times new roman': "'Times New Roman', 'Liberation Serif', 'Tinos', Times, serif",
  'courier new': "'Courier New', 'Liberation Mono', 'Cousine', monospace",
  georgia: "'Georgia', 'Gelasio', 'Liberation Serif', serif",
  'segoe ui': "'Aptos', 'Segoe UI', 'Inter', 'Liberation Sans', system-ui, sans-serif",
  aptos: "'Aptos', 'Segoe UI', 'Inter', 'Liberation Sans', system-ui, sans-serif",
};

function quoteFontName(name: string): string {
  const escaped = name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return `'${escaped}'`;
}

/**
 * Metric-compatible Office → open-font fallback stacks for CSS `font-family`.
 */
export function resolveFontStack(
  fontFamily: string,
  genericFamily?: FontGenericFamily,
  pitch?: FontDescriptor['pitch'],
): string {
  const normalized = fontFamily.trim().toLowerCase();
  const known = OFFICE_FONT_STACKS[normalized];
  if (known !== undefined) {
    return known;
  }

  const primary = quoteFontName(fontFamily.trim());
  if (genericFamily !== undefined) {
    return `${primary}, ${genericFamily}`;
  }
  if (pitch === 'fixed') {
    return `${primary}, 'Liberation Mono', 'Cousine', monospace`;
  }
  return `${primary}, system-ui, sans-serif`;
}

export function resolveFontStackFromDescriptor(descriptor: FontDescriptor): string {
  return resolveFontStack(descriptor.name, descriptor.genericFamily, descriptor.pitch);
}

export interface FontFaceFactory {
  create(family: string, source: string): FontFace;
}

export type FontLoadCleanup = () => void;

/**
 * Registers embedded font assets from the document via the browser `FontFace` API.
 * No-ops in non-DOM / SSR environments.
 */
export function loadEmbeddedFonts(
  doc: OfficeDocumentIR,
  fontFaceFactory?: FontFaceFactory,
): FontLoadCleanup {
  if (typeof document === 'undefined' || typeof FontFace === 'undefined') {
    return () => {};
  }

  const factory: FontFaceFactory =
    fontFaceFactory ?? {
      create(family: string, source: string): FontFace {
        return new FontFace(family, source);
      },
    };

  const loaded: FontFace[] = [];

  for (const font of doc.fonts) {
    const embedded = font.embedded;
    if (embedded === undefined) {
      continue;
    }

    const assetIds = [
      embedded.regularAssetId,
      embedded.boldAssetId,
      embedded.italicAssetId,
      embedded.boldItalicAssetId,
    ].filter((id): id is string => id !== undefined);

    for (const assetId of assetIds) {
      const asset = doc.assets[assetId];
      if (asset === undefined) {
        continue;
      }
      const blob = new Blob([new Uint8Array(asset.bytes)], { type: asset.mimeType });
      const url = URL.createObjectURL(blob);
      const face = factory.create(font.name, `url(${url})`);
      void face
        .load()
        .then(() => {
          document.fonts.add(face);
        })
        .catch(() => {
          // Ignore malformed embedded font binary so rendering degrades gracefully.
        })
        .finally(() => {
          URL.revokeObjectURL(url);
        });
      loaded.push(face);
    }
  }

  return () => {
    for (const face of loaded) {
      void document.fonts.delete(face);
    }
  };
}