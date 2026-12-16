import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';

import { parsePdf } from '../src/formats/pdf/index.js';
import {
  inspectExtGStatePrintControls,
  parsePdfCollectionAndThreads,
  parsePdfViewportsAndMeasure,
  parseXmpProperties,
} from '../src/formats/pdf/xmpAndGeo.js';
import { DiagnosticCollector } from '../src/diagnostics.js';
import { findPdfHeader, openPdf } from '../src/formats/pdf/xref.js';
import { readArchive } from '../src/archive/zip.js';
import {
  inspectOffcryptoEncryptionInfo,
  parseMsipSensitivityLabels,
  parseOpcDigitalSignatures,
  validateOpcRelationshipsTransform,
} from '../src/formats/ooxml/opcSecurity.js';

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function buildPdf(objects: Readonly<Record<number, string>>, version = '%PDF-1.7'): Uint8Array {
  const hdr = enc(`${version}\n`);
  const parts: Uint8Array[] = [hdr];
  let off = hdr.length;
  const offs = new Map<number, number>();
  const nums = Object.keys(objects)
    .map(Number)
    .sort((a, b) => a - b);
  for (const n of nums) {
    offs.set(n, off);
    const chunk = enc(`${n} 0 obj\n${objects[n]}\nendobj\n`);
    parts.push(chunk);
    off += chunk.length;
  }
  const xrefAt = off;
  let xref = `xref\n0 ${nums.length + 1}\n0000000000 65535 f \n`;
  for (const n of nums) xref += `${String(offs.get(n)).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${nums.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  parts.push(enc(xref));
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const MDSSI = 'http://schemas.openxmlformats.org/package/2006/digital-signature';
const RT = 'http://schemas.openxmlformats.org/package/2006/RelationshipTransform';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

describe('Wave 21C parseXmpProperties', () => {
  it('reads element, attribute, and container forms', () => {
    const xmp = `<?xpacket?>
<x:xmpmeta xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:xmpRights="http://ns.adobe.com/xap/1.0/rights/">
  <rdf:RDF><rdf:Description rdf:about="" pdfaid:part="2" pdfaid:conformance="B" pdfuaid:part="1"
    xmp:CreatorTool="Writer" xmp:CreateDate="2020-01-02T03:04:05Z" xmp:ModifyDate="2020-06-07T08:09:10Z"
    pdf:Producer="Distiller" pdf:Keywords="alpha, beta" photoshop:Headline="H" photoshop:Credit="C"
    xmpRights:Marked="True" xmpRights:UsageTerms="Internal only">
    <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Main Title</rdf:li></rdf:Alt></dc:title>
    <dc:creator><rdf:Seq><rdf:li>Alice</rdf:li><rdf:li>Bob</rdf:li></rdf:Seq></dc:creator>
    <dc:description><rdf:Alt><rdf:li>About</rdf:li></rdf:Alt></dc:description>
    <dc:subject><rdf:Bag><rdf:li>kw1</rdf:li><rdf:li>kw2</rdf:li></rdf:Bag></dc:subject>
    <dc:rights><rdf:Alt><rdf:li>(c) Example</rdf:li></rdf:Alt></dc:rights>
  </rdf:Description></rdf:RDF></x:xmpmeta>`;
    expect(parseXmpProperties(xmp)).toMatchObject({
      'dc:title': 'Main Title',
      'dc:creator': 'Alice, Bob',
      'dc:description': 'About',
      'dc:subject': 'kw1, kw2',
      'dc:rights': '(c) Example',
      'xmp:CreatorTool': 'Writer',
      'xmp:CreateDate': '2020-01-02T03:04:05Z',
      'xmp:ModifyDate': '2020-06-07T08:09:10Z',
      'pdf:Producer': 'Distiller',
      'pdf:Keywords': 'alpha, beta',
      'pdfaid:part': '2',
      'pdfaid:conformance': 'B',
      'pdfuaid:part': '1',
      'photoshop:Headline': 'H',
      'photoshop:Credit': 'C',
      'xmpRights:Marked': 'True',
      'xmpRights:UsageTerms': 'Internal only',
    });
  });

  it('wires xmpProperties through parsePdf metadata', () => {
    const xmp = '<?xml?><rdf:Description xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" pdfaid:part="3" xmp:CreatorTool="Tool-X"/>';
    type PdfBody = string | { dict: string; data: string };
    const objects: Record<number, PdfBody> = {
      1: '<< /Type /Catalog /Pages 2 0 R /Metadata 4 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>',
      4: { dict: '<< /Type /Metadata /Subtype /XML >>', data: xmp },
    };
    const hdr = enc('%PDF-1.7\n');
    const parts: Uint8Array[] = [hdr];
    let off = hdr.length;
    const offs = new Map<number, number>();
    for (const n of [1, 2, 3, 4]) {
      offs.set(n, off);
      const body = objects[n]!;
      if (typeof body === 'string') {
        const chunk = enc(`${n} 0 obj\n${body}\nendobj\n`);
        parts.push(chunk);
        off += chunk.length;
      } else {
        const data = enc(body.data);
        const head = enc(`${n} 0 obj\n${body.dict.replace(/>>\s*$/, '')} /Length ${data.length} >>\nstream\n`);
        const tail = enc('\nendstream\nendobj\n');
        parts.push(head, data, tail);
        off += head.length + data.length + tail.length;
      }
    }
    const xrefAt = off;
    let xref = `xref\n0 5\n0000000000 65535 f \n`;
    for (const n of [1, 2, 3, 4]) xref += `${String(offs.get(n)).padStart(10, '0')} 00000 n \n`;
    xref += `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
    parts.push(enc(xref));
    const pdf = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) {
      pdf.set(p, o);
      o += p.length;
    }
    const doc = parsePdf(pdf);
    expect(doc.metadata.xmpProperties?.['pdfaid:part']).toBe('3');
    expect(doc.metadata.xmpProperties?.['xmp:CreatorTool']).toBe('Tool-X');
    expect(doc.diagnostics.some((d) => d.code === 'PDF_METADATA')).toBe(false);
  });
});

describe('Wave 21C PDF viewports, collections, ExtGState', () => {
  it('parses VP RL and GEO measure summaries', () => {
    const pdf = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200]
        /VP [ 5 0 R 6 0 R ] >>`,
      5: '<< /Type /Viewport /Name (Sheet A) /BBox [0 0 100 100] /Measure 7 0 R >>',
      6: '<< /Type /Viewport /BBox [10 10 90 90] /Measure 8 0 R >>',
      7: '<< /Type /Measure /Subtype /RL /R (1 in = 20 ft) >>',
      8: `<< /Type /Measure /Subtype /GEO /GCS << /Type /GEOGCS /EPSG 4326 >>
        /GPTS [40 -111 41 -110] /LPTS [0 0 1 1] /Bounds [0.1 0.2 0.9 0.8] >>`,
    });
    const reader = openPdf(pdf, findPdfHeader(pdf)!, new DiagnosticCollector());
    const page = reader.dict(reader.getObject(3))!;
    const vps = parsePdfViewportsAndMeasure(reader, page);
    expect(vps).toHaveLength(2);
    expect(vps[0]).toMatchObject({
      name: 'Sheet A',
      bbox: [0, 0, 100, 100],
      measureSubtype: 'RL',
      scaleRatio: '1 in = 20 ft',
    });
    expect(vps[1]).toMatchObject({
      measureSubtype: 'GEO',
      gcsType: 'GEOGCS',
      gpts: [
        [40, -111],
        [41, -110],
      ],
      lpts: [
        [0, 0],
        [1, 1],
      ],
      bounds: [0.1, 0.2, 0.9, 0.8],
    });
  });

  it('summarizes Collection and Threads', () => {
    const pdf = buildPdf({
      1: `<< /Type /Catalog /Pages 2 0 R
        /Collection << /View /D /D (cover.pdf) /Schema 10 0 R >>
        /Threads [ 20 0 R ] >>`,
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>',
      10: '<< /Type /CollectionSchema /Col1 << /Type /CollectionField /N (Name) >> /Col2 5 >>',
      20: '<< /Type /Thread /F 21 0 R /I 22 0 R >>',
      21: '<< /Type /Bead /N 21 0 R /V 21 0 R /P 3 0 R /R [0 0 10 10] >>',
      22: '<< /Title (Magazine lead) >>',
    });
    const reader = openPdf(pdf, findPdfHeader(pdf)!, new DiagnosticCollector());
    const catalog = reader.dict(reader.trailer.m.get('Root'))!;
    const summary = parsePdfCollectionAndThreads(reader, catalog);
    expect(summary.collection).toMatchObject({
      view: 'D',
      initialDocument: 'cover.pdf',
      schemaFieldNames: ['Col1', 'Col2'],
    });
    expect(summary.threads).toMatchObject({ threadCount: 1, beadCount: 1, titles: ['Magazine lead'] });
  });

  it('reads ExtGState print controls with op defaulting to OP', () => {
    const pdf = buildPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>',
      5: '<< /OP true /OPM 1 /HT /Default /TR 5 0 R /TR2 /Identity /BG 6 0 R /UCR 6 0 R >>',
    });
    const reader = openPdf(pdf, findPdfHeader(pdf)!, new DiagnosticCollector());
    const gs = reader.dict(reader.getObject(5))!;
    expect(inspectExtGStatePrintControls(reader, gs)).toEqual({
      OP: true,
      op: true,
      OPM: 1,
      HT: { present: true, isDefault: true },
      TR: true,
      TR2: 'Identity',
      BG: true,
      UCR: true,
    });
  });
});

describe('Wave 21C OPC digital signatures & relationships transform', () => {
  const sigXml = `${XML}
<Signature xmlns="${DS}" Id="sigRoot">
  <SignedInfo>
    <Reference URI="#idPackageObject"><DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/></Reference>
    <Reference URI="/word/document.xml?ContentType=application%2Fvnd.openxmlformats-officedocument.wordprocessingml.document.main%2Bxml"><DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/></Reference>
  </SignedInfo>
  <KeyInfo><X509Data><X509Certificate>AQID</X509Certificate></X509Data></KeyInfo>
  <Object Id="idPackageObject">
    <Manifest xmlns="${DS}">
      <Reference URI="/_rels/.rels?ContentType=application%2Fvnd.openxmlformats-package.relationships%2Bxml">
        <Transforms>
          <Transform Algorithm="${RT}">
            <RelationshipReference SourceId="rId2"/>
            <RelationshipsGroupReference SourceType="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"/>
          </Transform>
        </Transforms>
      </Reference>
    </Manifest>
    <SignatureProperties xmlns="${MDSSI}">
      <SignatureProperty Id="idSignatureTime">
        <SignatureTime><Format>YYYY-MM-DDThh:mmTZD</Format><Value>2024-05-01T12:00:00Z</Value></SignatureTime>
      </SignatureProperty>
    </SignatureProperties>
  </Object>
</Signature>`;

  function makeSignedDocx(): Uint8Array {
    return zipSync({
      '[Content_Types].xml': strToU8(
        `${XML}<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/_xmlsignatures/sig1.xml" ContentType="application/vnd.openxmlformats-package.digital-signature-xmlsignature+xml"/><Override PartName="/_xmlsignatures/origin.sigs" ContentType="application/vnd.openxmlformats-package.digital-signature-origin"/></Types>`,
      ),
      '_rels/.rels': strToU8(
        `${XML}<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rIdSig" Type="http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/origin" Target="_xmlsignatures/origin.sigs"/></Relationships>`,
      ),
      '_xmlsignatures/origin.sigs': strToU8(''),
      '_xmlsignatures/_rels/origin.sigs.rels': strToU8(
        `${XML}<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/package/2006/relationships/digital-signature/signature" Target="sig1.xml"/></Relationships>`,
      ),
      '_xmlsignatures/sig1.xml': strToU8(sigXml),
      'word/document.xml': strToU8(`${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>`),
    });
  }

  it('parseOpcDigitalSignatures discovers origin and signature markup', () => {
    const archive = readArchive(makeSignedDocx());
    const summary = parseOpcDigitalSignatures(archive);
    expect(summary.originPart).toBe('_xmlsignatures/origin.sigs');
    expect(summary.signatures).toHaveLength(1);
    const sig = summary.signatures[0]!;
    expect(sig.hasX509Certificate).toBe(true);
    expect(sig.signatureTime).toBe('2024-05-01T12:00:00Z');
    expect(sig.signedInfoReferences.map((r) => r.uri)).toContain('#idPackageObject');
    expect(sig.relationshipsTransformTargets?.[0]?.relationshipIds).toEqual(['rId2']);
  });

  it('validateOpcRelationshipsTransform filters, sorts, and injects Internal TargetMode', () => {
    const rels = `${XML}<Relationships xmlns="${REL}">
      <Relationship Id="rIdB" Type="http://example/typeB" Target="b.xml"/>
      <Relationship Id="rIdA" Type="http://example/typeA" Target="a.xml" TargetMode="External"/>
      <Relationship Id="rIdC" Type="http://example/other" Target="c.xml"/>
    </Relationships>`;
    const out = validateOpcRelationshipsTransform(rels, ['rIdC'], ['http://example/TypeA']);
    expect(out).toContain('Id="rIdA"');
    expect(out).toContain('Id="rIdC"');
    expect(out.indexOf('rIdA')).toBeLessThan(out.indexOf('rIdC'));
    expect(out).toContain('TargetMode="Internal"');
    expect(out).not.toContain('rIdB');
  });
});

describe('Wave 21C MS-OFFCRYPTO inspection', () => {
  it('detects Agile 4.4 EncryptionInfo', () => {
    const header = new Uint8Array(8);
    header[0] = 4;
    header[2] = 4;
    header[4] = 0x40;
    header[5] = 0;
    header[6] = 0;
    header[7] = 0;
    const xml =
      '<encryption xmlns="http://schemas.microsoft.com/office/2006/encryption"><keyData cipherAlgorithm="AES" hashAlgorithm="SHA512" keyBits="256" saltSize="16" blockSize="16" hashSize="64" saltValue="AA=="/><keyEncryptors><keyEncryptor uri="http://schemas.microsoft.com/office/2006/keyEncryptor/password"><p:encryptedKey spinCount="100000" xmlns:p="http://schemas.microsoft.com/office/2006/keyEncryptor/password"/></keyEncryptor></keyEncryptors></encryption>';
    const bytes = new Uint8Array(header.length + xml.length);
    bytes.set(header, 0);
    bytes.set(enc(xml), header.length);
    expect(inspectOffcryptoEncryptionInfo(bytes)).toMatchObject({
      scheme: 'agile',
      versionMajor: 4,
      versionMinor: 4,
      cipherAlgorithm: 'AES',
      hashAlgorithm: 'SHA512',
      keyBits: 256,
      spinCount: 100000,
    });
  });

  it('detects Standard ECMA encryption header fields', () => {
    const bytes = new Uint8Array(64);
    bytes[0] = 4;
    bytes[2] = 2;
    const view = new DataView(bytes.buffer);
    view.setUint32(4, 0x00000024, true);
    view.setInt32(12, 0x00006610, true);
    view.setInt32(16, 0x00008004, true);
    view.setUint32(20, 256, true);
    expect(inspectOffcryptoEncryptionInfo(bytes)).toMatchObject({
      scheme: 'standard',
      cipherAlgorithm: 'AES-256',
      hashAlgorithm: 'SHA-1',
      keyBits: 256,
      spinCount: 50000,
    });
  });

  it('parseMsipSensitivityLabels groups MSIP_Label guid fields', () => {
    const guid = '{11111111-2222-3333-4444-555555555555}';
    const labels = parseMsipSensitivityLabels({
      [`MSIP_Label_${guid}_Enabled`]: 'true',
      [`MSIP_Label_${guid}_Name`]: 'Confidential',
      [`MSIP_Label_${guid}_SiteId`]: '{aaaa}',
      [`MSIP_Label_${guid}_SetDate`]: '2024-01-01T00:00:00Z',
      [`MSIP_Label_${guid}_Method`]: 'Standard',
      unrelated: 'skip',
    });
    expect(labels).toEqual([
      {
        guid,
        enabled: 'true',
        name: 'Confidential',
        siteId: '{aaaa}',
        setDate: '2024-01-01T00:00:00Z',
        method: 'Standard',
      },
    ]);
  });
});