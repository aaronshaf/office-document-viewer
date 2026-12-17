import { snapLineHeightToGridPt, type BlockNode, type FlowDocumentIR, type InlineNode, type ParagraphBlock } from '@office-document-viewer/core';
import type { WasmShaperModule } from '@office-document-viewer/wasm-shaper';
import { createWasmShaperMeasureAdapter as createWasmLayoutMeasureAdapter } from '@office-document-viewer/wasm-shaper';
import { applySuppressTopAutoLeadingToHeights, createHeuristicMeasureAdapter } from './heuristicMeasure.js';
import { paginateDocument } from './paginate.js';
import type { LineHeightContext, MeasureAdapter, PaginateOptions, PaginatedDocumentIR } from './types.js';

export type Document = FlowDocumentIR;

const MAX_REGISTERED_FACES = 32;

const FONT_MIME_TYPES = new Set([
  'font/ttf',
  'font/otf',
  'application/x-font-ttf',
  'application/x-font-opentype',
  'application/font-sfnt',
]);

export interface ShaperFontFaceData {
  readonly bytes: Uint8Array;
  readonly weight?: number;
  readonly style?: 'normal' | 'italic';
  readonly faceIndex?: number;
}

export interface ShaperFontEntry extends ShaperFontFaceData {
  readonly family: string;
}

export type ShaperFontMapInput =
  | ReadonlyMap<string, Uint8Array | ShaperFontFaceData | readonly ShaperFontFaceData[]>
  | Readonly<Record<string, Uint8Array | ShaperFontFaceData | readonly ShaperFontFaceData[]>>
  | readonly ShaperFontEntry[];

export interface WasmShaperOptions {
  /**
   * Tier-1 host-exact fonts (or legacy host font map). Takes precedence over
   * Tier-2 embedded document fonts and Tier-3 host substitutes.
   */
  readonly fonts?: ShaperFontMapInput;
  /** Tier-1 host-exact font faces (supports weight, style, and `.ttc` `faceIndex`). */
  readonly hostExactFonts?: ShaperFontMapInput;
  /** Tier-3 host substitute font faces (used when neither Tier-1 nor Tier-2 supplies a variant). */
  readonly hostSubstituteFonts?: ShaperFontMapInput;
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

function isFontFaceData(value: unknown): value is ShaperFontFaceData {
  return (
    typeof value === 'object' &&
    value !== null &&
    'bytes' in value &&
    (value as { bytes?: unknown }).bytes instanceof Uint8Array
  );
}

function appendFontInput(
  out: ShaperFontEntry[],
  input: ShaperFontMapInput | undefined,
): void {
  if (input === undefined) return;
  if (Array.isArray(input)) {
    for (const entry of input) {
      if (entry.family.trim() !== '' && entry.bytes.byteLength > 0) {
        out.push(entry);
      }
    }
    return;
  }

  const pushEntry = (
    family: string,
    value: Uint8Array | ShaperFontFaceData | readonly ShaperFontFaceData[],
  ): void => {
    const clean = family.trim();
    if (clean === '') return;
    if (value instanceof Uint8Array) {
      if (value.byteLength > 0) out.push({ family: clean, bytes: value });
    } else if (Array.isArray(value)) {
      for (const face of value) {
        if (face.bytes.byteLength > 0) out.push({ ...face, family: clean });
      }
    } else if (isFontFaceData(value) && value.bytes.byteLength > 0) {
      out.push({ ...value, family: clean });
    }
  };

  if (input instanceof Map) {
    for (const [family, value] of input) pushEntry(family, value);
  } else {
    for (const [family, value] of Object.entries(input)) pushEntry(family, value);
  }
}

function extractEmbeddedFontEntries(doc: Document): ShaperFontEntry[] {
  const out: ShaperFontEntry[] = [];
  const embeddedAssetIds = new Set<string>();

  for (const font of doc.fonts) {
    const embedded = font.embedded;
    if (embedded === undefined) continue;
    const variants: readonly (readonly [string | undefined, number, 'normal' | 'italic'])[] = [
      [embedded.regularAssetId, 400, 'normal'],
      [embedded.boldAssetId, 700, 'normal'],
      [embedded.italicAssetId, 400, 'italic'],
      [embedded.boldItalicAssetId, 700, 'italic'],
    ];
    for (const [assetId, weight, style] of variants) {
      if (assetId === undefined) continue;
      const entry = doc.assets[assetId];
      if (entry === undefined || entry.bytes.byteLength === 0) continue;
      embeddedAssetIds.add(assetId);
      out.push({ family: font.name, bytes: entry.bytes, weight, style });
      if (font.altNames !== undefined) {
        for (const alt of font.altNames) {
          if (alt.trim() !== '') {
            out.push({ family: alt, bytes: entry.bytes, weight, style });
          }
        }
      }
    }
  }

  for (const entry of Object.values(doc.assets)) {
    if (embeddedAssetIds.has(entry.id) || !isFontAsset(entry.mimeType, entry.fileName)) continue;
    if (entry.bytes.byteLength === 0) continue;
    const base =
      entry.fileName !== undefined
        ? entry.fileName.replace(/\.[^.]+$/, '').replace(/[-_]/g, ' ')
        : entry.id;
    if (base.trim() !== '') {
      out.push({ family: base, bytes: entry.bytes, weight: 400, style: 'normal' });
    }
  }

  return out;
}

function collectTieredFontCandidates(
  options: WasmShaperOptions & { readonly document?: Document },
): ShaperFontEntry[] {
  const out: ShaperFontEntry[] = [];
  // Tier 1: Host-supplied exact fonts (explicit hostExactFonts, then options.fonts).
  appendFontInput(out, options.hostExactFonts);
  appendFontInput(out, options.fonts);
  // Tier 2: Embedded document fonts.
  if (options.document !== undefined) {
    out.push(...extractEmbeddedFontEntries(options.document));
  }
  // Tier 3: Host substitute fonts.
  appendFontInput(out, options.hostSubstituteFonts);
  return out;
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

function postProcessShaperLineHeightsPt(
  paragraph: ParagraphBlock,
  heights: readonly number[],
  ctx?: LineHeightContext,
): readonly number[] {
  if (heights.length === 0) return heights;
  const extra =
    paragraph.style.lineSpacingExtraPt !== undefined && paragraph.style.lineSpacingExtraPt > 0
      ? paragraph.style.lineSpacingExtraPt
      : 0;
  const rule = paragraph.style.lineHeightRule ?? 'auto';
  const lhSpec =
    rule === 'exact' || rule === 'atLeast'
      ? (paragraph.style.lineHeightPt ?? paragraph.style.lineHeight)
      : undefined;
  let out = heights.map((h) => {
    let raw = h;
    if (extra > 0) raw += extra;
    if (rule === 'exact' && lhSpec !== undefined && lhSpec > 0) raw = lhSpec;
    else if (rule === 'atLeast' && lhSpec !== undefined && lhSpec > 0) raw = Math.max(raw, lhSpec);
    return snapLineHeightToGridPt(raw, ctx?.lineGridPitchPt, paragraph.style.snapToGrid);
  });
  out = [...applySuppressTopAutoLeadingToHeights(paragraph, out, ctx)];
  return out;
}

function createDelegatingMeasureAdapter(
  shaperMeasure: MeasureAdapter,
  fallback: MeasureAdapter,
  registeredNormalized: ReadonlySet<string>,
): MeasureAdapter {
  return {
    measureBlockHeightPt(block, availableWidthPt, ctx) {
      if (block.kind === 'pageBreak') return 0;
      if (block.kind === 'table') return fallback.measureBlockHeightPt(block, availableWidthPt, ctx);
      if (block.kind === 'paragraph' && paragraphUsesOnlyRegisteredFamilies(block, registeredNormalized)) {
        if (ctx?.noLeading === true) {
          return fallback.measureBlockHeightPt(block, availableWidthPt, ctx);
        }
        const h = shaperMeasure.measureBlockHeightPt(block, availableWidthPt);
        const lines = shaperMeasure.measureParagraphLineHeightsPt(block, availableWidthPt);
        const adjusted = postProcessShaperLineHeightsPt(block, lines, ctx);
        if (adjusted.length === lines.length) {
          const before = block.style.spaceBeforePt ?? 0;
          const after = block.style.spaceAfterPt ?? 0;
          const lineSum = adjusted.reduce((a, b) => a + b, 0);
          const origLines = lines.reduce((a, b) => a + b, 0);
          if (Math.abs(lineSum - origLines) > 1e-6) {
            return before + lineSum + after;
          }
        }
        return h;
      }
      return fallback.measureBlockHeightPt(block, availableWidthPt, ctx);
    },
    measureParagraphLineHeightsPt(paragraph, availableWidthPt, ctx) {
      if (
        paragraphUsesOnlyRegisteredFamilies(paragraph, registeredNormalized) &&
        ctx?.noLeading !== true
      ) {
        const wasm = shaperMeasure.measureParagraphLineHeightsPt(paragraph, availableWidthPt);
        const needsHeuristic =
          (paragraph.style.lineSpacingExtraPt ?? 0) > 0 ||
          (ctx?.lineGridPitchPt !== undefined &&
            ctx.lineGridPitchPt > 0 &&
            paragraph.style.snapToGrid !== false) ||
          ctx?.suppressTopAutoLeading === true;
        if (needsHeuristic) {
          const heuristic = fallback.measureParagraphLineHeightsPt(paragraph, availableWidthPt, ctx);
          if (heuristic.length === wasm.length) return heuristic;
        }
        return postProcessShaperLineHeightsPt(paragraph, wasm, ctx);
      }
      return fallback.measureParagraphLineHeightsPt(paragraph, availableWidthPt, ctx);
    },
    measureTableRowHeightPt(row, columnWidthsPt, ctx) {
      return fallback.measureTableRowHeightPt(row, columnWidthsPt, ctx);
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
  const candidates = collectTieredFontCandidates(options ?? {});
  if (candidates.length === 0) return emptySession(fallback);

  const shaper =
    options?.shaper !== undefined ? options.shaper : await (options?.shaperLoader ?? defaultShaperLoader)();

  const fontIds: number[] = [];
  const registeredFamilies: string[] = [];
  const registeredFamilySet = new Set<string>();
  const wasmFontMap: Record<string, number> = {};
  const registeredNormalized = new Set<string>();
  const registeredVariantKeys = new Set<string>();
  const regularPlainAssigned = new Set<string>();
  const registeredBufferIds = new WeakMap<Uint8Array, Map<number, number>>();

  for (const candidate of candidates) {
    const family = candidate.family.trim();
    const norm = normalizeFamilyName(family);
    if (norm === '' || candidate.bytes.byteLength === 0) continue;

    const weight = candidate.weight ?? 400;
    const style = candidate.style ?? 'normal';
    const faceIndex = candidate.faceIndex ?? 0;
    const variantKey = `${norm}|${weight}|${style}`;
    if (registeredVariantKeys.has(variantKey)) continue;

    let byFace = registeredBufferIds.get(candidate.bytes);
    let id = byFace?.get(faceIndex);
    if (id === undefined) {
      if (fontIds.length >= MAX_REGISTERED_FACES) continue;
      try {
        id = shaper.registerFont(candidate.bytes, faceIndex);
      } catch {
        /* skip corrupt or unparseable faces */
        continue;
      }
      fontIds.push(id);
      if (byFace === undefined) {
        byFace = new Map<number, number>();
        registeredBufferIds.set(candidate.bytes, byFace);
      }
      byFace.set(faceIndex, id);
    }

    registeredVariantKeys.add(variantKey);
    registeredNormalized.add(norm);
    if (!registeredFamilySet.has(family)) {
      registeredFamilySet.add(family);
      registeredFamilies.push(family);
    }

    wasmFontMap[variantKey] = id;
    if (weight >= 600 && wasmFontMap[`${norm}|700|${style}`] === undefined) {
      wasmFontMap[`${norm}|700|${style}`] = id;
    } else if (weight < 600 && wasmFontMap[`${norm}|400|${style}`] === undefined) {
      wasmFontMap[`${norm}|400|${style}`] = id;
    }
    if (weight === 400 && style === 'normal') {
      wasmFontMap[norm] = id;
      wasmFontMap[family] = id;
      regularPlainAssigned.add(norm);
    } else if (!regularPlainAssigned.has(norm)) {
      wasmFontMap[norm] ??= id;
      wasmFontMap[family] ??= id;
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