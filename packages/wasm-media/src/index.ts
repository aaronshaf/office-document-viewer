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
  readonly decode_wmf_to_svg: (ptr: number, len: number) => number;
  readonly decode_jbig2_to_png: (ptr: number, len: number) => number;
  readonly probe_jpx_header_json: (ptr: number, len: number) => number;
  readonly wrap_cff_to_otf: (ptr: number, len: number) => number;
  readonly unwrap_eot_to_ttf: (ptr: number, len: number) => number;
  readonly cff_glyph_names_json: (ptr: number, len: number) => number;
  readonly type1_glyph_info_json: (ptr: number, len: number) => number;
  readonly wrap_type1_to_otf: (ptr: number, len: number) => number;
  readonly decode_ccitt_to_png: (ptr: number, len: number) => number;
}

/** Glyph names (or `cid:N` strings for CID-keyed CFF) of a raw CFF font, indexed by GID. */
export interface CffCharset {
  /** `true` for CID-keyed CFF (`CIDFontType0C`): `glyphs[gid]` is `"cid:<n>"`. */
  readonly isCid: boolean;
  readonly numGlyphs: number;
  /** `glyphs[gid]` is the glyph name (`".notdef"` at 0) or `"cid:<n>"`. */
  readonly glyphs: readonly string[];
}

export interface WrapCffToOtfOptions {
  /** Raw CFF v1 bytes (PDF `/FontFile3` `Type1C` or `CIDFontType0C`). */
  readonly cffBytes: Uint8Array;
  /** `[unicodeCodepoint, gid]` pairs for the synthesized `cmap`. */
  readonly mappings: readonly (readonly [number, number])[];
  /** Advance widths in 1/1000 em, indexed by GID. */
  readonly widths?: readonly number[];
  readonly bold?: boolean;
  readonly italic?: boolean;
  /** 1/1000 em; defaults to 800. */
  readonly ascender?: number;
  /** 1/1000 em, `<= 0`; defaults to -200. */
  readonly descender?: number;
  /** Advance width in 1/1000 em for a synthetic blank `U+0020` (`/space`) glyph if unmapped. */
  readonly spaceWidth?: number;
}

/** Glyph table of an Adobe Type 1 font program (`/FontFile`, PFA or PFB), as converted to CFF. */
export interface Type1Info {
  /** PostScript `/FontName`, possibly with a subset tag (`ABCDEF+Name`). */
  readonly fontName: string;
  readonly numGlyphs: number;
  /** `glyphs[gid]` is the glyph name; `".notdef"` is always GID 0. */
  readonly glyphs: readonly string[];
  /** Built-in encoding: character code → glyph name (only glyphs that exist; `.notdef` omitted). */
  readonly encoding: Readonly<Record<number, string>>;
  /** Advance widths in 1/1000 em, indexed by GID. */
  readonly widths1000: readonly number[];
}

export interface WrapType1ToOtfMeta {
  /** PDF `/Length1` (cleartext length): only used when no `eexec` token can be located. */
  readonly length1?: number;
  /** PDF `/Length2` (encrypted length); advisory, the encrypted section is delimited structurally. */
  readonly length2?: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  /** 1/1000 em; defaults to 800. */
  readonly ascender?: number;
  /** 1/1000 em, `<= 0`; defaults to -200. */
  readonly descender?: number;
  /** Advance width in 1/1000 em for a synthetic blank `U+0020` (`/space`) glyph if unmapped. */
  readonly spaceWidth?: number;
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

/** Decode parameters for ITU-T T.4 / T.6 (`CCITTFaxDecode`) streams. */
export interface CcittDecodeParams {
  /** Pixel width of each scanline (`Columns`; defaults to `1728`). */
  readonly columns?: number;
  /** Number of scanlines (`Rows`; `0` or omitted infers rows up to RTC/EOFB or EOF). */
  readonly rows?: number;
  /** Coding mode (`K`: `< 0` Group 4 MMR, `0` Group 3 1D MH, `> 0` Group 3 2D MR; defaults to `0`). */
  readonly k?: number;
  /** Flip output polarity (`BlackIs1`; defaults to `false`). */
  readonly blackIs1?: boolean;
  /** Byte-align each encoded scanline (`EncodedByteAlign`; defaults to `false`). */
  readonly encodedByteAlign?: boolean;
  /** Require EOL markers before scanlines (`EndOfLine`; defaults to `false`). */
  readonly endOfLine?: boolean;
  /** Stop at RTC/EOFB (`EndOfBlock`; defaults to `true`). */
  readonly endOfBlock?: boolean;
}

export interface WasmMediaModule {
  readonly memory: WebAssembly.Memory;
  /** Decode the first image of a baseline TIFF to PNG bytes. */
  decodeTiffToPng(bytes: Uint8Array): Uint8Array;
  /** Convert the EMF+ records embedded in an EMF file to a safe SVG string. */
  decodeEmfPlusToSvg(bytes: Uint8Array): string;
  /** Convert an Aldus Placeable or standard WMF metafile to a safe SVG string. */
  decodeWmfToSvg(bytes: Uint8Array): string;
  /** Decode a JBIG2 stream (plus optional PDF `JBIG2Globals`) into an 8-bit grayscale PNG. */
  decodeJbig2ToPng(bytes: Uint8Array, globals?: Uint8Array): Uint8Array;
  /** Decode an ITU-T T.4 / T.6 CCITT fax stream into an 8-bit grayscale PNG. */
  decodeCcittToPng(bytes: Uint8Array, params?: CcittDecodeParams): Uint8Array;
  /** Probe JP2 / J2K codestream header metadata without decoding wavelets. */
  probeJpxHeader(bytes: Uint8Array): JpxHeader;
  /** Decode the glyph names (or CIDs) of every GID in a raw CFF v1 font. */
  extractCffCharset(cffBytes: Uint8Array): CffCharset;
  /** Wrap a raw CFF v1 stream into an OTS-valid OpenType (`OTTO`) font loadable via `FontFace`. */
  wrapCffToOtf(options: WrapCffToOtfOptions): Uint8Array;
  /**
   * Parse an Adobe Type 1 font program (raw PDF `/FontFile` stream, PFA or PFB) and list its glyphs.
   * GIDs match those of the font produced by {@link WasmMediaModule.wrapType1ToOtf}.
   * Returns `null` if the input is not a usable Type 1 font.
   */
  extractType1Info(type1Bytes: Uint8Array): Type1Info | null;
  /**
   * Convert a Type 1 font to CFF (Type 2 charstrings) and wrap it into an OTS-valid `OTTO` font
   * loadable via `FontFace`. `mappings` are `[unicodeCodepoint, gid]` pairs using the GIDs of
   * {@link WasmMediaModule.extractType1Info}; `widths1000` (1/1000 em, by GID) override the widths
   * recorded in the font wherever non-zero. Returns `null` if the input is not a usable Type 1 font.
   */
  wrapType1ToOtf(
    type1Bytes: Uint8Array,
    mappings: readonly (readonly [number, number])[],
    widths1000?: readonly number[],
    meta?: WrapType1ToOtfMeta,
  ): Uint8Array | null;
  /** Unwrap a PPTX `.fntdata` (EOT) font to its SFNT bytes; SFNT input passes through. */
  unwrapEotToTtf(bytes: Uint8Array): Uint8Array;
}

/** Cheap pure-JS check for a TIFF header (`II*\0` or `MM\0*`). */
export function isTiffBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const [a, b, c, d] = [bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!];
  return (a === 0x49 && b === 0x49 && c === 0x2a && d === 0) || (a === 0x4d && b === 0x4d && c === 0 && d === 0x2a);
}

/** Cheap pure-JS check for an Aldus Placeable (`0x9AC6CDD7`) or standard (`mtType=1|2, mtHeaderSize>=9`) WMF header. */
export function isWmfBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 18) return false;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  if (v.getUint32(0, true) === 0x9ac6cdd7) {
    if (bytes.length < 40) return false;
    off = 22;
  }
  const mtType = v.getUint16(off, true);
  const mtHdr = v.getUint16(off + 2, true);
  const mtVer = v.getUint16(off + 4, true);
  return (mtType === 1 || mtType === 2) && mtHdr >= 9 && (mtVer === 0x0100 || mtVer === 0x0300);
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

const clampInt = (v: number | undefined, lo: number, hi: number, dflt: number): number =>
  v === undefined || !Number.isFinite(v) ? dflt : Math.min(hi, Math.max(lo, Math.round(v)));

const packFlags = (bold?: boolean, italic?: boolean, spaceWidth?: number): number => {
  const spaceW =
    spaceWidth !== undefined && Number.isFinite(spaceWidth) && spaceWidth > 0
      ? clampInt(spaceWidth, 1, 16383, 0)
      : 0;
  return (bold ? 1 : 0) | (italic ? 2 : 0) | (spaceW << 2);
};

/** Serialise `wrapCffToOtf` options into the little-endian `CF2O` envelope the WASM engine reads. */
function buildCffEnvelope(o: WrapCffToOtfOptions): Uint8Array {
  const { cffBytes, mappings } = o;
  const widths = o.widths ?? [];
  const out = new Uint8Array(22 + cffBytes.length + mappings.length * 6 + widths.length * 2);
  const v = new DataView(out.buffer);
  out.set([0x43, 0x46, 0x32, 0x4f]); // "CF2O"
  v.setUint16(4, packFlags(o.bold, o.italic, o.spaceWidth), true);
  v.setInt16(6, clampInt(o.ascender, 0, 32767, 0), true);
  v.setInt16(8, clampInt(o.descender, -32768, 0, 0), true);
  v.setUint32(10, cffBytes.length, true);
  v.setUint32(14, mappings.length, true);
  v.setUint32(18, widths.length, true);
  let p = 22;
  out.set(cffBytes, p);
  p += cffBytes.length;
  for (const [cp, gid] of mappings) {
    v.setUint32(p, cp >>> 0, true);
    v.setUint16(p + 4, gid & 0xffff, true);
    p += 6;
  }
  for (const w of widths) {
    v.setUint16(p, clampInt(w, 0, 0xffff, 0), true);
    p += 2;
  }
  return out;
}

/** Serialise `wrapType1ToOtf` arguments into the little-endian `T12O` envelope the WASM engine reads. */
function buildType1Envelope(
  type1Bytes: Uint8Array,
  mappings: readonly (readonly [number, number])[],
  widths: readonly number[],
  meta: WrapType1ToOtfMeta,
): Uint8Array {
  const out = new Uint8Array(30 + type1Bytes.length + mappings.length * 6 + widths.length * 2);
  const v = new DataView(out.buffer);
  out.set([0x54, 0x31, 0x32, 0x4f]); // "T12O"
  v.setUint16(4, packFlags(meta.bold, meta.italic, meta.spaceWidth), true);
  v.setInt16(6, clampInt(meta.ascender, 0, 32767, 0), true);
  v.setInt16(8, clampInt(meta.descender, -32768, 0, 0), true);
  v.setUint32(10, clampInt(meta.length1, 0, 0xffffffff, 0), true);
  v.setUint32(14, clampInt(meta.length2, 0, 0xffffffff, 0), true);
  v.setUint32(18, type1Bytes.length, true);
  v.setUint32(22, mappings.length, true);
  v.setUint32(26, widths.length, true);
  let p = 30;
  out.set(type1Bytes, p);
  p += type1Bytes.length;
  for (const [cp, gid] of mappings) {
    v.setUint32(p, cp >>> 0, true);
    v.setUint16(p + 4, gid & 0xffff, true);
    p += 6;
  }
  for (const w of widths) {
    v.setUint16(p, clampInt(w, 0, 0xffff, 0), true);
    p += 2;
  }
  return out;
}

/** Serialise JBIG2 stream + optional `JBIG2Globals` into the `JB2E` envelope. */
function buildJbig2Envelope(bytes: Uint8Array, globals?: Uint8Array): Uint8Array {
  if (bytes.length === 0) throw new WasmMediaError('INVALID_ARGS', 'empty input');
  const g = globals ?? new Uint8Array(0);
  const out = new Uint8Array(8 + g.length + bytes.length);
  out.set([0x4a, 0x42, 0x32, 0x45]); // "JB2E"
  new DataView(out.buffer).setUint32(4, g.length, true);
  out.set(g, 8);
  out.set(bytes, 8 + g.length);
  return out;
}

/** Serialise CCITT stream + decode parameters into the little-endian `CCIT` envelope. */
function buildCcittEnvelope(bytes: Uint8Array, params: CcittDecodeParams): Uint8Array {
  if (bytes.length === 0) throw new WasmMediaError('INVALID_ARGS', 'empty input');
  const columns = clampInt(params.columns, 0, 0x7fffffff, 1728);
  const rows = clampInt(params.rows, 0, 0x7fffffff, 0);
  const k = clampInt(params.k, -0x80000000, 0x7fffffff, 0);
  // Bit 3 disables EndOfBlock so flags=0 matches PDF defaults (EndOfBlock=true).
  const flags =
    (params.blackIs1 ? 1 : 0) |
    (params.encodedByteAlign ? 2 : 0) |
    (params.endOfLine ? 4 : 0) |
    (params.endOfBlock === false ? 8 : 0);
  const out = new Uint8Array(20 + bytes.length);
  const v = new DataView(out.buffer);
  out.set([0x43, 0x43, 0x49, 0x54]); // "CCIT"
  v.setUint32(4, columns, true);
  v.setUint32(8, rows, true);
  v.setInt32(12, k, true);
  v.setUint32(16, flags, true);
  out.set(bytes, 20);
  return out;
}

/** Run a Type 1 engine call; corrupt, unsupported or oversized fonts yield `null` instead of throwing. */
function orNull<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (e) {
    if (e instanceof WasmMediaError && e.code !== 'WASM_LOAD_FAILED') return null;
    throw e;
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
    decodeWmfToSvg: (bytes) => new TextDecoder().decode(run(bytes, ex.decode_wmf_to_svg)),
    decodeJbig2ToPng: (bytes, globals) => run(buildJbig2Envelope(bytes, globals), ex.decode_jbig2_to_png),
    decodeCcittToPng: (bytes, params = {}) => run(buildCcittEnvelope(bytes, params), ex.decode_ccitt_to_png),
    probeJpxHeader: (bytes) => JSON.parse(new TextDecoder().decode(run(bytes, ex.probe_jpx_header_json))) as JpxHeader,
    extractCffCharset: (cffBytes) => {
      const json = JSON.parse(new TextDecoder().decode(run(cffBytes, ex.cff_glyph_names_json))) as {
        cid: boolean;
        numGlyphs: number;
        glyphs: string[];
      };
      return { isCid: json.cid, numGlyphs: json.numGlyphs, glyphs: json.glyphs };
    },
    wrapCffToOtf: (options) => run(buildCffEnvelope(options), ex.wrap_cff_to_otf),
    extractType1Info: (type1Bytes) =>
      orNull(() => {
        const json = JSON.parse(new TextDecoder().decode(run(type1Bytes, ex.type1_glyph_info_json))) as {
          fontName: string;
          numGlyphs: number;
          glyphs: string[];
          encoding: Record<string, string>;
          widths1000: number[];
        };
        const encoding: Record<number, string> = {};
        for (const [code, name] of Object.entries(json.encoding)) encoding[Number(code)] = name;
        return {
          fontName: json.fontName,
          numGlyphs: json.numGlyphs,
          glyphs: json.glyphs,
          encoding,
          widths1000: json.widths1000,
        };
      }),
    wrapType1ToOtf: (type1Bytes, mappings, widths1000 = [], meta = {}) =>
      orNull(() => run(buildType1Envelope(type1Bytes, mappings, widths1000, meta), ex.wrap_type1_to_otf)),
    unwrapEotToTtf: (bytes) => run(bytes, ex.unwrap_eot_to_ttf),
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

let cachedModule: WasmMediaModule | undefined;

function fromInstance(instance: WebAssembly.Instance): WasmMediaModule {
  const ex = instance.exports as unknown as WasmExports;
  if (
    !ex.memory ||
    typeof ex.alloc !== 'function' ||
    typeof ex.decode_tiff_to_png !== 'function' ||
    typeof ex.decode_wmf_to_svg !== 'function' ||
    typeof ex.decode_jbig2_to_png !== 'function' ||
    typeof ex.probe_jpx_header_json !== 'function' ||
    typeof ex.wrap_cff_to_otf !== 'function' ||
    typeof ex.unwrap_eot_to_ttf !== 'function' ||
    typeof ex.cff_glyph_names_json !== 'function' ||
    typeof ex.type1_glyph_info_json !== 'function' ||
    typeof ex.wrap_type1_to_otf !== 'function' ||
    typeof ex.decode_ccitt_to_png !== 'function'
  ) {
    throw new WasmMediaError('WASM_LOAD_FAILED', 'invalid odv_wasm_media exports');
  }
  const mod = createModule(ex);
  cachedModule = mod;
  return mod;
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
 * The already-instantiated module, or `undefined` if neither `loadWasmMedia()`
 * nor `loadWasmMediaSync()` has completed. Zero async overhead.
 */
export function getLoadedWasmMedia(): WasmMediaModule | undefined {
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
 * `../wasm/odv_wasm_media.wasm` next to this file). Returns the cached module
 * when one is already loaded, and `undefined` in browsers or on any failure,
 * so callers can fall back to a pure-JS path.
 */
export function loadWasmMediaSync(): WasmMediaModule | undefined {
  if (cachedModule) return cachedModule;
  if (!isNodeLike()) return undefined;
  try {
    const fs = nodeBuiltin<NodeFs>('node:fs');
    if (!fs) return undefined;
    const bytes = fs.readFileSync(new URL('../wasm/odv_wasm_media.wasm', import.meta.url));
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: {} });
    const mod = fromInstance(instance);
    cachedLoad ??= Promise.resolve(mod);
    return mod;
  } catch {
    return undefined;
  }
}

function requireLoadedOrSync(): WasmMediaModule {
  const mod = getLoadedWasmMedia() ?? loadWasmMediaSync();
  if (!mod) {
    throw new WasmMediaError('WASM_LOAD_FAILED', 'wasm media module not loaded; call loadWasmMedia() first');
  }
  return mod;
}

/** Convert an Aldus Placeable or standard WMF metafile to a safe SVG string. */
export function decodeWmfToSvg(bytes: Uint8Array): string {
  return requireLoadedOrSync().decodeWmfToSvg(bytes);
}

/** Decode a JBIG2 stream (plus optional PDF `JBIG2Globals`) into an 8-bit grayscale PNG. */
export function decodeJbig2ToPng(bytes: Uint8Array, globals?: Uint8Array): Uint8Array {
  return requireLoadedOrSync().decodeJbig2ToPng(bytes, globals);
}

/** Decode an ITU-T T.4 / T.6 CCITT fax stream into an 8-bit grayscale PNG. */
export function decodeCcittToPng(bytes: Uint8Array, params: CcittDecodeParams = {}): Uint8Array {
  return requireLoadedOrSync().decodeCcittToPng(bytes, params);
}

/** Probe JP2 / J2K codestream header metadata without decoding wavelets. */
export function probeJpxHeader(bytes: Uint8Array): JpxHeader {
  return requireLoadedOrSync().probeJpxHeader(bytes);
}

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
