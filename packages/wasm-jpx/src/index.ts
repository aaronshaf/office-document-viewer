export type WasmJpxErrorCode =
  | 'INVALID_ARGS'
  | 'UNSUPPORTED_OR_CORRUPT'
  | 'LIMIT_EXCEEDED'
  | 'WASM_LOAD_FAILED';

export class WasmJpxError extends Error {
  readonly code: WasmJpxErrorCode;

  constructor(code: WasmJpxErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'WasmJpxError';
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
  readonly decode_jpx_to_png: (ptr: number, len: number) => number;
  readonly probe_jpx_header_json: (ptr: number, len: number) => number;
}

/** Header metadata probed from a JP2 container or raw J2K JPEG2000 codestream. */
export interface JpxHeader {
  readonly width: number;
  readonly height: number;
  readonly components: number;
  readonly bitDepth: number;
  readonly signed: boolean;
  readonly reversible: boolean | null;
  readonly mct: boolean | null;
  readonly codestreamOffset: number;
  readonly isJp2Container: boolean;
}

export interface WasmJpxModule {
  readonly memory: WebAssembly.Memory;
  /** Decode a JP2 container or raw J2K codestream to 8-bit PNG bytes. */
  decodeJpxToPng(bytes: Uint8Array): Uint8Array;
  /** Probe JP2 / J2K codestream header metadata without decoding wavelets. */
  probeJpxHeader(bytes: Uint8Array): JpxHeader;
}

/** Cheap pure-JS check for a JP2 box signature or raw J2K `SOC+SIZ` marker. */
export function isJpxBytes(bytes: Uint8Array): boolean {
  if (bytes.length >= 12) {
    if (
      bytes[0] === 0x00 &&
      bytes[1] === 0x00 &&
      bytes[2] === 0x00 &&
      bytes[3] === 0x0c &&
      bytes[4] === 0x6a &&
      bytes[5] === 0x50 &&
      bytes[6] === 0x20 &&
      bytes[7] === 0x20
    ) {
      return true;
    }
  }
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0x4f && bytes[2] === 0xff && bytes[3] === 0x51;
}

function errorFromCode(code: number): WasmJpxError {
  switch (code) {
    case -1:
      return new WasmJpxError('INVALID_ARGS');
    case -2:
      return new WasmJpxError('UNSUPPORTED_OR_CORRUPT');
    case -3:
      return new WasmJpxError('LIMIT_EXCEEDED');
    default:
      return new WasmJpxError('UNSUPPORTED_OR_CORRUPT', `unexpected wasm return ${code}`);
  }
}

function createModule(ex: WasmExports): WasmJpxModule {
  const run = (bytes: Uint8Array, fn: (ptr: number, len: number) => number): Uint8Array => {
    const len = bytes.length;
    if (len === 0) throw new WasmJpxError('INVALID_ARGS', 'empty input');
    const ptr = ex.alloc(len);
    if (ptr === 0) throw new WasmJpxError('INVALID_ARGS', 'wasm alloc failed (input too large?)');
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
    decodeJpxToPng: (bytes) => run(bytes, ex.decode_jpx_to_png),
    probeJpxHeader: (bytes) => JSON.parse(new TextDecoder().decode(run(bytes, ex.probe_jpx_header_json))) as JpxHeader,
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

let cachedModule: WasmJpxModule | undefined;
let cachedLoad: Promise<WasmJpxModule> | undefined;

function fromInstance(instance: WebAssembly.Instance): WasmJpxModule {
  const ex = instance.exports as unknown as WasmExports;
  if (
    !ex.memory ||
    typeof ex.alloc !== 'function' ||
    typeof ex.dealloc !== 'function' ||
    typeof ex.last_output_ptr !== 'function' ||
    typeof ex.last_output_len !== 'function' ||
    typeof ex.free_last_output !== 'function' ||
    typeof ex.decode_jpx_to_png !== 'function' ||
    typeof ex.probe_jpx_header_json !== 'function'
  ) {
    throw new WasmJpxError('WASM_LOAD_FAILED', 'invalid odv_wasm_jpx exports');
  }
  const mod = createModule(ex);
  cachedModule = mod;
  return mod;
}

async function instantiateDefault(): Promise<WasmJpxModule> {
  const url = new URL('../wasm/odv_wasm_jpx.wasm', import.meta.url);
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
  if (!res.ok) throw new WasmJpxError('WASM_LOAD_FAILED', `fetch wasm failed: ${res.status}`);
  return fromInstance(wasmInstance(await WebAssembly.instantiate(await res.arrayBuffer(), { env: {} })));
}

/**
 * The already-instantiated module, or `undefined` if neither `loadWasmJpx()`
 * nor `loadWasmJpxSync()` has completed. Zero async overhead.
 */
export function getLoadedWasmJpx(): WasmJpxModule | undefined {
  return cachedModule;
}

interface NodeFs {
  readFileSync(path: URL): Uint8Array<ArrayBuffer>;
}

function nodeBuiltin<T>(id: string): T | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  try {
    return proc?.getBuiltinModule?.(id) as T | undefined;
  } catch {
    return undefined;
  }
}

/**
 * Synchronously instantiates the singleton module under Node / Bun (reads
 * `../wasm/odv_wasm_jpx.wasm` next to this file). Returns the cached module
 * when one is already loaded, and `undefined` in browsers or on any failure.
 */
export function loadWasmJpxSync(): WasmJpxModule | undefined {
  if (cachedModule) return cachedModule;
  if (!isNodeLike()) return undefined;
  try {
    const fs = nodeBuiltin<NodeFs>('node:fs');
    if (!fs) return undefined;
    const bytes = fs.readFileSync(new URL('../wasm/odv_wasm_jpx.wasm', import.meta.url));
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: {} });
    const mod = fromInstance(instance);
    cachedLoad ??= Promise.resolve(mod);
    return mod;
  } catch {
    return undefined;
  }
}

function requireLoadedOrSync(): WasmJpxModule {
  const mod = getLoadedWasmJpx() ?? loadWasmJpxSync();
  if (!mod) {
    throw new WasmJpxError('WASM_LOAD_FAILED', 'wasm jpx module not loaded; call loadWasmJpx() first');
  }
  return mod;
}

/** Decode a JP2 container or raw J2K codestream into 8-bit PNG bytes. */
export function decodeJpxToPng(bytes: Uint8Array): Uint8Array {
  return requireLoadedOrSync().decodeJpxToPng(bytes);
}

/** Probe JP2 / J2K codestream header metadata without decoding wavelets. */
export function probeJpxHeader(bytes: Uint8Array): JpxHeader {
  return requireLoadedOrSync().probeJpxHeader(bytes);
}

/**
 * Lazily instantiates a singleton WASM JPEG2000 module. Importing this package
 * loads no WASM bytes until this function is called.
 */
export async function loadWasmJpx(wasmBytes?: Uint8Array): Promise<WasmJpxModule> {
  if (!cachedLoad) {
    cachedLoad = (async () => {
      try {
        if (wasmBytes !== undefined) {
          return fromInstance(wasmInstance(await WebAssembly.instantiate(wasmBytes, { env: {} })));
        }
        return await instantiateDefault();
      } catch (e) {
        cachedLoad = undefined;
        if (e instanceof WasmJpxError) throw e;
        throw new WasmJpxError('WASM_LOAD_FAILED', e instanceof Error ? e.message : String(e));
      }
    })();
  }
  return cachedLoad;
}
