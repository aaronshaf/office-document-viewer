import type { FontMetricsPt, TextDirection } from './measure.js';

export type {
  FontMetricsPt,
  LooseBlock,
  LooseCell,
  LooseInline,
  LooseParagraph,
  LooseRow,
  LooseTable,
  MeasureAdapter,
  ParagraphStyle,
  RunStyle,
  ShaperMeasure,
  TextDirection,
  WasmShaperMeasureOptions,
} from './measure.js';
export { createWasmShaperMeasureAdapter } from './measure.js';

export type WasmShaperErrorCode = 'INVALID_ARGS' | 'REGISTRY_FULL' | 'OVERFLOW' | 'WASM_LOAD_FAILED';

export class WasmShaperError extends Error {
  readonly code: WasmShaperErrorCode;

  constructor(code: WasmShaperErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'WasmShaperError';
    this.code = code;
  }
}

interface WasmExports {
  readonly memory: WebAssembly.Memory;
  readonly alloc: (len: number) => number;
  readonly dealloc: (ptr: number, len: number) => void;
  readonly register_font: (fontPtr: number, fontLen: number, faceIndex: number) => number;
  readonly unregister_font: (fontId: number) => number;
  readonly font_metrics_pt: (
    fontId: number,
    fontSizePtX100: number,
    outAscX100: number,
    outDescX100: number,
    outLineGapX100: number,
  ) => number;
  readonly measure_text_advance_x100: (
    fontId: number,
    fontSizePtX100: number,
    direction: number,
    textPtr: number,
    textLen: number,
  ) => number;
  readonly shape_glyph_count: (
    fontId: number,
    direction: number,
    textPtr: number,
    textLen: number,
  ) => number;
}

export interface WasmShaperModule {
  readonly memory: WebAssembly.Memory;
  registerFont(bytes: Uint8Array, faceIndex?: number): number;
  unregisterFont(fontId: number): void;
  fontMetricsPt(fontId: number, fontSizePt: number): FontMetricsPt;
  measureTextPt(fontId: number, fontSizePt: number, text: string, direction?: TextDirection): number;
  shapeGlyphCount(fontId: number, text: string, direction?: TextDirection): number;
}

const encoder = new TextEncoder();

function isNodeLike(): boolean {
  return (
    typeof process !== 'undefined' &&
    (process.versions?.node !== undefined || process.versions?.bun !== undefined)
  );
}

function assertU32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new WasmShaperError('INVALID_ARGS', `${label} is out of range`);
  }
}

function sizeX100(fontSizePt: number): number {
  if (!Number.isFinite(fontSizePt) || fontSizePt < 0) {
    throw new WasmShaperError('INVALID_ARGS', 'font size must be a non-negative finite number');
  }
  const scaled = Math.round(fontSizePt * 100);
  assertU32(scaled, 'font size');
  return scaled;
}

function directionCode(direction: TextDirection | undefined): number {
  if (direction === undefined || direction === 'ltr') return 0;
  if (direction === 'rtl') return 1;
  throw new WasmShaperError('INVALID_ARGS', 'direction must be ltr or rtl');
}

function codeError(code: number, fullCode: WasmShaperErrorCode): WasmShaperError {
  if (code === -2) return new WasmShaperError(fullCode);
  if (code === -3) return new WasmShaperError('OVERFLOW');
  return new WasmShaperError('INVALID_ARGS', `unexpected wasm return ${code}`);
}

function createModule(exports: WasmExports): WasmShaperModule {
  const memory = exports.memory;

  const withWasmBuffer = <T>(bytes: Uint8Array, fn: (ptr: number, len: number) => T): T => {
    const len = bytes.byteLength;
    if (len === 0) return fn(0, 0);
    const ptr = exports.alloc(len);
    if (ptr === 0) throw new WasmShaperError('INVALID_ARGS', 'wasm alloc failed');
    try {
      new Uint8Array(memory.buffer, ptr, len).set(bytes);
      return fn(ptr, len);
    } finally {
      exports.dealloc(ptr, len);
    }
  };

  return {
    memory,

    registerFont(bytes, faceIndex = 0) {
      assertU32(faceIndex, 'faceIndex');
      return withWasmBuffer(bytes, (ptr, len) => {
        const id = exports.register_font(ptr, len, faceIndex);
        if (id < 0) throw codeError(id, 'REGISTRY_FULL');
        return id;
      });
    },

    unregisterFont(fontId) {
      assertU32(fontId, 'fontId');
      const code = exports.unregister_font(fontId);
      if (code < 0) throw new WasmShaperError('INVALID_ARGS', `unknown font ${fontId}`);
    },

    fontMetricsPt(fontId, fontSizePt) {
      assertU32(fontId, 'fontId');
      const scaled = sizeX100(fontSizePt);
      const scratch = exports.alloc(12);
      if (scratch === 0) throw new WasmShaperError('INVALID_ARGS', 'wasm alloc failed');
      try {
        const code = exports.font_metrics_pt(fontId, scaled, scratch, scratch + 4, scratch + 8);
        if (code < 0) throw codeError(code, 'INVALID_ARGS');
        const view = new DataView(memory.buffer);
        const asc = view.getInt32(scratch, true);
        const desc = view.getInt32(scratch + 4, true);
        const gap = view.getInt32(scratch + 8, true);
        return {
          ascenderPt: asc / 100,
          descenderPt: desc / 100,
          lineGapPt: gap / 100,
          lineHeightPt: (asc - desc + gap) / 100,
        };
      } finally {
        exports.dealloc(scratch, 12);
      }
    },

    measureTextPt(fontId, fontSizePt, text, direction) {
      assertU32(fontId, 'fontId');
      const scaled = sizeX100(fontSizePt);
      const dir = directionCode(direction);
      const bytes = encoder.encode(text);
      const raw = withWasmBuffer(bytes, (ptr, len) =>
        exports.measure_text_advance_x100(fontId, scaled, dir, ptr, len),
      );
      if (raw < 0) throw codeError(raw, 'INVALID_ARGS');
      return raw / 100;
    },

    shapeGlyphCount(fontId, text, direction) {
      assertU32(fontId, 'fontId');
      const dir = directionCode(direction);
      const bytes = encoder.encode(text);
      const count = withWasmBuffer(bytes, (ptr, len) => exports.shape_glyph_count(fontId, dir, ptr, len));
      if (count < 0) throw codeError(count, 'INVALID_ARGS');
      return count;
    },
  };
}

function wasmInstance(
  outcome: WebAssembly.Instance | WebAssembly.WebAssemblyInstantiatedSource,
): WebAssembly.Instance {
  if ('instance' in outcome && outcome.instance !== undefined) return outcome.instance;
  return outcome as WebAssembly.Instance;
}

async function loadDefaultWasmBytes(): Promise<Uint8Array> {
  const url = new URL('../wasm/odv_wasm_shaper.wasm', import.meta.url);
  if (isNodeLike()) {
    const { readFile } = await import('node:fs/promises');
    return readFile(url);
  }
  const res = await fetch(url);
  if (!res.ok) throw new WasmShaperError('WASM_LOAD_FAILED', `fetch wasm failed: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function instantiateFromBytes(bytes: Uint8Array): Promise<WasmShaperModule> {
  const outcome = await WebAssembly.instantiate(bytes, { env: {} });
  const ex = wasmInstance(outcome).exports as unknown as WasmExports;
  if (!ex.memory || typeof ex.alloc !== 'function' || typeof ex.register_font !== 'function') {
    throw new WasmShaperError('WASM_LOAD_FAILED', 'invalid odv_wasm_shaper exports');
  }
  return createModule(ex);
}

async function instantiateDefault(): Promise<WasmShaperModule> {
  const url = new URL('../wasm/odv_wasm_shaper.wasm', import.meta.url);
  if (!isNodeLike() && typeof WebAssembly.instantiateStreaming === 'function') {
    try {
      const compiled = await WebAssembly.instantiateStreaming(fetch(url), { env: {} });
      const ex = compiled.instance.exports as unknown as WasmExports;
      if (ex.memory && typeof ex.alloc === 'function') return createModule(ex);
    } catch {
      /* fall back to the arrayBuffer path */
    }
  }
  return instantiateFromBytes(await loadDefaultWasmBytes());
}

let cachedLoad: Promise<WasmShaperModule> | undefined;

/**
 * Lazily instantiates the shaping module. Importing this package does not
 * fetch or compile any WASM bytes until this function is called.
 */
export async function loadWasmShaper(wasmBytes?: Uint8Array): Promise<WasmShaperModule> {
  if (!cachedLoad) {
    cachedLoad = (async () => {
      try {
        if (wasmBytes !== undefined) return instantiateFromBytes(wasmBytes);
        return instantiateDefault();
      } catch (error) {
        cachedLoad = undefined;
        if (error instanceof WasmShaperError) throw error;
        throw new WasmShaperError('WASM_LOAD_FAILED', error instanceof Error ? error.message : String(error));
      }
    })();
  }
  return cachedLoad;
}
