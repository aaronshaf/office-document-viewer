export type WasmCryptoErrorCode = 'INVALID_ARGS' | 'CRYPTO_ERROR' | 'INVALID_PADDING' | 'AUTH_FAILED' | 'WASM_LOAD_FAILED';
export declare class WasmCryptoError extends Error {
    readonly code: WasmCryptoErrorCode;
    constructor(code: WasmCryptoErrorCode, message?: string);
}
export type Pbkdf2Hash = 'sha1' | 'sha256' | 'sha512';
export type OdfCipherAlgorithm = 'blowfish-cfb' | 'aes256-cbc' | 'aes256-gcm';
export type OdfStartKeyHash = 'sha1' | 'sha256';
export type OdfKeyDerivation = {
    readonly kind: 'pbkdf2';
    readonly iterations: number;
    readonly keySize: number;
} | {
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
export interface WasmCryptoModule {
    readonly memory: WebAssembly.Memory;
    withWasmBuffer<T>(bytes: Uint8Array, fn: (ptr: number, len: number) => T, options?: {
        zeroBeforeFree?: boolean;
    }): T;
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
    decryptBlowfishCfb(params: {
        key: Uint8Array;
        iv: Uint8Array;
        ciphertext: Uint8Array;
    }): Uint8Array;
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
/**
 * Lazily instantiates a singleton WASM crypto module. Importing this package does
 * not load any WASM bytes until this function is called.
 */
export declare function loadWasmCrypto(wasmBytes?: Uint8Array): Promise<WasmCryptoModule>;
/** Delegates to `module.withWasmBuffer` (alloc → fn → zero? → dealloc). */
export declare function withWasmBuffer<T>(module: WasmCryptoModule, bytes: Uint8Array, fn: (ptr: number, len: number) => T, options?: {
    zeroBeforeFree?: boolean;
}): T;
//# sourceMappingURL=index.d.ts.map