import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BlockNode, FlowDocumentIR, PageSetup, ParagraphBlock } from '@office-document-viewer/core';
import { describe, expect, it, vi } from 'vitest';
import type { WasmShaperModule } from '@office-document-viewer/wasm-shaper';
import { loadWasmShaper } from '@office-document-viewer/wasm-shaper';
import {
  createHeuristicMeasureAdapter,
  createWasmShaperMeasureAdapter,
  extractEmbeddedFontsFromDocument,
  paginateDocument,
  paginateDocumentWithShaper,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = join(__dirname, '../../wasm-shaper/wasm/odv_wasm_shaper.wasm');

const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
];

function resolveSystemFont(): string | undefined {
  return FONT_CANDIDATES.find((p) => existsSync(p));
}

const setup = (heightPt: number): PageSetup => ({
  widthPt: 612,
  heightPt,
  orientation: 'portrait',
  marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
  headerDistancePt: 18,
  footerDistancePt: 18,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
});

const para = (t: string, fontFamily?: string): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children: [{ kind: 'text', text: t, style: fontFamily !== undefined ? { fontFamily } : {} }],
});

function simpleDoc(blocks: BlockNode[] = [para('hello')]): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [{ id: 's', pageSetup: setup(400), blocks }],
    footnotes: {},
  };
}

describe('createWasmShaperMeasureAdapter zero-startup', () => {
  it('never loads wasm when no fonts are available', async () => {
    const shaperLoader = vi.fn(async () => {
      throw new Error('wasm loader must not run');
    });
    const session = await createWasmShaperMeasureAdapter({
      document: simpleDoc(),
      shaperLoader,
    });
    expect(shaperLoader).not.toHaveBeenCalled();
    expect(session.loadedWasm).toBe(false);
    expect(session.registeredFamilies).toEqual([]);
    const heuristic = createHeuristicMeasureAdapter();
    const doc = simpleDoc([para('no fonts here')]);
    const a = paginateDocument(doc, heuristic);
    const b = paginateDocument(doc, session.adapter);
    expect(b).toEqual(a);
    session.dispose();
  });

  it('paginateDocumentWithShaper matches paginateDocument without touching wasm', async () => {
    const shaperLoader = vi.fn(async () => {
      throw new Error('wasm loader must not run');
    });
    const doc = simpleDoc(Array.from({ length: 6 }, (_, i) => para(`line ${i}`)));
    const heuristic = createHeuristicMeasureAdapter();
    const expected = paginateDocument(doc, heuristic);
    const result = await paginateDocumentWithShaper(doc, { shaperLoader });
    expect(shaperLoader).not.toHaveBeenCalled();
    expect(result).toEqual(expected);
  });
});

describe('extractEmbeddedFontsFromDocument', () => {
  it('collects bytes from embedded font assets and font mime entries', () => {
    const bytes = new Uint8Array([0, 1, 2, 3]);
    const doc: FlowDocumentIR = {
      ...simpleDoc(),
      fonts: [
        {
          name: 'Doc Font',
          embedded: { regularAssetId: 'font-regular' },
        },
      ],
      assets: {
        'font-regular': { id: 'font-regular', mimeType: 'font/otf', bytes },
        loose: { id: 'loose', mimeType: 'font/ttf', bytes: new Uint8Array([9, 9]), fileName: 'Extra.otf' },
      },
    };
    const map = extractEmbeddedFontsFromDocument(doc);
    expect(map.get('Doc Font')).toEqual(bytes);
    expect(map.get('Extra')?.[0]).toBe(9);
  });
});

describe('createWasmShaperMeasureAdapter corrupt fonts', () => {
  it('falls back to heuristic when font bytes are garbage', async () => {
    const wasmBytes = await readFile(WASM_PATH);
    const shaper = await loadWasmShaper(wasmBytes);
    const session = await createWasmShaperMeasureAdapter({
      shaper,
      fonts: { 'Bad Font': new Uint8Array([1, 2, 3, 4]) },
    });
    expect(session.registeredFamilies).toEqual([]);
    const doc = simpleDoc([para('still works', 'Bad Font')]);
    const heuristic = createHeuristicMeasureAdapter();
    expect(paginateDocument(doc, session.adapter)).toEqual(paginateDocument(doc, heuristic));
    session.dispose();
  });
});

describe('wasm shaper integration', () => {
  const systemFont = resolveSystemFont();

  it.skipIf(systemFont === undefined)('measures registered faces, ligatures, rtl, and frees slots', async () => {
    const fontBytes = await readFile(systemFont!);
    const fontFamily = systemFont!.includes('DejaVu') ? 'DejaVu Sans' : 'Liberation Sans';
    const wasmBytes = await readFile(WASM_PATH);
    const shaper = await loadWasmShaper(wasmBytes);

    const session = await createWasmShaperMeasureAdapter({
      shaper,
      fonts: { [fontFamily]: fontBytes },
    });
    expect(session.loadedWasm).toBe(true);
    expect(session.registeredFamilies.map((f) => f.toLowerCase())).toContain(fontFamily.toLowerCase());

    const ligaturePara = para('difficult fiction', fontFamily);
    const rtlPara: ParagraphBlock = {
      kind: 'paragraph',
      style: { direction: 'rtl' },
      pagination: {},
      children: [{ kind: 'text', text: 'مرحبا', style: { fontFamily, direction: 'rtl' } }],
    };
    const unknownPara = para('fallback width', 'Totally Unknown Family');
    const longBlocks = Array.from({ length: 40 }, (_, i) => para(`chunk ${i} ${'word '.repeat(12)}`, fontFamily));
    const doc = simpleDoc([ligaturePara, rtlPara, unknownPara, ...longBlocks]);

    const paginated = paginateDocument(doc, session.adapter);
    expect(paginated.pages.length).toBeGreaterThan(1);
    expect(paginated.pages.every((p) => p.totalPages === paginated.pages.length)).toBe(true);

    const heuristicOnly = paginateDocument(simpleDoc([unknownPara]), createHeuristicMeasureAdapter());
    const withShaper = paginateDocument(simpleDoc([unknownPara]), session.adapter);
    expect(withShaper).toEqual(heuristicOnly);

    session.dispose();

    for (let i = 0; i < 40; i++) {
      const loopSession = await createWasmShaperMeasureAdapter({
        shaper,
        fonts: { [fontFamily]: fontBytes },
      });
      expect(loopSession.loadedWasm).toBe(true);
      loopSession.dispose();
    }
  });
});

function createMockShaper(advanceByBytes: WeakMap<Uint8Array, number>): {
  shaper: WasmShaperModule;
  registerCalls: Array<{ bytes: Uint8Array; faceIndex: number | undefined }>;
} {
  let nextId = 0;
  const slots = new Map<number, { bytes: Uint8Array; faceIndex: number }>();
  const registerCalls: Array<{ bytes: Uint8Array; faceIndex: number | undefined }> = [];

  const shaper: WasmShaperModule = {
    memory: new WebAssembly.Memory({ initial: 1 }),
    registerFont(bytes, faceIndex) {
      registerCalls.push({ bytes, faceIndex });
      const id = nextId++;
      slots.set(id, { bytes, faceIndex: faceIndex ?? 0 });
      return id;
    },
    unregisterFont(fontId) {
      slots.delete(fontId);
    },
    fontMetricsPt(_fontId, fontSizePt) {
      return {
        ascenderPt: fontSizePt * 0.8,
        descenderPt: -fontSizePt * 0.2,
        lineGapPt: fontSizePt * 0.2,
        lineHeightPt: fontSizePt * 1.2,
      };
    },
    measureTextPt(fontId, fontSizePt, text) {
      const slot = slots.get(fontId);
      const perChar = slot !== undefined ? (advanceByBytes.get(slot.bytes) ?? 0.5) : 0.5;
      return text.length * fontSizePt * perChar;
    },
    shapeGlyphCount(_fontId, text) {
      return text.length;
    },
    shapeText() {
      return { glyphs: [], totalAdvancePt: 0, direction: 'ltr' };
    },
    measureShapedText(fontId, fontSizePt, text) {
      return {
        widthPt: this.measureTextPt(fontId, fontSizePt, text),
        glyphCount: text.length,
        direction: 'ltr',
        ...this.fontMetricsPt(fontId, fontSizePt),
      };
    },
  };

  return { shaper, registerCalls };
}

describe('createWasmShaperMeasureAdapter font tier precedence and variants', () => {
  it('enforces Tier-1 host exact > Tier-2 embedded document > Tier-3 host substitute precedence', async () => {
    const tier1Exact = new Uint8Array([1, 1]);
    const tier1Legacy = new Uint8Array([1, 2]);
    const tier2Embedded = new Uint8Array([2, 1]);
    const tier2Only = new Uint8Array([2, 2]);
    const tier3SubOverride = new Uint8Array([3, 1]);
    const tier3SubOnly = new Uint8Array([3, 2]);

    const advances = new WeakMap<Uint8Array, number>([
      [tier1Exact, 10],
      [tier1Legacy, 12],
      [tier2Embedded, 20],
      [tier2Only, 25],
      [tier3SubOverride, 30],
      [tier3SubOnly, 35],
    ]);
    const { shaper } = createMockShaper(advances);

    const doc: FlowDocumentIR = {
      ...simpleDoc([]),
      fonts: [
        { name: 'ExactHostWins', embedded: { regularAssetId: 'emb-1' } },
        { name: 'LegacyHostWins', embedded: { regularAssetId: 'emb-1' } },
        { name: 'EmbeddedWins', embedded: { regularAssetId: 'emb-2' } },
      ],
      assets: {
        'emb-1': { id: 'emb-1', mimeType: 'font/ttf', bytes: tier2Embedded },
        'emb-2': { id: 'emb-2', mimeType: 'font/ttf', bytes: tier2Only },
      },
    };

    const session = await createWasmShaperMeasureAdapter({
      document: doc,
      shaper,
      hostExactFonts: [{ family: 'ExactHostWins', bytes: tier1Exact }],
      fonts: { LegacyHostWins: tier1Legacy },
      hostSubstituteFonts: {
        ExactHostWins: tier3SubOverride,
        EmbeddedWins: tier3SubOverride,
        SubstituteOnly: tier3SubOnly,
      },
    });

    const linesAt = (family: string, widthPt: number): number =>
      session.adapter.measureParagraphLineHeightsPt(
        {
          kind: 'paragraph',
          style: {},
          pagination: {},
          children: [{ kind: 'text', text: 'AA AA', style: { fontFamily: family, fontSizePt: 1 } }],
        },
        widthPt,
      ).length;

    // ExactHostWins uses tier1Exact (10/char -> "AA AA" is 50pt): fits on 1 line at 55pt, whereas tier2 (20/char -> 100pt) would wrap!
    expect(linesAt('ExactHostWins', 55)).toBe(1);
    // LegacyHostWins uses tier1Legacy (12/char -> "AA AA" is 60pt): fits on 1 line at 65pt, whereas tier2 (20/char -> 100pt) would wrap!
    expect(linesAt('LegacyHostWins', 65)).toBe(1);
    // EmbeddedWins uses tier2Only (25/char -> "AA AA" is 125pt): fits at 130pt, whereas tier3 (30/char -> 150pt) would wrap!
    expect(linesAt('EmbeddedWins', 130)).toBe(1);
    // SubstituteOnly uses tier3SubOnly (35/char -> "AA AA" is 175pt): wraps at 160pt, fits at 180pt!
    expect(linesAt('SubstituteOnly', 160)).toBe(2);
    expect(linesAt('SubstituteOnly', 180)).toBe(1);

    session.dispose();
  });

  it('forwards bold/italic variants and faceIndex to wasm-shaper', async () => {
    const regular = new Uint8Array([10]);
    const boldItalic = new Uint8Array([20]);
    const ttcBytes = new Uint8Array([30]);

    const advances = new WeakMap<Uint8Array, number>([
      [regular, 5],
      [boldItalic, 15],
      [ttcBytes, 8],
    ]);
    const { shaper, registerCalls } = createMockShaper(advances);

    const doc: FlowDocumentIR = {
      ...simpleDoc([]),
      fonts: [
        {
          name: 'DocStyled',
          embedded: {
            regularAssetId: 'reg',
            boldItalicAssetId: 'bi',
          },
        },
      ],
      assets: {
        reg: { id: 'reg', mimeType: 'font/ttf', bytes: regular },
        bi: { id: 'bi', mimeType: 'font/ttf', bytes: boldItalic },
      },
    };

    const session = await createWasmShaperMeasureAdapter({
      document: doc,
      shaper,
      hostExactFonts: [
        { family: 'CommercialCJK', bytes: ttcBytes, weight: 700, style: 'normal', faceIndex: 2 },
      ],
    });

    expect(registerCalls.some((c) => c.bytes === ttcBytes && c.faceIndex === 2)).toBe(true);

    const linesForRun = (family: string, bold: boolean, italic: boolean, widthPt: number): number =>
      session.adapter.measureParagraphLineHeightsPt(
        {
          kind: 'paragraph',
          style: {},
          pagination: {},
          children: [
            {
              kind: 'text',
              text: 'AA AA',
              style: { fontFamily: family, fontSizePt: 1, bold, italic },
            },
          ],
        },
        widthPt,
      ).length;

    // Regular DocStyled: 5/char -> "AA AA" = 25pt -> fits in 30pt.
    expect(linesForRun('DocStyled', false, false, 30)).toBe(1);
    // Bold+Italic DocStyled: 15/char -> "AA AA" = 75pt -> wraps in 30pt!
    expect(linesForRun('DocStyled', true, true, 30)).toBe(2);
    // Bold CommercialCJK (faceIndex 2): 8/char -> "AA AA" = 40pt -> fits in 45pt, wraps in 35pt.
    expect(linesForRun('CommercialCJK', true, false, 45)).toBe(1);
    expect(linesForRun('CommercialCJK', true, false, 35)).toBe(2);

    session.dispose();
  });
});