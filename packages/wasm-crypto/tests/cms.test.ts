import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  getLoadedWasmCrypto,
  loadWasmCrypto,
  loadWasmCryptoSync,
  verifyCmsPublicKeySignature,
  verifyPdfCmsSignature,
  type WasmCryptoModule,
} from '@office-document-viewer/wasm-crypto';

const wasmPath = fileURLToPath(new URL('../wasm/odv_wasm_crypto.wasm', import.meta.url));

const OID_SIGNED_DATA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02];
const OID_DATA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01];
const OID_MESSAGE_DIGEST = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x04];
const OID_SHA256 = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];
const OID_SHA384 = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x02];
const OID_SHA512 = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x03];
const OID_SHA1 = [0x2b, 0x0e, 0x03, 0x02, 0x1a];
const OID_MD5 = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x02, 0x05];
const OID_CONTENT_TYPE = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x03];
const OID_RSA_ENCRYPTION = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
const OID_SHA256_WITH_RSA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b];
const OID_ECDSA_WITH_SHA256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const OID_RSA_PSS = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0a];
const OID_CN = [0x55, 0x04, 0x03];
const OID_O = [0x55, 0x04, 0x0a];

function derTlv(tag: number, body: Uint8Array): Uint8Array {
  const len = body.length;
  let lenBytes: number[];
  if (len < 0x80) {
    lenBytes = [len];
  } else if (len <= 0xff) {
    lenBytes = [0x81, len];
  } else if (len <= 0xffff) {
    lenBytes = [0x82, (len >> 8) & 0xff, len & 0xff];
  } else {
    lenBytes = [0x83, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff];
  }
  const out = new Uint8Array(1 + lenBytes.length + len);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(body, 1 + lenBytes.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

const derSeq = (...parts: Uint8Array[]): Uint8Array => derTlv(0x30, concat(...parts));
const derSet = (...parts: Uint8Array[]): Uint8Array => derTlv(0x31, concat(...parts));
const derOid = (oid: readonly number[]): Uint8Array => derTlv(0x06, Uint8Array.from(oid));
const derInt = (val: readonly number[]): Uint8Array => derTlv(0x02, Uint8Array.from(val));
const derOctets = (val: Uint8Array): Uint8Array => derTlv(0x04, val);

function derName(cn?: string, org?: string): Uint8Array {
  const enc = new TextEncoder();
  const rdns: Uint8Array[] = [];
  if (cn !== undefined) {
    rdns.push(derSet(derSeq(derOid(OID_CN), derTlv(0x0c, enc.encode(cn)))));
  }
  if (org !== undefined) {
    rdns.push(derSet(derSeq(derOid(OID_O), derTlv(0x13, enc.encode(org)))));
  }
  return derSeq(...rdns);
}

function derCert(
  serial: number,
  issuer: Uint8Array,
  subject: Uint8Array,
  opts?: {
    spki?: Uint8Array;
    notBeforeUtc?: string;
    notAfterGen?: string;
    sigAlgOid?: readonly number[];
  },
): Uint8Array {
  const algId = derSeq(derOid(opts?.sigAlgOid ?? OID_SHA256_WITH_RSA));
  const enc = new TextEncoder();
  const validity =
    opts?.notBeforeUtc !== undefined && opts?.notAfterGen !== undefined
      ? derSeq(
          derTlv(0x17, enc.encode(opts.notBeforeUtc)),
          derTlv(0x18, enc.encode(opts.notAfterGen)),
        )
      : derSeq();
  const tbs = derSeq(
    derTlv(0xa0, derInt([2])),
    derInt([serial]),
    algId,
    issuer,
    validity,
    subject,
    opts?.spki ?? derSeq(),
  );
  return derSeq(tbs, algId, derTlv(0x03, Uint8Array.of(0)));
}

function derUnsignedInt(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) {
    start += 1;
  }
  const trimmed = bytes.subarray(start);
  if ((trimmed[0]! & 0x80) !== 0) {
    return derTlv(0x02, concat(Uint8Array.of(0), trimmed));
  }
  return derTlv(0x02, trimmed);
}

function p1363ToDerEcdsaSig(p1363: Uint8Array): Uint8Array {
  const half = p1363.length / 2;
  const r = p1363.subarray(0, half);
  const s = p1363.subarray(half);
  return derSeq(derUnsignedInt(r), derUnsignedInt(s));
}

function buildCmsSignedData(opts: {
  digestOid: readonly number[];
  messageDigest?: Uint8Array;
  certs?: readonly Uint8Array[];
  sidIssuer: Uint8Array;
  sidSerial: number;
  padZeroBytes?: number;
  signatureAlgOid?: readonly number[];
  signedAttrsDerSet?: Uint8Array;
  signatureValue?: Uint8Array;
}): Uint8Array {
  const algId = derSeq(derOid(opts.digestOid));
  const encap = derSeq(derOid(OID_DATA));
  const sid = derSeq(opts.sidIssuer, derInt([opts.sidSerial]));
  const sigAlg = derSeq(derOid(opts.signatureAlgOid ?? OID_RSA_ENCRYPTION));

  const siParts: Uint8Array[] = [derInt([1]), sid, algId];
  if (opts.signedAttrsDerSet !== undefined) {
    const implicitAttrs = new Uint8Array(opts.signedAttrsDerSet);
    implicitAttrs[0] = 0xa0;
    siParts.push(implicitAttrs);
  } else if (opts.messageDigest !== undefined) {
    const mdAttr = derSeq(derOid(OID_MESSAGE_DIGEST), derSet(derOctets(opts.messageDigest)));
    siParts.push(derTlv(0xa0, mdAttr));
  }
  siParts.push(sigAlg, derOctets(opts.signatureValue ?? Uint8Array.of(0xca, 0xfe, 0xba, 0xbe)));
  const signerInfos = derSet(derSeq(...siParts));

  const sdParts: Uint8Array[] = [derInt([1]), derSet(algId), encap];
  if (opts.certs !== undefined && opts.certs.length > 0) {
    sdParts.push(derTlv(0xa0, concat(...opts.certs)));
  }
  sdParts.push(signerInfos);
  const signedData = derSeq(...sdParts);
  const contentInfo = derSeq(derOid(OID_SIGNED_DATA), derTlv(0xa0, signedData));
  if (opts.padZeroBytes && opts.padZeroBytes > 0) {
    return concat(contentInfo, new Uint8Array(opts.padZeroBytes));
  }
  return contentInfo;
}

const wasmBytes = ((): Uint8Array | undefined => {
  try {
    return readFileSync(wasmPath);
  } catch {
    return undefined;
  }
})();

describe.skipIf(wasmBytes === undefined)('wasm-crypto CMS SignedData verifier', () => {
  let mod: WasmCryptoModule;

  beforeAll(async () => {
    const sync = loadWasmCryptoSync();
    expect(sync).toBeDefined();
    expect(getLoadedWasmCrypto()).toBe(sync);
    mod = await loadWasmCrypto(wasmBytes!);
  });

  it('verifies SHA-256, SHA-384, SHA-512, and SHA-1 CMS SignedData over /ByteRange', () => {
    const part1 = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<< /Contents <');
    const placeholder = new Uint8Array(64).fill(0x30);
    const part2 = new TextEncoder().encode('> >>\nendobj\n%%EOF\n');
    const pdf = concat(part1, placeholder, part2);
    const byteRange: readonly [number, number, number, number] = [
      0,
      part1.length,
      part1.length + placeholder.length,
      part2.length,
    ];
    const signedBytes = concat(part1, part2);

    const issuer = derName('Demo Issuing CA', 'Example Trust');
    const subject = derName('Jane Doe', 'Acme Signing');
    const caCert = derCert(1, issuer, issuer);
    const leafCert = derCert(9, issuer, subject);

    const cases: Array<{ nodeAlg: string; oid: readonly number[]; label: string }> = [
      { nodeAlg: 'sha256', oid: OID_SHA256, label: 'SHA-256' },
      { nodeAlg: 'sha384', oid: OID_SHA384, label: 'SHA-384' },
      { nodeAlg: 'sha512', oid: OID_SHA512, label: 'SHA-512' },
      { nodeAlg: 'sha1', oid: OID_SHA1, label: 'SHA-1' },
    ];

    for (const c of cases) {
      const digest = new Uint8Array(createHash(c.nodeAlg).update(signedBytes).digest());
      const cms = buildCmsSignedData({
        digestOid: c.oid,
        messageDigest: digest,
        certs: [caCert, leafCert],
        sidIssuer: issuer,
        sidSerial: 9,
        padZeroBytes: 32,
      });

      const res = mod.verifyPdfCmsSignature(pdf, byteRange, cms);
      expect(res).toMatchObject({
        cryptoStatus: 'intact',
        digestAlgorithm: c.label,
        digestMatches: true,
        signerSubject: 'Jane Doe (Acme Signing)',
        issuerSubject: 'Demo Issuing CA (Example Trust)',
        signatureAlgorithm: 'RSASSA-PKCS1-v1_5',
        signatureValueBase64: 'yv66vg==',
      });
      expect(res.signedAttrsDerBase64).toBeDefined();

      // Single-byte flip outside /Contents -> modified
      const tampered = new Uint8Array(pdf);
      tampered[part1.length + placeholder.length + 3]! ^= 0x01;
      const bad = verifyPdfCmsSignature(tampered, byteRange, cms);
      expect(bad).toMatchObject({
        cryptoStatus: 'modified',
        digestAlgorithm: c.label,
        digestMatches: false,
        signerSubject: 'Jane Doe (Acme Signing)',
        issuerSubject: 'Demo Issuing CA (Example Trust)',
        signatureAlgorithm: 'RSASSA-PKCS1-v1_5',
      });
    }
  });

  it('streams multi-megabyte byte ranges in <= 1 MiB chunks without over-allocating', () => {
    const bigPart1 = new Uint8Array(1_300_000).fill(0x41);
    const gap = new Uint8Array(16).fill(0x20);
    const bigPart2 = new Uint8Array(300_000).fill(0x42);
    const pdf = concat(bigPart1, gap, bigPart2);
    const byteRange: readonly [number, number, number, number] = [
      0,
      bigPart1.length,
      bigPart1.length + gap.length,
      bigPart2.length,
    ];
    const digest = new Uint8Array(
      createHash('sha256').update(bigPart1).update(bigPart2).digest(),
    );
    const issuer = derName('Stream CA');
    const cms = buildCmsSignedData({
      digestOid: OID_SHA256,
      messageDigest: digest,
      certs: [derCert(1, issuer, issuer)],
      sidIssuer: issuer,
      sidSerial: 1,
    });

    expect(mod.verifyPdfCmsSignature(pdf, byteRange, cms)).toMatchObject({
      cryptoStatus: 'intact',
      digestAlgorithm: 'SHA-256',
      digestMatches: true,
    });

    // Flip byte at 1.2 MiB inside part1
    const flipped = new Uint8Array(pdf);
    flipped[1_200_000]! ^= 0x80;
    expect(mod.verifyPdfCmsSignature(flipped, byteRange, cms)).toMatchObject({
      cryptoStatus: 'modified',
      digestMatches: false,
    });
  });

  it('handles detached signatures without messageDigest, invalid ByteRange, unknown OID, and corrupt DER', () => {
    const pdf = new TextEncoder().encode('0123456789ABCDEF');
    const br: readonly [number, number, number, number] = [0, 4, 8, 8];
    const issuer = derName('Root CA');
    const subject = derName('Detached Signer');
    const cert = derCert(2, issuer, subject);

    // No messageDigest signedAttr -> unverified
    const detached = buildCmsSignedData({
      digestOid: OID_SHA256,
      certs: [cert],
      sidIssuer: issuer,
      sidSerial: 2,
    });
    expect(mod.verifyPdfCmsSignature(pdf, br, detached)).toMatchObject({
      cryptoStatus: 'unverified',
      digestAlgorithm: 'SHA-256',
      signerSubject: 'Detached Signer',
      issuerSubject: 'Root CA',
      signatureAlgorithm: 'RSASSA-PKCS1-v1_5',
    });

    // Invalid ByteRange -> modified
    const validMd = new Uint8Array(createHash('sha256').update('012389ABCDEF').digest());
    const validCms = buildCmsSignedData({
      digestOid: OID_SHA256,
      messageDigest: validMd,
      certs: [cert],
      sidIssuer: issuer,
      sidSerial: 2,
    });
    expect(mod.verifyPdfCmsSignature(pdf, [0, 4, 8, 999], validCms)).toMatchObject({
      cryptoStatus: 'modified',
      digestAlgorithm: 'SHA-256',
      digestMatches: false,
    });

    // Unknown OID (MD5) -> unsupported
    const md5Cms = buildCmsSignedData({
      digestOid: OID_MD5,
      messageDigest: new Uint8Array(16),
      certs: [cert],
      sidIssuer: issuer,
      sidSerial: 2,
    });
    expect(mod.verifyPdfCmsSignature(pdf, br, md5Cms)).toMatchObject({
      cryptoStatus: 'unsupported',
      digestAlgorithm: '1.2.840.113549.2.5',
    });

    // Truncated / corrupt DER -> unsupported, never throws
    expect(mod.verifyPdfCmsSignature(pdf, br, validCms.subarray(0, 24))).toEqual({
      cryptoStatus: 'unsupported',
    });
    expect(mod.verifyPdfCmsSignature(pdf, br, Uint8Array.of(0xde, 0xad, 0xbe, 0xef))).toEqual({
      cryptoStatus: 'unsupported',
    });
    expect(mod.verifyPdfCmsSignature(pdf, br, new Uint8Array(0))).toEqual({
      cryptoStatus: 'unsupported',
    });
  });

  it('verifies real WebCrypto RSA-2048 signatureValue over CMS signedAttrs and rejects tampered signature/content', async () => {
    const keyPair = await globalThis.crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    );
    const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey('spki', keyPair.publicKey));

    const part1 = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<< /Contents <');
    const gap = new Uint8Array(16).fill(0x30);
    const part2 = new TextEncoder().encode('> >>\nendobj\n%%EOF\n');
    const pdf = concat(part1, gap, part2);
    const byteRange: readonly [number, number, number, number] = [
      0,
      part1.length,
      part1.length + gap.length,
      part2.length,
    ];
    const digest = new Uint8Array(createHash('sha256').update(part1).update(part2).digest());

    const contentTypeAttr = derSeq(derOid(OID_CONTENT_TYPE), derSet(derOid(OID_DATA)));
    const messageDigestAttr = derSeq(derOid(OID_MESSAGE_DIGEST), derSet(derOctets(digest)));
    const signedAttrsSet = derSet(contentTypeAttr, messageDigestAttr);

    const sigBytes = new Uint8Array(
      await globalThis.crypto.subtle.sign(
        { name: 'RSASSA-PKCS1-v1_5' },
        keyPair.privateKey,
        signedAttrsSet,
      ),
    );

    const issuer = derName('WebCrypto RSA CA', 'Trust Org');
    const subject = derName('Bob RSA', 'Signer Org');
    const leafCert = derCert(17, issuer, subject, {
      spki,
      notBeforeUtc: '260101000000Z',
      notAfterGen: '20500101000000Z',
      sigAlgOid: OID_SHA256_WITH_RSA,
    });

    const cms = buildCmsSignedData({
      digestOid: OID_SHA256,
      certs: [leafCert],
      sidIssuer: issuer,
      sidSerial: 17,
      signatureAlgOid: OID_SHA256_WITH_RSA,
      signedAttrsDerSet: signedAttrsSet,
      signatureValue: sigBytes,
    });

    const res = mod.verifyPdfCmsSignature(pdf, byteRange, cms);
    expect(res).toMatchObject({
      cryptoStatus: 'intact',
      digestAlgorithm: 'SHA-256',
      digestMatches: true,
      signerSubject: 'Bob RSA (Signer Org)',
      issuerSubject: 'WebCrypto RSA CA (Trust Org)',
      certNotBefore: '2026-01-01T00:00:00Z',
      certNotAfter: '2050-01-01T00:00:00Z',
      signatureAlgorithm: 'RSASSA-PKCS1-v1_5',
    });
    expect(res.spkiDerBase64).toBe(Buffer.from(spki).toString('base64'));

    const pubVerify = await verifyCmsPublicKeySignature(res);
    expect(pubVerify).toEqual({
      signatureValid: true,
      algorithm: 'RSASSA-PKCS1-v1_5',
    });

    // Flip 1 bit in signatureValue -> digestMatches === true, signatureValid === false
    const badSig = new Uint8Array(sigBytes);
    badSig[badSig.length - 1]! ^= 0x01;
    const badSigCms = buildCmsSignedData({
      digestOid: OID_SHA256,
      certs: [leafCert],
      sidIssuer: issuer,
      sidSerial: 17,
      signatureAlgOid: OID_SHA256_WITH_RSA,
      signedAttrsDerSet: signedAttrsSet,
      signatureValue: badSig,
    });
    const badSigRes = mod.verifyPdfCmsSignature(pdf, byteRange, badSigCms);
    expect(badSigRes.digestMatches).toBe(true);
    const badPubVerify = await verifyCmsPublicKeySignature(badSigRes);
    expect(badPubVerify.signatureValid).toBe(false);

    // Flip 1 byte in signed PDF content -> digestMatches === false ('modified')
    const tamperedPdf = new Uint8Array(pdf);
    tamperedPdf[2]! ^= 0x01;
    const tamperedRes = mod.verifyPdfCmsSignature(tamperedPdf, byteRange, cms);
    expect(tamperedRes.cryptoStatus).toBe('modified');
    expect(tamperedRes.digestMatches).toBe(false);
  });

  it('verifies real WebCrypto ECDSA P-256 signatureValue (DER -> IEEE P1363) and rejects tampered signature/content', async () => {
    const keyPair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    );
    const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey('spki', keyPair.publicKey));

    const part1 = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<< /Contents <');
    const gap = new Uint8Array(16).fill(0x30);
    const part2 = new TextEncoder().encode('> >>\nendobj\n%%EOF\n');
    const pdf = concat(part1, gap, part2);
    const byteRange: readonly [number, number, number, number] = [
      0,
      part1.length,
      part1.length + gap.length,
      part2.length,
    ];
    const digest = new Uint8Array(createHash('sha256').update(part1).update(part2).digest());

    const contentTypeAttr = derSeq(derOid(OID_CONTENT_TYPE), derSet(derOid(OID_DATA)));
    const messageDigestAttr = derSeq(derOid(OID_MESSAGE_DIGEST), derSet(derOctets(digest)));
    const signedAttrsSet = derSet(contentTypeAttr, messageDigestAttr);

    const p1363Sig = new Uint8Array(
      await globalThis.crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keyPair.privateKey,
        signedAttrsSet,
      ),
    );
    const derEcdsaSig = p1363ToDerEcdsaSig(p1363Sig);

    const issuer = derName('ECDSA Issuing CA');
    const subject = derName('Carol ECDSA');
    const leafCert = derCert(23, issuer, subject, {
      spki,
      notBeforeUtc: '260201120000Z',
      notAfterGen: '20360201120000Z',
      sigAlgOid: OID_ECDSA_WITH_SHA256,
    });

    const cms = buildCmsSignedData({
      digestOid: OID_SHA256,
      certs: [leafCert],
      sidIssuer: issuer,
      sidSerial: 23,
      signatureAlgOid: OID_ECDSA_WITH_SHA256,
      signedAttrsDerSet: signedAttrsSet,
      signatureValue: derEcdsaSig,
    });

    const res = mod.verifyPdfCmsSignature(pdf, byteRange, cms);
    expect(res).toMatchObject({
      cryptoStatus: 'intact',
      digestAlgorithm: 'SHA-256',
      digestMatches: true,
      signatureAlgorithm: 'ECDSA',
      certNotBefore: '2026-02-01T12:00:00Z',
      certNotAfter: '2036-02-01T12:00:00Z',
    });

    const pubVerify = await verifyCmsPublicKeySignature(res);
    expect(pubVerify).toEqual({
      signatureValid: true,
      algorithm: 'ECDSA',
    });

    // Flip 1 bit in last byte of P1363 s and re-encode DER -> digestMatches === true, signatureValid === false
    const badP1363 = new Uint8Array(p1363Sig);
    badP1363[badP1363.length - 1]! ^= 0x01;
    const badSigCms = buildCmsSignedData({
      digestOid: OID_SHA256,
      certs: [leafCert],
      sidIssuer: issuer,
      sidSerial: 23,
      signatureAlgOid: OID_ECDSA_WITH_SHA256,
      signedAttrsDerSet: signedAttrsSet,
      signatureValue: p1363ToDerEcdsaSig(badP1363),
    });
    const badSigRes = mod.verifyPdfCmsSignature(pdf, byteRange, badSigCms);
    expect(badSigRes.digestMatches).toBe(true);
    expect((await verifyCmsPublicKeySignature(badSigRes)).signatureValid).toBe(false);

    // Unsupported signature algorithm -> signatureValid: null cleanly
    const pssCms = buildCmsSignedData({
      digestOid: OID_SHA256,
      certs: [leafCert],
      sidIssuer: issuer,
      sidSerial: 23,
      signatureAlgOid: OID_RSA_PSS,
      signedAttrsDerSet: signedAttrsSet,
      signatureValue: derEcdsaSig,
    });
    const pssRes = mod.verifyPdfCmsSignature(pdf, byteRange, pssCms);
    expect(await verifyCmsPublicKeySignature(pssRes)).toMatchObject({
      signatureValid: null,
      algorithm: '1.2.840.113549.1.1.10',
    });
  });
});
