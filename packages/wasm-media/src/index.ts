export type WasmMediaErrorCode =
  | 'INVALID_ARGS'
  | 'UNSUPPORTED_OR_CORRUPT'
  | 'LIMIT_EXCEEDED'
  | 'WASM_LOAD_FAILED';

export class WasmMediaError extends Error {
  readonly code: WasmMediaErrorCode;

  constructor(code: WasmMediaErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'WasmMediaError';
    this.code = code;
  }
}

interface WasmExports {
  readonly memory: WebAssembly.Memory;
  readonly alloc: (len: number) => number;
  readonly dealloc: (ptr: number, len: number) => void;
  readonly last_output_ptr: () => number;
  readonly last_output_len: () => number;
  readonly free_last_output: () => void;
  readonly decode_tiff_to_png: (ptr: number, len: number) => number;
  readonly decode_emfplus_to_svg: (ptr: number, len: number) => number;
}

export interface WasmMediaModule {
  readonly memory: WebAssembly.Memory;
  /** Decode the first image of a baseline TIFF to PNG bytes. */
  decodeTiffToPng(bytes: Uint8Array): Uint8Array;
  /** Convert the EMF+ records embedded in an EMF file to a safe SVG string. */
  decodeEmfPlusToSvg(bytes: Uint8Array): string;
}

/** Cheap pure-JS check for a TIFF header (`II*\0` or `MM\0*`). */
export function isTiffBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const [a, b, c, d] = [bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!];
  return (a === 0x49 && b === 0x49 && c === 0x2a && d === 0) || (a === 0x4d && b === 0x4d && c === 0 && d === 0x2a);
}

/** Cheap pure-JS check: EMF header followed by an `EMR_COMMENT` carrying the `EMF+` identifier. */
export function hasEmfPlusRecords(bytes: Uint8Array): boolean {
  if (bytes.length < 60) return false;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(0, true) !== 1 || v.getUint32(40, true) !== 0x464d4520) return false;
  let p = 0;
  while (p + 8 <= bytes.length) {
    const type = v.getUint32(p, true);
    const size = v.getUint32(p + 4, true);
    if (size < 8 || p + size > bytes.length) return false;
    if (type === 70 && size >= 16 && v.getUint32(p + 12, true) === 0x2b464d45) return true;
    if (type === 14) return false;
    p += size;
  }
  return false;
}

function errorFromCode(code: number): WasmMediaError {
  switch (code) {
    case -1:
      return new WasmMediaError('INVALID_ARGS');
    case -2:
      return new WasmMediaError('UNSUPPORTED_OR_CORRUPT');
    case -3:
      return new WasmMediaError('LIMIT_EXCEEDED');
    default:
      return new WasmMediaError('UNSUPPORTED_OR_CORRUPT', `unexpected wasm return ${code}`);
  }
}

function createModule(ex: WasmExports): WasmMediaModule {
  const run = (bytes: Uint8Array, fn: (ptr: number, len: number) => number): Uint8Array => {
    const len = bytes.length;
    if (len === 0) throw new WasmMediaError('INVALID_ARGS', 'empty input');
    const ptr = ex.alloc(len);
    if (ptr === 0) throw new WasmMediaError('INVALID_ARGS', 'wasm alloc failed (input too large?)');
    try {
      new Uint8Array(ex.memory.buffer, ptr, len).set(bytes);
      const n = fn(ptr, len);
      if (n < 0) throw errorFromCode(n);
      const out = ex.last_output_ptr();
      return new Uint8Array(new Uint8Array(ex.memory.buffer, out, ex.last_output_len()));
    } finally {
      ex.free_last_output();
      ex.dealloc(ptr, len);
    }
  };
  return {
    memory: ex.memory,
    decodeTiffToPng: (bytes) => run(bytes, ex.decode_tiff_to_png),
    decodeEmfPlusToSvg: (bytes) => new TextDecoder().decode(run(bytes, ex.decode_emfplus_to_svg)),
  };
}

function isNodeLike(): boolean {
  return (
    typeof process !== 'undefined' &&
    (process.versions?.node !== undefined || process.versions?.bun !== undefined)
  );
}

function wasmInstance(
  outcome: WebAssembly.Instance | WebAssembly.WebAssemblyInstantiatedSource,
): WebAssembly.Instance {
  if ('instance' in outcome && outcome.instance !== undefined) return outcome.instance;
  return outcome as WebAssembly.Instance;
}

function fromInstance(instance: WebAssembly.Instance): WasmMediaModule {
  const ex = instance.exports as unknown as WasmExports;
  if (!ex.memory || typeof ex.alloc !== 'function' || typeof ex.decode_tiff_to_png !== 'function') {
    throw new WasmMediaError('WASM_LOAD_FAILED', 'invalid odv_wasm_media exports');
  }
  return createModule(ex);
}

async function instantiateDefault(): Promise<WasmMediaModule> {
  const url = new URL('../wasm/odv_wasm_media.wasm', import.meta.url);
  if (isNodeLike()) {
    const { readFile } = await import('node:fs/promises');
    return fromInstance(wasmInstance(await WebAssembly.instantiate(await readFile(url), { env: {} })));
  }
  if (typeof WebAssembly.instantiateStreaming === 'function') {
    try {
      return fromInstance((await WebAssembly.instantiateStreaming(fetch(url), { env: {} })).instance);
    } catch {
      /* fall back to arrayBuffer path */
    }
  }
  const res = await fetch(url);
  if (!res.ok) throw new WasmMediaError('WASM_LOAD_FAILED', `fetch wasm failed: ${res.status}`);
  return fromInstance(wasmInstance(await WebAssembly.instantiate(await res.arrayBuffer(), { env: {} })));
}

let cachedLoad: Promise<WasmMediaModule> | undefined;

/**
 * Lazily instantiates a singleton WASM media module. Importing this package
 * loads no WASM bytes until this function is called.
 */
export async function loadWasmMedia(wasmBytes?: Uint8Array): Promise<WasmMediaModule> {
  if (!cachedLoad) {
    cachedLoad = (async () => {
      try {
        if (wasmBytes !== undefined) {
          return fromInstance(wasmInstance(await WebAssembly.instantiate(wasmBytes, { env: {} })));
        }
        return await instantiateDefault();
      } catch (e) {
        cachedLoad = undefined;
        if (e instanceof WasmMediaError) throw e;
        throw new WasmMediaError('WASM_LOAD_FAILED', e instanceof Error ? e.message : String(e));
      }
    })();
  }
  return cachedLoad;
}
