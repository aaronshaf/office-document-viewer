import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import { loadWasmCryptoSync } from '@office-document-viewer/wasm-crypto';

import { DiagnosticCollector, parseDocumentAsync, parsePdf } from '../src/index.js';
import {
  parsePdfDssSummary,
  verifyPdfSignatureCryptoAsync,
  type PdfExtendedSignatureInfo,
} from '../src/formats/pdf/signatures.js';
import { findPdfHeader, openPdf } from '../src/formats/pdf/xref.js';

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

const OID_SIGNED_DATA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02];
const OID_DATA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01];
const OID_MESSAGE_DIGEST = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x04];
const OID_CONTENT_TYPE = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x03];
const OID_SHA256 = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];
const OID_SHA256_WITH_RSA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b];
const OID_ECDSA_WITH_SHA256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const OID_CN = [0x55, 0x04, 0x03];
const OID_O = [0x55, 0x04, 0x0a];

function derTlv(tag: number, body: Uint8Array): Uint8Array {
  const len = body.length;
  let lenBytes: number[];
  if (len < 0x80) lenBytes = [len];
  else if (len <= 0xff) lenBytes = [0x81, len];
  else lenBytes = [0x82, (len >> 8) & 0xff, len & 0xff];
  const out = new Uint8Array(1 + lenBytes.length + len);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(body, 1 + lenBytes.length);
  return out;
}

const derSeq = (...parts: Uint8Array[]): Uint8Array => derTlv(0x30, concat(...parts));
const derSet = (...parts: Uint8Array[]): Uint8Array => derTlv(0x31, concat(...parts));
const derOid = (oid: readonly number[]): Uint8Array => derTlv(0x06, Uint8Array.from(oid));
const derInt = (val: readonly number[]): Uint8Array => derTlv(0x02, Uint8Array.from(val));
const derOctets = (val: Uint8Array): Uint8Array => derTlv(0x04, val);

function derName(cn?: string, org?: string): Uint8Array {
  const utf8 = new TextEncoder();
  const rdns: Uint8Array[] = [];
  if (cn !== undefined) rdns.push(derSet(derSeq(derOid(OID_CN), derTlv(0x0c, utf8.encode(cn)))));
  if (org !== undefined) rdns.push(derSet(derSeq(derOid(OID_O), derTlv(0x13, utf8.encode(org)))));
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
  const utf8 = new TextEncoder();
  const validity =
    opts?.notBeforeUtc !== undefined && opts?.notAfterGen !== undefined
      ? derSeq(
          derTlv(0x17, utf8.encode(opts.notBeforeUtc)),
          derTlv(0x18, utf8.encode(opts.notAfterGen)),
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
  return derSeq(derUnsignedInt(p1363.subarray(0, half)), derUnsignedInt(p1363.subarray(half)));
}

function buildCmsSignedData(opts: {
  digestOid: readonly number[];
  messageDigest?: Uint8Array;
  signerCn: string;
  signerOrg?: string;
  issuerCn: string;
  issuerOrg?: string;
  spki?: Uint8Array;
  notBeforeUtc?: string;
  notAfterGen?: string;
  signatureAlgOid?: readonly number[];
  signedAttrsDerSet?: Uint8Array;
  signatureValue?: Uint8Array;
}): Uint8Array {
  const issuer = derName(opts.issuerCn, opts.issuerOrg);
  const subject = derName(opts.signerCn, opts.signerOrg);
  const cert = derCert(11, issuer, subject, {
    spki: opts.spki,
    notBeforeUtc: opts.notBeforeUtc,
    notAfterGen: opts.notAfterGen,
    sigAlgOid: opts.signatureAlgOid,
  });

  const algId = derSeq(derOid(opts.digestOid));
  const sid = derSeq(issuer, derInt([11]));
  const sigAlg = derSeq(derOid(opts.signatureAlgOid ?? [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]));

  const siParts: Uint8Array[] = [derInt([1]), sid, algId];
  if (opts.signedAttrsDerSet !== undefined) {
    const implicitAttrs = new Uint8Array(opts.signedAttrsDerSet);
    implicitAttrs[0] = 0xa0;
    siParts.push(implicitAttrs);
  } else if (opts.messageDigest !== undefined) {
    siParts.push(derTlv(0xa0, derSeq(derOid(OID_MESSAGE_DIGEST), derSet(derOctets(opts.messageDigest)))));
  }
  siParts.push(sigAlg, derOctets(opts.signatureValue ?? Uint8Array.of(0x01, 0x02, 0x03, 0x04)));

  const signedData = derSeq(
    derInt([1]),
    derSet(algId),
    derSeq(derOid(OID_DATA)),
    derTlv(0xa0, cert),
    derSet(derSeq(...siParts)),
  );
  return derSeq(derOid(OID_SIGNED_DATA), derTlv(0xa0, signedData));
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function buildSignedPdf(opts: {
  wireMode: 'acroform' | 'annot-only';
  mode: 'intact' | 'detached' | 'corrupt-der';
}): Uint8Array {
  const contentsBytesSlot = 512; // 1024 hex chars inside <...>
  const brPlaceholder = '[0000000000 0000000000 0000000000 0000000000]';
  const hexPlaceholder = '0'.repeat(contentsBytesSlot * 2);
  const contentStream = 'BT /F1 12 Tf 72 720 Td (Signed Document Body) Tj ET';

  const objects: Record<number, string> = {
    1:
      opts.wireMode === 'acroform'
        ? '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] >> >>'
        : '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R /Annots [6 0 R] >>',
    4: `<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream`,
    5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    6: '<< /Type /Annot /Subtype /Widget /FT /Sig /T (SigField) /Rect [0 0 100 30] /V 7 0 R /P 3 0 R >>',
    7: `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /Name (Alice Signer) /Reason (Approval) /Location (Zurich) /ByteRange ${brPlaceholder} /Contents <${hexPlaceholder}> >>`,
  };

  const parts: Uint8Array[] = [enc('%PDF-1.7\n')];
  let offset = parts[0]!.length;
  const xrefOffsets: number[] = [0];
  for (let n = 1; n <= 7; n += 1) {
    xrefOffsets.push(offset);
    const body = enc(`${n} 0 obj\n${objects[n]}\nendobj\n`);
    parts.push(body);
    offset += body.length;
  }
  const xrefOffset = offset;
  let xref = `xref\n0 8\n0000000000 65535 f \n`;
  for (let n = 1; n <= 7; n += 1) {
    xref += `${String(xrefOffsets[n]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(enc(xref));

  const pdf = concat(...parts);
  const text = new TextDecoder('latin1').decode(pdf);

  const brPos = text.indexOf(brPlaceholder);
  const contentsStart = text.indexOf(`<${hexPlaceholder}>`);
  const contentsEnd = contentsStart + 1 + hexPlaceholder.length + 1;

  const off0 = 0;
  const len0 = contentsStart;
  const off1 = contentsEnd;
  const len1 = pdf.length - contentsEnd;
  const formattedBr = `[${String(off0).padStart(10, '0')} ${String(len0).padStart(10, '0')} ${String(off1).padStart(10, '0')} ${String(len1).padStart(10, '0')}]`;
  pdf.set(enc(formattedBr), brPos);

  if (opts.mode === 'corrupt-der') {
    const badHex = '30820100deadbeef';
    pdf.set(enc(badHex), contentsStart + 1);
    return pdf;
  }

  const signedBytes = concat(pdf.subarray(off0, off0 + len0), pdf.subarray(off1, off1 + len1));
  const sha256 = new Uint8Array(createHash('sha256').update(signedBytes).digest());
  const cms = buildCmsSignedData({
    digestOid: OID_SHA256,
    ...(opts.mode === 'intact' ? { messageDigest: sha256 } : {}),
    signerCn: 'Alice Signer',
    signerOrg: 'Acme Corp',
    issuerCn: 'Acme Issuing CA',
  });
  const cmsHex = toHex(cms);
  if (cmsHex.length > hexPlaceholder.length) {
    throw new Error(`CMS hex (${cmsHex.length}) exceeds placeholder (${hexPlaceholder.length})`);
  }
  pdf.set(enc(cmsHex), contentsStart + 1);
  return pdf;
}

describe('PDF PKCS#7 / CMS signature verification in @office-document-viewer/core', () => {
  it('verifies intact synthetic signed PDF via AcroForm /Fields and extracts certificate metadata', () => {
    const pdf = buildSignedPdf({ wireMode: 'acroform', mode: 'intact' });
    const doc = parsePdf(pdf);

    expect(doc.signatures).toEqual([
      {
        name: 'Alice Signer',
        reason: 'Approval',
        location: 'Zurich',
        byteRangeValid: true,
        cryptoStatus: 'intact',
        digestAlgorithm: 'SHA-256',
        digestMatches: true,
        signerSubject: 'Alice Signer (Acme Corp)',
        issuerSubject: 'Acme Issuing CA',
        subFilter: 'adbe.pkcs7.detached',
        vriKeySha1: '052A85C979A4A13E822D22807E1336CE50709572',
      },
    ]);
  });

  it('extracts and verifies /Type /Sig referenced only via page /Annots widget /V', () => {
    const pdf = buildSignedPdf({ wireMode: 'annot-only', mode: 'intact' });
    const doc = parsePdf(pdf);

    expect(doc.signatures).toHaveLength(1);
    expect(doc.signatures?.[0]).toMatchObject({
      byteRangeValid: true,
      cryptoStatus: 'intact',
      digestAlgorithm: 'SHA-256',
      digestMatches: true,
      signerSubject: 'Alice Signer (Acme Corp)',
      issuerSubject: 'Acme Issuing CA',
    });
  });

  it('detects tampering when a single byte is flipped outside /Contents', () => {
    const pdf = buildSignedPdf({ wireMode: 'acroform', mode: 'intact' });
    const text = new TextDecoder('latin1').decode(pdf);
    const bodyIdx = text.indexOf('Signed Document Body');
    expect(bodyIdx).toBeGreaterThan(0);

    const tampered = new Uint8Array(pdf);
    tampered[bodyIdx]! ^= 0x01;

    const doc = parsePdf(tampered);
    expect(doc.signatures).toHaveLength(1);
    expect(doc.signatures?.[0]).toMatchObject({
      byteRangeValid: true,
      cryptoStatus: 'modified',
      digestAlgorithm: 'SHA-256',
      digestMatches: false,
      signerSubject: 'Alice Signer (Acme Corp)',
      issuerSubject: 'Acme Issuing CA',
    });
  });

  it('fails gracefully with unsupported on truncated/corrupt DER without throwing', () => {
    const pdf = buildSignedPdf({ wireMode: 'acroform', mode: 'corrupt-der' });
    const doc = parsePdf(pdf);

    expect(doc.signatures).toHaveLength(1);
    expect(doc.signatures?.[0]).toMatchObject({
      name: 'Alice Signer',
      byteRangeValid: true,
      cryptoStatus: 'unsupported',
    });
    expect(doc.signatures?.[0]?.digestMatches).toBeUndefined();
  });

  it('marks detached CMS without messageDigest signedAttr as unverified', () => {
    const pdf = buildSignedPdf({ wireMode: 'acroform', mode: 'detached' });
    const doc = parsePdf(pdf);

    expect(doc.signatures).toHaveLength(1);
    expect(doc.signatures?.[0]).toEqual({
      name: 'Alice Signer',
      reason: 'Approval',
      location: 'Zurich',
      byteRangeValid: true,
      cryptoStatus: 'unverified',
      digestAlgorithm: 'SHA-256',
      signerSubject: 'Alice Signer (Acme Corp)',
      issuerSubject: 'Acme Issuing CA',
      subFilter: 'adbe.pkcs7.detached',
      vriKeySha1: '413637B6F3BBFDFECB4E51131984E7EE3C1277B5',
    });
  });

  it('supports explicit crypto option in parseDocumentAsync', async () => {
    const wasm = loadWasmCryptoSync();
    expect(wasm).toBeDefined();
    const pdf = buildSignedPdf({ wireMode: 'acroform', mode: 'intact' });
    const doc = await parseDocumentAsync(pdf, { crypto: wasm });
    expect(doc.kind).toBe('pdf');
    if (doc.kind === 'pdf') {
      expect(doc.signatures?.[0]?.cryptoStatus).toBe('intact');
      expect(doc.signatures?.[0]?.digestMatches).toBe(true);
    }
  });

  it('verifies real WebCrypto RSA-2048 and ECDSA P-256 PDF signatures end-to-end via verifyPdfSignatureCryptoAsync', async () => {
    const buildRealSignedPdf = async (kind: 'rsa' | 'ecdsa', flipSigBit: boolean): Promise<Uint8Array> => {
      const contentsBytesSlot = 2048;
      const brPlaceholder = '[0000000000 0000000000 0000000000 0000000000]';
      const hexPlaceholder = '0'.repeat(contentsBytesSlot * 2);
      const contentStream = 'BT /F1 12 Tf 72 720 Td (Signed Document Body) Tj ET';

      const objects: Record<number, string> = {
        1: '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] >> >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R /Annots [6 0 R] >>',
        4: `<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream`,
        5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
        6: '<< /Type /Annot /Subtype /Widget /FT /Sig /T (SigField) /Rect [0 0 100 30] /V 7 0 R /P 3 0 R >>',
        7: `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /Name (Real Signer) /Reason (Contract) /Location (NYC) /ByteRange ${brPlaceholder} /Contents <${hexPlaceholder}> >>`,
      };

      const parts: Uint8Array[] = [enc('%PDF-1.7\n')];
      let offset = parts[0]!.length;
      const xrefOffsets: number[] = [0];
      for (let n = 1; n <= 7; n += 1) {
        xrefOffsets.push(offset);
        const body = enc(`${n} 0 obj\n${objects[n]}\nendobj\n`);
        parts.push(body);
        offset += body.length;
      }
      const xrefOffset = offset;
      let xref = `xref\n0 8\n0000000000 65535 f \n`;
      for (let n = 1; n <= 7; n += 1) {
        xref += `${String(xrefOffsets[n]).padStart(10, '0')} 00000 n \n`;
      }
      xref += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
      parts.push(enc(xref));

      const pdf = concat(...parts);
      const text = new TextDecoder('latin1').decode(pdf);
      const brPos = text.indexOf(brPlaceholder);
      const contentsStart = text.indexOf(`<${hexPlaceholder}>`);
      const contentsEnd = contentsStart + 1 + hexPlaceholder.length + 1;

      const off0 = 0;
      const len0 = contentsStart;
      const off1 = contentsEnd;
      const len1 = pdf.length - contentsEnd;
      const formattedBr = `[${String(off0).padStart(10, '0')} ${String(len0).padStart(10, '0')} ${String(off1).padStart(10, '0')} ${String(len1).padStart(10, '0')}]`;
      pdf.set(enc(formattedBr), brPos);

      const signedBytes = concat(pdf.subarray(off0, off0 + len0), pdf.subarray(off1, off1 + len1));
      const sha256 = new Uint8Array(createHash('sha256').update(signedBytes).digest());
      const signedAttrsSet = derSet(
        derSeq(derOid(OID_CONTENT_TYPE), derSet(derOid(OID_DATA))),
        derSeq(derOid(OID_MESSAGE_DIGEST), derSet(derOctets(sha256))),
      );

      let signatureValue: Uint8Array;
      let spki: Uint8Array;
      let signatureAlgOid: readonly number[];

      if (kind === 'rsa') {
        const kp = await globalThis.crypto.subtle.generateKey(
          {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256',
          },
          true,
          ['sign', 'verify'],
        );
        spki = new Uint8Array(await globalThis.crypto.subtle.exportKey('spki', kp.publicKey));
        signatureValue = new Uint8Array(
          await globalThis.crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, kp.privateKey, signedAttrsSet),
        );
        if (flipSigBit) signatureValue[signatureValue.length - 1]! ^= 0x01;
        signatureAlgOid = OID_SHA256_WITH_RSA;
      } else {
        const kp = await globalThis.crypto.subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['sign', 'verify'],
        );
        spki = new Uint8Array(await globalThis.crypto.subtle.exportKey('spki', kp.publicKey));
        const p1363 = new Uint8Array(
          await globalThis.crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, signedAttrsSet),
        );
        if (flipSigBit) p1363[p1363.length - 1]! ^= 0x01;
        signatureValue = p1363ToDerEcdsaSig(p1363);
        signatureAlgOid = OID_ECDSA_WITH_SHA256;
      }

      const cms = buildCmsSignedData({
        digestOid: OID_SHA256,
        signerCn: 'Real Signer',
        signerOrg: 'Crypto Org',
        issuerCn: 'Real Issuing CA',
        spki,
        notBeforeUtc: '260115000000Z',
        notAfterGen: '20350115000000Z',
        signatureAlgOid,
        signedAttrsDerSet: signedAttrsSet,
        signatureValue,
      });

      const cmsHex = toHex(cms);
      if (cmsHex.length > hexPlaceholder.length) {
        throw new Error(`CMS hex (${cmsHex.length}) exceeds placeholder (${hexPlaceholder.length})`);
      }
      pdf.set(enc(cmsHex), contentsStart + 1);
      return pdf;
    };

    for (const kind of ['rsa', 'ecdsa'] as const) {
      const pdf = await buildRealSignedPdf(kind, false);
      const doc = parsePdf(pdf);
      expect(doc.signatures).toHaveLength(1);
      const sig = doc.signatures![0]!;
      expect(sig.digestMatches).toBe(true);

      const verified = await verifyPdfSignatureCryptoAsync(pdf, sig);
      expect(verified).toMatchObject({
        cryptoStatus: 'intact',
        digestMatches: true,
        signatureValid: true,
        signatureAlgorithm: kind === 'rsa' ? 'RSASSA-PKCS1-v1_5' : 'ECDSA',
        certNotBefore: '2026-01-15T00:00:00Z',
        certNotAfter: '2035-01-15T00:00:00Z',
        reason: 'Contract',
      });

      // Flip 1 bit in signatureValue -> digestMatches === true, signatureValid === false
      const badSigPdf = await buildRealSignedPdf(kind, true);
      const badSigDoc = parsePdf(badSigPdf);
      const badSigVerified = await verifyPdfSignatureCryptoAsync(badSigPdf, badSigDoc.signatures![0]!);
      expect(badSigVerified.digestMatches).toBe(true);
      expect(badSigVerified.signatureValid).toBe(false);
      expect(badSigVerified.cryptoStatus).toBe('modified');

      // Flip 1 byte in signed PDF content -> digestMatches === false ('modified')
      const text = new TextDecoder('latin1').decode(pdf);
      const bodyIdx = text.indexOf('Signed Document Body');
      const tamperedPdf = new Uint8Array(pdf);
      tamperedPdf[bodyIdx]! ^= 0x01;
      const tamperedDoc = parsePdf(tamperedPdf);
      expect(tamperedDoc.signatures?.[0]?.cryptoStatus).toBe('modified');
      expect(tamperedDoc.signatures?.[0]?.digestMatches).toBe(false);
      const tamperedVerified = await verifyPdfSignatureCryptoAsync(tamperedPdf, tamperedDoc.signatures![0]!);
      expect(tamperedVerified.digestMatches).toBe(false);
      expect(tamperedVerified.cryptoStatus).toBe('modified');
    }
  });

  it('detects PAdES /DSS and /VRI entries via parsePdfDssSummary and attaches LTV metadata in collectPdfSignatures', () => {
    // Base signed PDF without /DSS -> parsePdfDssSummary returns undefined
    const rev1Pdf = buildSignedPdf({ wireMode: 'acroform', mode: 'intact' });
    const rev1Reader = openPdf(rev1Pdf, findPdfHeader(rev1Pdf)!, new DiagnosticCollector());
    expect(parsePdfDssSummary(rev1Reader)).toBeUndefined();

    // Extract CMS /Contents from rev1 signature and compute its uppercase SHA-1 for /VRI
    const rev1SigObj = rev1Reader.dict(rev1Reader.getObject(7))!;
    const cmsContents = rev1Reader.str(rev1SigObj.m.get('Contents'))!;
    const vriKey = createHash('sha1').update(cmsContents).digest('hex').toUpperCase();

    // Find rev1 startxref offset for /Prev
    const rev1Text = new TextDecoder('latin1').decode(rev1Pdf);
    const startXrefMatch = /startxref\s+(\d+)\s+%%EOF/.exec(rev1Text);
    const prevXrefOffset = Number(startXrefMatch![1]);

    // Append an authentic PAdES-LTV incremental update adding /DSS + /VRI and updating Catalog
    const incObjects: Array<[number, string]> = [
      [1, '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] >> /DSS 8 0 R >>'],
      [
        8,
        `<< /Certs [9 0 R] /OCSPs [10 0 R] /CRLs [11 0 R] /VRI << /${vriKey} << /Cert [9 0 R] /OCSP [10 0 R] /TU (D:20260301120000Z) /TS 12 0 R >> >> >>`,
      ],
      [9, '<< /Length 4 >>\nstream\nCERT\nendstream'],
      [10, '<< /Length 4 >>\nstream\nOCSP\nendstream'],
      [11, '<< /Length 3 >>\nstream\nCRL\nendstream'],
      [12, '<< /Length 2 >>\nstream\nTS\nendstream'],
    ];

    const incParts: Uint8Array[] = [];
    let offset = rev1Pdf.length;
    const offsets = new Map<number, number>();
    for (const [num, bodyStr] of incObjects) {
      offsets.set(num, offset);
      const chunk = enc(`${num} 0 obj\n${bodyStr}\nendobj\n`);
      incParts.push(chunk);
      offset += chunk.length;
    }
    const xrefOffset = offset;
    const xrefStr =
      `xref\n` +
      `1 1\n${String(offsets.get(1)!).padStart(10, '0')} 00000 n \n` +
      `8 5\n` +
      `${String(offsets.get(8)!).padStart(10, '0')} 00000 n \n` +
      `${String(offsets.get(9)!).padStart(10, '0')} 00000 n \n` +
      `${String(offsets.get(10)!).padStart(10, '0')} 00000 n \n` +
      `${String(offsets.get(11)!).padStart(10, '0')} 00000 n \n` +
      `${String(offsets.get(12)!).padStart(10, '0')} 00000 n \n` +
      `trailer\n<< /Size 13 /Root 1 0 R /Prev ${prevXrefOffset} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    incParts.push(enc(xrefStr));

    const pdfWithDss = concat(rev1Pdf, ...incParts);

    const reader = openPdf(pdfWithDss, findPdfHeader(pdfWithDss)!, new DiagnosticCollector());
    const dss = parsePdfDssSummary(reader);
    expect(dss).toEqual({
      certCount: 1,
      ocspCount: 1,
      crlCount: 1,
      hasLtvMaterial: true,
      vriEntries: [
        {
          key: vriKey,
          certCount: 1,
          ocspCount: 1,
          crlCount: 0,
          timestamp: '2026-03-01T12:00:00Z',
          hasTimestampStream: true,
        },
      ],
    });

    const doc = parsePdf(pdfWithDss);
    expect(doc.signatures).toHaveLength(1);
    const sig = doc.signatures![0]! as PdfExtendedSignatureInfo;
    expect(sig.cryptoStatus).toBe('intact');
    expect(sig.digestMatches).toBe(true);
    expect(sig.ltv).toEqual({
      dssPresent: true,
      hasLtvMaterial: true,
      certCount: 2,
      ocspCount: 2,
      crlCount: 1,
      vriCount: 1,
      vriMatched: true,
      vriTimestamp: '2026-03-01T12:00:00Z',
      hasTimestampToken: true,
    });
  });
});
