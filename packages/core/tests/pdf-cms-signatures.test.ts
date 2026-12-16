import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import { loadWasmCryptoSync } from '@office-document-viewer/wasm-crypto';

import { parseDocumentAsync, parsePdf } from '../src/index.js';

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
const OID_SHA256 = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];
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

function derCert(serial: number, issuer: Uint8Array, subject: Uint8Array): Uint8Array {
  const algId = derSeq(derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]));
  const tbs = derSeq(derTlv(0xa0, derInt([2])), derInt([serial]), algId, issuer, derSeq(), subject, derSeq());
  return derSeq(tbs, algId, derTlv(0x03, Uint8Array.of(0)));
}

function buildCmsSignedData(opts: {
  digestOid: readonly number[];
  messageDigest?: Uint8Array;
  signerCn: string;
  signerOrg?: string;
  issuerCn: string;
  issuerOrg?: string;
}): Uint8Array {
  const issuer = derName(opts.issuerCn, opts.issuerOrg);
  const subject = derName(opts.signerCn, opts.signerOrg);
  const cert = derCert(11, issuer, subject);

  const algId = derSeq(derOid(opts.digestOid));
  const sid = derSeq(issuer, derInt([11]));
  const sigAlg = derSeq(derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]));

  const siParts: Uint8Array[] = [derInt([1]), sid, algId];
  if (opts.messageDigest !== undefined) {
    siParts.push(derTlv(0xa0, derSeq(derOid(OID_MESSAGE_DIGEST), derSet(derOctets(opts.messageDigest)))));
  }
  siParts.push(sigAlg, derOctets(Uint8Array.of(0x01, 0x02, 0x03, 0x04)));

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
});
