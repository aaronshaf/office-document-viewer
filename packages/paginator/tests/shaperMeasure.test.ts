import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BlockNode, FlowDocumentIR, PageSetup, ParagraphBlock } from '@office-document-viewer/core';
import { describe, expect, it, vi } from 'vitest';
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