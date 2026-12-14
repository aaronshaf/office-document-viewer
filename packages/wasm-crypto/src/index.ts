export type WasmCryptoErrorCode =
  | 'INVALID_ARGS'
  | 'CRYPTO_ERROR'
  | 'INVALID_PADDING'
  | 'AUTH_FAILED'
  | 'WASM_LOAD_FAILED';

export class WasmCryptoError extends Error {
  readonly code: WasmCryptoErrorCode;

  constructor(code: WasmCryptoErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'WasmCryptoError';
    this.code = code;
  }
}

export type Pbkdf2Hash = 'sha1' | 'sha256' | 'sha512';

const PBKDF2_HASH_ID: Record<Pbkdf2Hash, number> = {
  sha1: 1,
  sha256: 2,
  sha512: 3,
};

export type OdfCipherAlgorithm = 'blowfish-cfb' | 'aes256-cbc' | 'aes256-gcm';

export type OdfStartKeyHash = 'sha1' | 'sha256';

export type OdfKeyDerivation =
  | {
      readonly kind: 'pbkdf2';
      readonly iterations: number;
      readonly keySize: number;
    }
  | {
      readonly kind: 'argon2id';
      readonly iterations: number;
      readonly memoryKiB: number;
      readonly lanes: number;
      readonly keySize: number;
    };

export interface DecryptOdfStreamParams {
  readonly password: string;
  readonly salt: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly cipher: OdfCipherAlgorithm;
  /** IV (Blowfish 8 B, CBC 16 B) or GCM nonce (12 B). */
  readonly iv: Uint8Array;
  readonly startKeyHash?: OdfStartKeyHash;
  readonly keyDerivation: OdfKeyDerivation;
  readonly checksum?: Uint8Array;
  readonly checksumType?: string;
  readonly unpadPkcs7?: boolean;
}

interface WasmExports {
  readonly memory: WebAssembly.Memory;
  readonly alloc: (len: number) => number;
  readonly dealloc: (ptr: number, len: number) => void;
  readonly derive_argon2id: (
    pwPtr: number,
    pwLen: number,
    saltPtr: number,
    saltLen: number,
    iterations: number,
    memoryKib: number,
    lanes: number,
    outPtr: number,
    outLen: number,
  ) => number;
  readonly derive_pbkdf2: (
    hashId: number,
    pwPtr: number,
    pwLen: number,
    saltPtr: number,
    saltLen: number,
    iterations: number,
    outPtr: number,
    outLen: number,
  ) => number;
  readonly decrypt_blowfish_cfb: (
    keyPtr: number,
    keyLen: number,
    ivPtr: number,
    ivLen: number,
    ctPtr: number,
    ctLen: number,
    outPtr: number,
    outLen: number,
  ) => number;
  readonly decrypt_aes256_cbc: (
    keyPtr: number,
    keyLen: number,
    ivPtr: number,
    ivLen: number,
    ctPtr: number,
    ctLen: number,
    unpadPkcs7: number,
    outPtr: number,
    outLen: number,
  ) => number;
  readonly decrypt_aes256_gcm: (
    keyPtr: number,
    keyLen: number,
    noncePtr: number,
    nonceLen: number,
    ctPtr: number,
    ctLen: number,
    outPtr: number,
    outLen: number,
  ) => number;
  readonly sha1_hash: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
  readonly sha256_hash: (inPtr: number, inLen: number, outPtr: number, outLen: number) => number;
}

export interface WasmCryptoModule {
  readonly memory: WebAssembly.Memory;
  withWasmBuffer<T>(
    bytes: Uint8Array,
    fn: (ptr: number, len: number) => T,
    options?: { zeroBeforeFree?: boolean },
  ): T;
  deriveArgon2id(params: {
    password: Uint8Array;
    salt: Uint8Array;
    iterations: number;
    memoryKiB: number;
    lanes: number;
    keyLen: number;
  }): Uint8Array;
  derivePbkdf2(params: {
    password: Uint8Array;
    salt: Uint8Array;
    iterations: number;
    keyLen: number;
    hash: Pbkdf2Hash;
  }): Uint8Array;
  decryptBlowfishCfb(params: { key: Uint8Array; iv: Uint8Array; ciphertext: Uint8Array }): Uint8Array;
  decryptAes256Cbc(params: {
    key: Uint8Array;
    iv: Uint8Array;
    ciphertext: Uint8Array;
    unpadPkcs7?: boolean;
  }): Uint8Array;
  decryptAes256Gcm(params: {
    key: Uint8Array;
    nonce: Uint8Array;
    ciphertextWithTag: Uint8Array;
  }): Uint8Array;
  sha1(data: Uint8Array): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  decryptOdfStream(params: DecryptOdfStreamParams): Uint8Array;
}

function wasmErrorFromCode(code: number): WasmCryptoError {
  switch (code) {
    case -1:
      return new WasmCryptoError('INVALID_ARGS');
    case -2:
      return new WasmCryptoError('CRYPTO_ERROR');
    case -3:
      return new WasmCryptoError('INVALID_PADDING');
    case -4:
      return new WasmCryptoError('AUTH_FAILED');
    default:
      return new WasmCryptoError('CRYPTO_ERROR', `unexpected wasm return ${code}`);
  }
}

function utf8Password(password: string): Uint8Array {
  return new TextEncoder().encode(password);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i]! ^ b[i]!);
  }
  return diff === 0;
}

function normalizeChecksumType(type: string): 'sha1-1k' | 'sha256-1k' | 'sha256' | 'unknown' {
  const t = type.trim().toLowerCase();
  if (t === 'sha1/1k' || t.endsWith('#sha1-1k') || t === 'sha1-1k') return 'sha1-1k';
  if (t === 'sha256/1k' || t.endsWith('#sha256-1k') || t === 'sha256-1k') return 'sha256-1k';
  if (t === 'sha256' || t.endsWith('#sha256')) return 'sha256';
  return 'unknown';
}

function createModule(exports: WasmExports): WasmCryptoModule {
  const memory = exports.memory;

  const readCopy = (ptr: number, len: number): Uint8Array => {
    const view = new Uint8Array(memory.buffer, ptr, len);
    return new Uint8Array(view);
  };

  const zeroAt = (ptr: number, len: number): void => {
    if (len === 0) return;
    new Uint8Array(memory.buffer, ptr, len).fill(0);
  };

  const withWasmBuffer = <T>(
    bytes: Uint8Array,
    fn: (ptr: number, len: number) => T,
    options?: { zeroBeforeFree?: boolean },
  ): T => {
    const len = bytes.length;
    if (len === 0) {
      return fn(0, 0);
    }
    const ptr = exports.alloc(len);
    if (ptr === 0) {
      throw new WasmCryptoError('INVALID_ARGS', 'wasm alloc failed');
    }
    try {
      new Uint8Array(memory.buffer, ptr, len).set(bytes);
      return fn(ptr, len);
    } finally {
      if (options?.zeroBeforeFree) {
        zeroAt(ptr, len);
      }
      exports.dealloc(ptr, len);
    }
  };

  const withWasmScratch = <T>(
    len: number,
    fn: (ptr: number) => T,
    options?: { zeroBeforeFree?: boolean },
  ): T => {
    if (len === 0) {
      return fn(0);
    }
    const ptr = exports.alloc(len);
    if (ptr === 0) {
      throw new WasmCryptoError('INVALID_ARGS', 'wasm alloc failed');
    }
    try {
      return fn(ptr);
    } finally {
      if (options?.zeroBeforeFree) {
        zeroAt(ptr, len);
      }
      exports.dealloc(ptr, len);
    }
  };

  const ensureOk = (code: number): number => {
    if (code < 0) throw wasmErrorFromCode(code);
    return code;
  };

  const module: WasmCryptoModule = {
    memory,
    withWasmBuffer,

    deriveArgon2id({ password, salt, iterations, memoryKiB, lanes, keyLen }) {
      return withWasmScratch(
        keyLen,
        (outPtr) =>
          withWasmBuffer(password, (pwPtr, pwLen) =>
            withWasmBuffer(salt, (saltPtr, saltLen) => {
              const n = ensureOk(
                exports.derive_argon2id(
                  pwPtr,
                  pwLen,
                  saltPtr,
                  saltLen,
                  iterations,
                  memoryKiB,
                  lanes,
                  outPtr,
                  keyLen,
                ),
              );
              return readCopy(outPtr, n);
            }),
          ),
        { zeroBeforeFree: true },
      );
    },

    derivePbkdf2({ password, salt, iterations, keyLen, hash }) {
      const hashId = PBKDF2_HASH_ID[hash];
      return withWasmScratch(
        keyLen,
        (outPtr) =>
          withWasmBuffer(password, (pwPtr, pwLen) =>
            withWasmBuffer(salt, (saltPtr, saltLen) => {
              const n = ensureOk(
                exports.derive_pbkdf2(
                  hashId,
                  pwPtr,
                  pwLen,
                  saltPtr,
                  saltLen,
                  iterations,
                  outPtr,
                  keyLen,
                ),
              );
              return readCopy(outPtr, n);
            }),
          ),
        { zeroBeforeFree: true },
      );
    },

    decryptBlowfishCfb({ key, iv, ciphertext }) {
      const outLen = ciphertext.length;
      return withWasmScratch(outLen, (outPtr) =>
        withWasmBuffer(key, (keyPtr, keyLen) =>
          withWasmBuffer(iv, (ivPtr, ivLen) =>
            withWasmBuffer(ciphertext, (ctPtr, ctLen) => {
              const n = ensureOk(
                exports.decrypt_blowfish_cfb(
                  keyPtr,
                  keyLen,
                  ivPtr,
                  ivLen,
                  ctPtr,
                  ctLen,
                  outPtr,
                  outLen,
                ),
              );
              return readCopy(outPtr, n);
            }),
          ),
        ),
        { zeroBeforeFree: true },
      );
    },

    decryptAes256Cbc({ key, iv, ciphertext, unpadPkcs7 = true }) {
      const outLen = ciphertext.length;
      return withWasmScratch(outLen, (outPtr) =>
        withWasmBuffer(key, (keyPtr, keyLen) =>
          withWasmBuffer(iv, (ivPtr, ivLen) =>
            withWasmBuffer(ciphertext, (ctPtr, ctLen) => {
              const n = ensureOk(
                exports.decrypt_aes256_cbc(
                  keyPtr,
                  keyLen,
                  ivPtr,
                  ivLen,
                  ctPtr,
                  ctLen,
                  unpadPkcs7 ? 1 : 0,
                  outPtr,
                  outLen,
                ),
              );
              return readCopy(outPtr, n);
            }),
          ),
        ),
        { zeroBeforeFree: true },
      );
    },

    decryptAes256Gcm({ key, nonce, ciphertextWithTag }) {
      const outLen = Math.max(0, ciphertextWithTag.length - 16);
      return withWasmScratch(outLen, (outPtr) =>
        withWasmBuffer(key, (keyPtr, keyLen) =>
          withWasmBuffer(nonce, (noncePtr, nonceLen) =>
            withWasmBuffer(ciphertextWithTag, (ctPtr, ctLen) => {
              const n = ensureOk(
                exports.decrypt_aes256_gcm(
                  keyPtr,
                  keyLen,
                  noncePtr,
                  nonceLen,
                  ctPtr,
                  ctLen,
                  outPtr,
                  outLen,
                ),
              );
              return readCopy(outPtr, n);
            }),
          ),
        ),
        { zeroBeforeFree: true },
      );
    },

    sha1(data) {
      const outLen = 20;
      return withWasmScratch(outLen, (outPtr) =>
        withWasmBuffer(data, (inPtr, inLen) => {
          const n = ensureOk(exports.sha1_hash(inPtr, inLen, outPtr, outLen));
          return readCopy(outPtr, n);
        }),
      );
    },

    sha256(data) {
      const outLen = 32;
      return withWasmScratch(outLen, (outPtr) =>
        withWasmBuffer(data, (inPtr, inLen) => {
          const n = ensureOk(exports.sha256_hash(inPtr, inLen, outPtr, outLen));
          return readCopy(outPtr, n);
        }),
      );
    },

    decryptOdfStream(params) {
      const passwordBytes = utf8Password(params.password);
      const startKeyHash = params.startKeyHash ?? 'sha1';
      const startKey =
        startKeyHash === 'sha256'
          ? module.sha256(passwordBytes)
          : module.sha1(passwordBytes);

      let cipherKey: Uint8Array;
      const kdf = params.keyDerivation;
      if (kdf.kind === 'pbkdf2') {
        cipherKey = module.derivePbkdf2({
          password: startKey,
          salt: params.salt,
          iterations: kdf.iterations,
          keyLen: kdf.keySize,
          hash: 'sha1',
        });
      } else {
        cipherKey = module.deriveArgon2id({
          password: startKey,
          salt: params.salt,
          iterations: kdf.iterations,
          memoryKiB: kdf.memoryKiB,
          lanes: kdf.lanes,
          keyLen: kdf.keySize,
        });
      }

      let plain: Uint8Array;
      switch (params.cipher) {
        case 'blowfish-cfb':
          plain = module.decryptBlowfishCfb({
            key: cipherKey,
            iv: params.iv,
            ciphertext: params.ciphertext,
          });
          break;
        case 'aes256-cbc':
          plain = module.decryptAes256Cbc({
            key: cipherKey,
            iv: params.iv,
            ciphertext: params.ciphertext,
            unpadPkcs7: params.unpadPkcs7 ?? true,
          });
          break;
        case 'aes256-gcm':
          plain = module.decryptAes256Gcm({
            key: cipherKey,
            nonce: params.iv,
            ciphertextWithTag: params.ciphertext,
          });
          break;
        default: {
          const _exhaustive: never = params.cipher;
          throw new WasmCryptoError('INVALID_ARGS', `unknown cipher ${_exhaustive as string}`);
        }
      }

      if (params.checksum !== undefined && params.checksumType !== undefined) {
        const mode = normalizeChecksumType(params.checksumType);
        const sample = plain.subarray(0, Math.min(1024, plain.length));
        let digest: Uint8Array;
        if (mode === 'sha1-1k') {
          digest = module.sha1(sample);
        } else if (mode === 'sha256-1k' || mode === 'sha256') {
          digest = module.sha256(mode === 'sha256' ? plain : sample);
        } else {
          throw new WasmCryptoError('INVALID_ARGS', `unsupported checksum type: ${params.checksumType}`);
        }
        if (!timingSafeEqual(digest, params.checksum)) {
          throw new WasmCryptoError('CRYPTO_ERROR', 'ODF stream checksum mismatch (wrong password?)');
        }
      }

      return plain;
    },
  };

  return module;
}

function isNodeLike(): boolean {
  return (
    typeof process !== 'undefined' &&
    (process.versions?.node !== undefined || process.versions?.bun !== undefined)
  );
}

async function loadDefaultWasmBytes(): Promise<Uint8Array> {
  const url = new URL('../wasm/odv_wasm_crypto.wasm', import.meta.url);
  if (isNodeLike()) {
    const { readFile } = await import('node:fs/promises');
    return readFile(url);
  }
  const res = await fetch(url);
  if (!res.ok) {
    throw new WasmCryptoError('WASM_LOAD_FAILED', `fetch wasm failed: ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

function wasmInstance(
  outcome: WebAssembly.Instance | WebAssembly.WebAssemblyInstantiatedSource,
): WebAssembly.Instance {
  if ('instance' in outcome && outcome.instance !== undefined) {
    return outcome.instance;
  }
  return outcome as WebAssembly.Instance;
}

async function instantiateFromBytes(bytes: Uint8Array): Promise<WasmCryptoModule> {
  const outcome = await WebAssembly.instantiate(bytes, { env: {} });
  const ex = wasmInstance(outcome).exports as unknown as WasmExports;
  if (!ex.memory || typeof ex.alloc !== 'function') {
    throw new WasmCryptoError('WASM_LOAD_FAILED', 'invalid odv_wasm_crypto exports');
  }
  return createModule(ex);
}

async function instantiateDefault(): Promise<WasmCryptoModule> {
  const url = new URL('../wasm/odv_wasm_crypto.wasm', import.meta.url);
  if (!isNodeLike() && typeof WebAssembly.instantiateStreaming === 'function') {
    try {
      const compiled = await WebAssembly.instantiateStreaming(fetch(url), { env: {} });
      const ex = compiled.instance.exports as unknown as WasmExports;
      if (ex.memory && typeof ex.alloc === 'function') {
        return createModule(ex);
      }
    } catch {
      /* fall back to arrayBuffer path */
    }
  }
  return instantiateFromBytes(await loadDefaultWasmBytes());
}

let cachedLoad: Promise<WasmCryptoModule> | undefined;

/**
 * Lazily instantiates a singleton WASM crypto module. Importing this package does
 * not load any WASM bytes until this function is called.
 */
export async function loadWasmCrypto(wasmBytes?: Uint8Array): Promise<WasmCryptoModule> {
  if (!cachedLoad) {
    cachedLoad = (async () => {
      try {
        if (wasmBytes !== undefined) {
          return instantiateFromBytes(wasmBytes);
        }
        return instantiateDefault();
      } catch (e) {
        cachedLoad = undefined;
        if (e instanceof WasmCryptoError) throw e;
        throw new WasmCryptoError('WASM_LOAD_FAILED', e instanceof Error ? e.message : String(e));
      }
    })();
  }
  return cachedLoad;
}

/** Delegates to `module.withWasmBuffer` (alloc → fn → zero? → dealloc). */
export function withWasmBuffer<T>(
  module: WasmCryptoModule,
  bytes: Uint8Array,
  fn: (ptr: number, len: number) => T,
  options?: { zeroBeforeFree?: boolean },
): T {
  return module.withWasmBuffer(bytes, fn, options);
}