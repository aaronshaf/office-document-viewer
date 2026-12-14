import type { BlockNode, FlowDocumentIR, InlineNode, ParagraphBlock } from '@office-document-viewer/core';
import type { WasmShaperModule } from '@office-document-viewer/wasm-shaper';
import { createWasmShaperMeasureAdapter as createWasmLayoutMeasureAdapter } from '@office-document-viewer/wasm-shaper';
import { createHeuristicMeasureAdapter } from './heuristicMeasure.js';
import { paginateDocument } from './paginate.js';
import type { MeasureAdapter, PaginateOptions, PaginatedDocumentIR } from './types.js';

export type Document = FlowDocumentIR;

const MAX_REGISTERED_FACES = 32;

const FONT_MIME_TYPES = new Set([
  'font/ttf',
  'font/otf',
  'application/x-font-ttf',
  'application/x-font-opentype',
  'application/font-sfnt',
]);

export interface WasmShaperOptions {
  readonly fonts?: ReadonlyMap<string, Uint8Array> | Readonly<Record<string, Uint8Array>>;
  readonly shaper?: WasmShaperModule;
  readonly shaperLoader?: () => Promise<WasmShaperModule>;
  readonly fallback?: MeasureAdapter;
}

export interface ShaperMeasureSession {
  readonly adapter: MeasureAdapter;
  readonly loadedWasm: boolean;
  readonly registeredFamilies: readonly string[];
  dispose(): void;
}

function defaultShaperLoader(): Promise<WasmShaperModule> {
  return import('@office-document-viewer/wasm-shaper').then((m) => m.loadWasmShaper());
}

export function normalizeFamilyName(family: string): string {
  return family.trim().replace(/^['"]+|['"]+$/g, '').toLowerCase();
}

function isFontAsset(mimeType: string, fileName?: string): boolean {
  if (FONT_MIME_TYPES.has(mimeType.toLowerCase())) return true;
  if (fileName === undefined) return false;
  const lower = fileName.toLowerCase();
  return lower.endsWith('.ttf') || lower.endsWith('.otf');
}

function mergeFontBytes(
  target: Map<string, Uint8Array>,
  family: string,
  bytes: Uint8Array,
): void {
  const key = family.trim();
  if (key.length === 0 || bytes.byteLength === 0) return;
  if (!target.has(key)) target.set(key, bytes);
}

export function extractEmbeddedFontsFromDocument(doc: Document): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();

  for (const font of doc.fonts) {
    const embedded = font.embedded;
    if (embedded === undefined) continue;
    const assetIds = [
      embedded.regularAssetId,
      embedded.boldAssetId,
      embedded.italicAssetId,
      embedded.boldItalicAssetId,
    ];
    for (const assetId of assetIds) {
      if (assetId === undefined) continue;
      const entry = doc.assets[assetId];
      if (entry !== undefined) mergeFontBytes(out, font.name, entry.bytes);
    }
    if (font.altNames !== undefined) {
      for (const alt of font.altNames) {
        const entry = out.get(font.name);
        if (entry !== undefined) mergeFontBytes(out, alt, entry);
      }
    }
  }

  for (const entry of Object.values(doc.assets)) {
    if (!isFontAsset(entry.mimeType, entry.fileName)) continue;
    const base =
      entry.fileName !== undefined
        ? entry.fileName.replace(/\.[^.]+$/, '').replace(/[-_]/g, ' ')
        : entry.id;
    mergeFontBytes(out, base, entry.bytes);
  }

  return out;
}

function collectOptionFonts(
  fonts: WasmShaperOptions['fonts'],
  documentFonts: Map<string, Uint8Array>,
): Map<string, Uint8Array> {
  const merged = new Map<string, Uint8Array>(documentFonts);
  if (fonts === undefined) return merged;
  if (fonts instanceof Map) {
    for (const [family, bytes] of fonts) mergeFontBytes(merged, family, bytes);
  } else {
    for (const [family, bytes] of Object.entries(fonts)) mergeFontBytes(merged, family, bytes);
  }
  return merged;
}

function walkInlineFontFamilies(nodes: readonly InlineNode[], out: string[]): void {
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
      case 'field':
        if (node.style.fontFamily !== undefined) out.push(node.style.fontFamily);
        break;
      case 'hyperlink':
        walkInlineFontFamilies(node.children, out);
        break;
      case 'ruby':
        walkInlineFontFamilies(node.base, out);
        break;
      default:
        break;
    }
  }
}

function blockFontFamilies(block: BlockNode): readonly string[] {
  if (block.kind !== 'paragraph') return [];
  const families: string[] = [];
  walkInlineFontFamilies(block.children, families);
  return families;
}

function paragraphUsesOnlyRegisteredFamilies(
  paragraph: ParagraphBlock,
  registeredNormalized: ReadonlySet<string>,
): boolean {
  const families = blockFontFamilies(paragraph);
  if (families.length === 0) return false;
  return families.every((f) => registeredNormalized.has(normalizeFamilyName(f)));
}

function createDelegatingMeasureAdapter(
  shaperMeasure: MeasureAdapter,
  fallback: MeasureAdapter,
  registeredNormalized: ReadonlySet<string>,
): MeasureAdapter {
  return {
    measureBlockHeightPt(block, availableWidthPt) {
      if (block.kind === 'pageBreak') return 0;
      if (block.kind === 'table') return fallback.measureBlockHeightPt(block, availableWidthPt);
      if (block.kind === 'paragraph' && paragraphUsesOnlyRegisteredFamilies(block, registeredNormalized)) {
        return shaperMeasure.measureBlockHeightPt(block, availableWidthPt);
      }
      return fallback.measureBlockHeightPt(block, availableWidthPt);
    },
    measureParagraphLineHeightsPt(paragraph, availableWidthPt) {
      if (paragraphUsesOnlyRegisteredFamilies(paragraph, registeredNormalized)) {
        return shaperMeasure.measureParagraphLineHeightsPt(paragraph, availableWidthPt);
      }
      return fallback.measureParagraphLineHeightsPt(paragraph, availableWidthPt);
    },
    measureTableRowHeightPt(row, columnWidthsPt) {
      return fallback.measureTableRowHeightPt(row, columnWidthsPt);
    },
  };
}

function emptySession(fallback: MeasureAdapter): ShaperMeasureSession {
  return {
    adapter: fallback,
    loadedWasm: false,
    registeredFamilies: [],
    dispose: () => {},
  };
}

export async function createWasmShaperMeasureAdapter(
  options?: WasmShaperOptions & { readonly document?: Document },
): Promise<ShaperMeasureSession> {
  const fallback = options?.fallback ?? createHeuristicMeasureAdapter();
  const documentFonts =
    options?.document !== undefined ? extractEmbeddedFontsFromDocument(options.document) : new Map();
  const fontMap = collectOptionFonts(options?.fonts, documentFonts);
  if (fontMap.size === 0) return emptySession(fallback);

  const shaper =
    options?.shaper !== undefined ? options.shaper : await (options?.shaperLoader ?? defaultShaperLoader)();

  const fontIds: number[] = [];
  const registeredFamilies: string[] = [];
  const wasmFontMap: Record<string, number> = {};
  const registeredNormalized = new Set<string>();

  for (const [family, bytes] of fontMap) {
    if (fontIds.length >= MAX_REGISTERED_FACES) break;
    try {
      const id = shaper.registerFont(bytes);
      fontIds.push(id);
      registeredFamilies.push(family);
      const norm = normalizeFamilyName(family);
      registeredNormalized.add(norm);
      wasmFontMap[family] = id;
      wasmFontMap[norm] = id;
    } catch {
      /* skip corrupt or unparseable faces */
    }
  }

  if (fontIds.length === 0) {
    return {
      adapter: fallback,
      loadedWasm: true,
      registeredFamilies: [],
      dispose: () => {},
    };
  }

  const defaultFontId = fontIds[0]!;
  const shaperLayout = createWasmLayoutMeasureAdapter(shaper, {
    defaultFontId,
    fontMap: wasmFontMap,
  });
  const adapter = createDelegatingMeasureAdapter(shaperLayout, fallback, registeredNormalized);

  return {
    adapter,
    loadedWasm: true,
    registeredFamilies,
    dispose: () => {
      for (const id of fontIds) {
        try {
          shaper.unregisterFont(id);
        } catch {
          /* already freed */
        }
      }
    },
  };
}

export async function paginateDocumentWithShaper(
  doc: Document,
  options?: PaginateOptions & WasmShaperOptions,
): Promise<PaginatedDocumentIR> {
  const session = await createWasmShaperMeasureAdapter({ ...options, document: doc });
  try {
    return paginateDocument(doc, session.adapter, options);
  } finally {
    session.dispose();
  }
}