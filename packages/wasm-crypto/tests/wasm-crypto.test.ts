import { createCipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, beforeAll } from 'vitest';

import {
  loadWasmCrypto,
  WasmCryptoError,
  type WasmCryptoModule,
} from '@office-document-viewer/wasm-crypto';

const wasmPath = fileURLToPath(new URL('../wasm/odv_wasm_crypto.wasm', import.meta.url));

function hex(hexString: string): Uint8Array {
  const out = new Uint8Array(hexString.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hexString.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function hexStr(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const wasmBytes = ((): Uint8Array | undefined => {
  try {
    return readFileSync(wasmPath);
  } catch {
    return undefined;
  }
})();

describe.skipIf(wasmBytes === undefined)('@office-document-viewer/wasm-crypto', () => {
  let mod: WasmCryptoModule;

  beforeAll(async () => {
    mod = await loadWasmCrypto(wasmBytes!);
  });

  it('Argon2id matches the Rust ABI vector and differs on wrong password', () => {
    const salt = new TextEncoder().encode('somesalt1234');
    const password = new TextEncoder().encode('password');
    const key = mod.deriveArgon2id({
      password,
      salt,
      iterations: 2,
      memoryKiB: 64,
      lanes: 2,
      keyLen: 32,
    });
    expect(hexStr(key)).toBe('51fee8b6be61ac5f9ff8d83793faaeb177945ed1598605b24c51dc59ed685897');

    const wrong = mod.deriveArgon2id({
      password: new TextEncoder().encode('wrong'),
      salt,
      iterations: 2,
      memoryKiB: 64,
      lanes: 2,
      keyLen: 32,
    });
    expect(hexStr(wrong)).not.toBe(hexStr(key));
  });

  it('PBKDF2-HMAC-SHA1 RFC 6070 vector and PBKDF2-HMAC-SHA256 vector', () => {
    const password = new TextEncoder().encode('password');
    const salt = new TextEncoder().encode('salt');
    const sha1 = mod.derivePbkdf2({
      password,
      salt,
      iterations: 1,
      keyLen: 20,
      hash: 'sha1',
    });
    expect(hexStr(sha1)).toBe('0c60c80f961f0e71f3a9b524af6012062fe037a6');

    const sha256 = mod.derivePbkdf2({
      password,
      salt,
      iterations: 1,
      keyLen: 32,
      hash: 'sha256',
    });
    expect(hexStr(sha256)).toBe('120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b');
  });

  it('AES-256-CBC decrypt round-trip via Node and rejects bad PKCS#7', () => {
    const key = randomBytes(32);
    const iv = randomBytes(16);
    const plain = Buffer.from('deflate-like compressed payload!!!!');
    const enc = createCipheriv('aes-256-cbc', key, iv);
    const ct = Buffer.concat([enc.update(plain), enc.final()]);

    const out = mod.decryptAes256Cbc({
      key: new Uint8Array(key),
      iv: new Uint8Array(iv),
      ciphertext: new Uint8Array(ct),
      unpadPkcs7: true,
    });
    expect(Buffer.from(out).toString('utf8')).toBe(plain.toString('utf8'));

    const bad = new Uint8Array(ct);
    bad[bad.length - 1] ^= 0xff;
    expect(() =>
      mod.decryptAes256Cbc({
        key: new Uint8Array(key),
        iv: new Uint8Array(iv),
        ciphertext: bad,
        unpadPkcs7: true,
      }),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_PADDING' } satisfies Partial<WasmCryptoError>));
  });

  it('AES-256-GCM decrypt round-trip and rejects tampered tag', () => {
    const key = randomBytes(32);
    const nonce = randomBytes(12);
    const plain = Buffer.from('secret gcm payload');
    const enc = createCipheriv('aes-256-gcm', key, nonce);
    const ct = Buffer.concat([enc.update(plain), enc.final(), enc.getAuthTag()]);

    const out = mod.decryptAes256Gcm({
      key: new Uint8Array(key),
      nonce: new Uint8Array(nonce),
      ciphertextWithTag: new Uint8Array(ct),
    });
    expect(Buffer.from(out).toString('utf8')).toBe(plain.toString('utf8'));

    const tampered = new Uint8Array(ct);
    tampered[tampered.length - 1] ^= 0x01;
    expect(() =>
      mod.decryptAes256Gcm({
        key: new Uint8Array(key),
        nonce: new Uint8Array(nonce),
        ciphertextWithTag: tampered,
      }),
    ).toThrowError(expect.objectContaining({ code: 'AUTH_FAILED' } satisfies Partial<WasmCryptoError>));
  });

  it('Blowfish-128 CFB decrypt matches Rust round-trip vector', () => {
    const key = new Uint8Array(16).fill(0x42);
    const iv = new Uint8Array(8).fill(7);
    const plain = new Uint8Array(37);
    for (let i = 0; i < plain.length; i++) plain[i] = i;
    const ct = hex(
      '9f3c8fd10b4ad822466b812686320b855d6de69466d74820e952baefd2c45f1793e7e375af',
    );

    const out = mod.decryptBlowfishCfb({ key, iv, ciphertext: ct });
    expect(out).toEqual(plain);
  });

  it('SHA-1 and SHA-256 known vectors', () => {
    expect(hexStr(mod.sha1(new Uint8Array()))).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
    expect(hexStr(mod.sha1(new TextEncoder().encode('abc')))).toBe(
      'a9993e364706816aba3e25717850c26c9cd0d89d',
    );
    expect(hexStr(mod.sha256(new Uint8Array()))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(hexStr(mod.sha256(new TextEncoder().encode('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('decryptOdfStream AES-256-GCM + Argon2id (ODF 1.4 style)', () => {
    const password = 'odf14-test-pass';
    const salt = randomBytes(16);
    const nonce = randomBytes(12);
    const compressed = Buffer.from('x\x9c\r\xc0\x00\x01\x00\x00\x10\x00\xf0\xffhello-odf-14', 'binary');

    const startKey = mod.sha256(new TextEncoder().encode(password));
    const cipherKey = mod.deriveArgon2id({
      password: startKey,
      salt: new Uint8Array(salt),
      iterations: 2,
      memoryKiB: 256,
      lanes: 1,
      keyLen: 32,
    });

    const enc = createCipheriv('aes-256-gcm', Buffer.from(cipherKey), nonce);
    const ct = Buffer.concat([enc.update(compressed), enc.final(), enc.getAuthTag()]);

    const plain = mod.decryptOdfStream({
      password,
      salt: new Uint8Array(salt),
      ciphertext: new Uint8Array(ct),
      cipher: 'aes256-gcm',
      iv: new Uint8Array(nonce),
      startKeyHash: 'sha256',
      keyDerivation: { kind: 'argon2id', iterations: 2, memoryKiB: 256, lanes: 1, keySize: 32 },
    });
    expect(Buffer.from(plain)).toEqual(compressed);

    expect(() =>
      mod.decryptOdfStream({
        password: 'wrong-password',
        salt: new Uint8Array(salt),
        ciphertext: new Uint8Array(ct),
        cipher: 'aes256-gcm',
        iv: new Uint8Array(nonce),
        startKeyHash: 'sha256',
        keyDerivation: { kind: 'argon2id', iterations: 2, memoryKiB: 256, lanes: 1, keySize: 32 },
      }),
    ).toThrowError(expect.objectContaining({ code: 'AUTH_FAILED' } satisfies Partial<WasmCryptoError>));
  });

  it('decryptOdfStream AES-256-CBC + PBKDF2 + SHA256/1K checksum (ODF 1.2/1.3 style)', () => {
    const password = 'odf13-pass';
    const salt = randomBytes(8);
    const iv = randomBytes(16);
    const compressed = Buffer.alloc(200, 0x78);
    compressed.write('odf13-payload', 32, 'utf8');

    const startKey = mod.sha256(new TextEncoder().encode(password));
    const cipherKey = mod.derivePbkdf2({
      password: startKey,
      salt: new Uint8Array(salt),
      iterations: 1024,
      keyLen: 32,
      hash: 'sha1',
    });

    const enc = createCipheriv('aes-256-cbc', Buffer.from(cipherKey), iv);
    const ct = Buffer.concat([enc.update(compressed), enc.final()]);

    const checksumSample = new Uint8Array(compressed.subarray(0, Math.min(1024, compressed.length)));
    const checksum = mod.sha256(checksumSample);

    const plain = mod.decryptOdfStream({
      password,
      salt: new Uint8Array(salt),
      ciphertext: new Uint8Array(ct),
      cipher: 'aes256-cbc',
      iv: new Uint8Array(iv),
      startKeyHash: 'sha256',
      keyDerivation: { kind: 'pbkdf2', iterations: 1024, keySize: 32 },
      checksum,
      checksumType: 'SHA256/1K',
    });
    expect(Buffer.from(plain)).toEqual(compressed);

    expect(() =>
      mod.decryptOdfStream({
        password: 'bad',
        salt: new Uint8Array(salt),
        ciphertext: new Uint8Array(ct),
        cipher: 'aes256-cbc',
        iv: new Uint8Array(iv),
        startKeyHash: 'sha256',
        keyDerivation: { kind: 'pbkdf2', iterations: 1024, keySize: 32 },
        checksum,
        checksumType: 'SHA256/1K',
      }),
    ).toThrow(WasmCryptoError);
  });
});