import { createCipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync, strToU8, zipSync } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWasmCrypto, type WasmCryptoModule } from '@office-document-viewer/wasm-crypto';
import { DocumentParseError, readArchive } from '../src/archive/zip.js';
import { decryptOdfArchive } from '../src/formats/odf/decrypt.js';
import { parseOdpArchive } from '../src/formats/odf/odp.js';
import { parseOdtArchive } from '../src/formats/odf/odt.js';
import { decryptOoxmlCfbf, readCfbfStreams } from '../src/formats/ooxml/decrypt.js';
import { parseDocx } from '../src/formats/docx/index.js';
import { parsePptxArchive } from '../src/formats/pptx/index.js';

const wasmPath = fileURLToPath(new URL('../../wasm-crypto/wasm/odv_wasm_crypto.wasm', import.meta.url));
const wasmBytes = readFileSync(wasmPath);

const MANIFEST = 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0';
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';

const ODF_DECL = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"',
].join(' ');

let wasm: WasmCryptoModule;

beforeAll(async () => {
  wasm = await loadWasmCrypto(wasmBytes);
});

function paragraphText(doc: { sections: { blocks: readonly { kind: string; children?: readonly { kind: string; text?: string }[] }[] }[] }): string {
  const blocks = doc.sections[0]?.blocks ?? [];
  return blocks
    .filter((b) => b.kind === 'paragraph')
    .map((b) => (b.children ?? []).map((c) => (c.kind === 'text' ? c.text : '')).join(''))
    .join(' ');
}

function b64(buf: Uint8Array): string {
  return Buffer.from(buf).toString('base64');
}

async function encryptOdtContent(
  password: string,
  plainContentXml: string,
  variant: 'gcm-argon2' | 'cbc-pbkdf2',
): Promise<{ archiveBytes: Uint8Array; checksum?: Uint8Array; checksumType?: string }> {
  const deflated = deflateSync(strToU8(plainContentXml));
  const passwordBytes = new TextEncoder().encode(password);
  const startKey = wasm.sha256(passwordBytes);
  let ciphertext: Uint8Array;
  let cipherAttr: string;
  let iv: Uint8Array;
  let salt: Uint8Array;
  let kdfAttrs: string;
  let checksum: Uint8Array | undefined;
  let checksumType: string | undefined;

  if (variant === 'gcm-argon2') {
    salt = randomBytes(16);
    iv = randomBytes(12);
    const key = wasm.deriveArgon2id({
      password: startKey,
      salt,
      iterations: 2,
      memoryKiB: 256,
      lanes: 1,
      keyLen: 32,
    });
    const enc = createCipheriv('aes-256-gcm', Buffer.from(key), iv);
    ciphertext = new Uint8Array(Buffer.concat([enc.update(deflated), enc.final(), enc.getAuthTag()]));
    cipherAttr = 'http://www.w3.org/2009/xmlenc11#aes256-gcm';
    kdfAttrs = `manifest:key-derivation-name="argon2id" manifest:iteration-count="2" manifest:memory="256" manifest:lanes="1" manifest:key-size="32" manifest:salt="${b64(salt)}"`;
  } else {
    salt = randomBytes(8);
    iv = randomBytes(16);
    const key = wasm.derivePbkdf2({
      password: startKey,
      salt,
      iterations: 1024,
      keyLen: 32,
      hash: 'sha1',
    });
    const enc = createCipheriv('aes-256-cbc', Buffer.from(key), iv);
    ciphertext = new Uint8Array(Buffer.concat([enc.update(deflated), enc.final()]));
    cipherAttr = 'http://www.w3.org/2001/04/xmlenc#aes256-cbc';
    kdfAttrs = `manifest:key-derivation-name="PBKDF2" manifest:iteration-count="1024" manifest:key-size="32" manifest:salt="${b64(salt)}"`;
    const sample = deflated.subarray(0, Math.min(1024, deflated.length));
    checksum = wasm.sha256(sample);
    checksumType = 'SHA256/1K';
  }

  const checksumXml =
    checksum === undefined
      ? ''
      : `<manifest:checksum manifest:checksum-type="${checksumType}">${b64(checksum)}</manifest:checksum>`;
  const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="${MANIFEST}" manifest:version="1.3">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml" manifest:size="${deflated.length}">
    <manifest:encryption-data>
      <manifest:algorithm manifest:algorithm-name="${cipherAttr}" manifest:initialisation-vector="${b64(iv)}"/>
      <manifest:start-key-generation manifest:start-key-generation-name="SHA-256"/>
      <manifest:key-derivation ${kdfAttrs}/>
      ${checksumXml}
    </manifest:encryption-data>
  </manifest:file-entry>
</manifest:manifest>`;

  const archiveBytes = zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'META-INF/manifest.xml': strToU8(manifest),
    'content.xml': ciphertext,
  });
  return { archiveBytes, ...(checksum !== undefined ? { checksum, checksumType } : {}) };
}

function odtContent(paragraph: string): string {
  return `<?xml version="1.0"?><office:document-content ${ODF_DECL} office:version="1.4"><office:body><office:text><text:p>${paragraph}</text:p></office:text></office:body></office:document-content>`;
}

describe('ODF client-side decryption', () => {
  it('decrypts ODF 1.4 AES-256-GCM + Argon2id and parses paragraphs', async () => {
    const password = 'odf14-pass';
    const plain = odtContent('Argon2 hello world');
    const { archiveBytes } = await encryptOdtContent(password, plain, 'gcm-argon2');
    const encArchive = readArchive(archiveBytes);
    const clear = await decryptOdfArchive(encArchive, password, wasm);
    const doc = parseOdtArchive(clear);
    expect(paragraphText(doc)).toBe('Argon2 hello world');
  });

  it('decrypts ODF 1.3 AES-256-CBC + PBKDF2 + SHA256/1K and parses paragraphs', async () => {
    const password = 'odf13-pass';
    const plain = odtContent('PBKDF2 paragraph text');
    const { archiveBytes } = await encryptOdtContent(password, plain, 'cbc-pbkdf2');
    const encArchive = readArchive(archiveBytes);
    const clear = await decryptOdfArchive(encArchive, password, wasm);
    const doc = parseOdtArchive(clear);
    expect(paragraphText(doc)).toBe('PBKDF2 paragraph text');
  });

  it('throws ENCRYPTED_DOCUMENT on wrong ODF password', async () => {
    const { archiveBytes } = await encryptOdtContent('secret', odtContent('x'), 'gcm-argon2');
    const encArchive = readArchive(archiveBytes);
    await expect(decryptOdfArchive(encArchive, 'wrong', wasm)).rejects.toMatchObject({
      code: 'ENCRYPTED_DOCUMENT',
    } satisfies Partial<DocumentParseError>);
  });
});

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  b[0] = n & 0xff;
  b[1] = (n >> 8) & 0xff;
  b[2] = (n >> 16) & 0xff;
  b[3] = (n >> 24) & 0xff;
  return b;
}

function buildCfbf(streams: Record<string, Uint8Array>): Uint8Array {
  const ssize = 512;
  const names = Object.keys(streams);
  const entries: { name: string; type: number; data: Uint8Array; start: number }[] = [
    { name: 'Root Entry', type: 5, data: new Uint8Array(), start: 0xffff_fffe },
    ...names.map((name) => ({ name, type: 2, data: streams[name]!, start: 0 })),
  ];

  const sectorData: Uint8Array[] = [];
  const fat: number[] = [];

  const allocSector = (bytes: Uint8Array): number => {
    const chain: number[] = [];
    for (let off = 0; off < bytes.length || chain.length === 0; off += ssize) {
      const sec = new Uint8Array(ssize);
      sec.set(bytes.subarray(off, off + ssize));
      chain.push(fat.length);
      fat.push(0xffff_fffe);
      sectorData.push(sec);
    }
    for (let i = 0; i < chain.length - 1; i++) fat[chain[i]!] = chain[i + 1]!;
    return chain[0] ?? 0xffff_fffe;
  };

  for (const entry of entries) {
    if (entry.type === 2) entry.start = allocSector(entry.data);
  }

  const dirBytes = new Uint8Array(Math.ceil((entries.length * 128) / ssize) * ssize);
  entries.forEach((e, i) => {
    const off = i * 128;
    const nameUtf16 = Buffer.from(e.name, 'utf16le');
    dirBytes.set(nameUtf16.subarray(0, Math.min(62, nameUtf16.length)), off);
    new DataView(dirBytes.buffer).setUint16(off + 64, Math.min(64, nameUtf16.length + 2), true);
    dirBytes[off + 66] = e.type;
    new DataView(dirBytes.buffer).setUint32(off + 116, e.start, true);
    new DataView(dirBytes.buffer).setUint32(off + 120, e.data.length, true);
  });
  const dirStart = allocSector(dirBytes);

  const dataSectors = fat.length;
  const fatSectors = Math.max(1, Math.ceil((dataSectors + 1) / (ssize / 4)));
  const fatStart = dataSectors;
  for (let i = 0; i < fatSectors; i++) {
    fat.push(i + 1 < fatSectors ? fatStart + i + 1 : 0xffff_fffd);
    sectorData.push(new Uint8Array(ssize));
  }
  for (let i = 0; i < fat.length; i++) {
    const fatSector = fatStart + Math.floor(i / (ssize / 4));
    const slot = i % (ssize / 4);
    new DataView(sectorData[fatSector]!.buffer).setUint32(slot * 4, fat[i]!, true);
  }

  const header = new Uint8Array(ssize);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  new DataView(header.buffer).setUint16(24, 3, true);
  new DataView(header.buffer).setUint16(26, 3, true);
  new DataView(header.buffer).setUint16(28, 0xfffe, true);
  new DataView(header.buffer).setUint16(30, 9, true);
  new DataView(header.buffer).setUint16(32, 6, true);
  new DataView(header.buffer).setUint32(44, Math.ceil((entries.length * 128) / ssize), true);
  new DataView(header.buffer).setUint32(48, dirStart, true);
  new DataView(header.buffer).setUint32(56, 4096, true);
  new DataView(header.buffer).setUint32(60, 0xffff_fffe, true);
  new DataView(header.buffer).setUint32(64, 0, true);
  for (let i = 0; i < 109; i++) new DataView(header.buffer).setUint32(76 + i * 4, 0xffff_fffe, true);
  for (let i = 0; i < fatSectors; i++) new DataView(header.buffer).setUint32(76 + i * 4, fatStart + i, true);

  const file = new Uint8Array(ssize + sectorData.length * ssize);
  file.set(header, 0);
  for (let i = 0; i < sectorData.length; i++) file.set(sectorData[i]!, ssize + i * ssize);
  return file;
}

async function agileHash(data: Uint8Array, algo: 'sha256'): Promise<Uint8Array> {
  return wasm.sha256(data);
}

async function buildAgileEncryptedDocx(password: string, paragraph: string): Promise<Uint8Array> {
  const docx = zipSync({
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(`<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`,
    ),
    'word/_rels/document.xml.rels': strToU8(
      `<?xml version="1.0"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="document.xml"/></Relationships>`,
    ),
  });

  const keyDataSalt = randomBytes(16);
  const encKeySalt = randomBytes(16);
  const spinCount = 1000;
  const hash = 'sha256';

  const pw = Buffer.from(password, 'utf16le');
  let h = await agileHash(new Uint8Array(Buffer.concat([encKeySalt, pw])), hash);
  for (let i = 0; i < spinCount; i++) {
    h = await agileHash(new Uint8Array(Buffer.concat([u32le(i), h])), hash);
  }
  const pwdKey = h;

  const blockKey = async (block: number, salt: Uint8Array) =>
    agileHash(new Uint8Array(Buffer.concat([salt, u32le(block)])), hash);

  const verifierInput = randomBytes(16);
  const verifierHash = await agileHash(verifierInput, hash);
  const enc = async (plain: Uint8Array, block: number, salt: Uint8Array) => {
    const iv = Buffer.from((await blockKey(block, salt)).subarray(0, 16));
    const c = createCipheriv('aes-256-cbc', Buffer.from(pwdKey.subarray(0, 32)), iv);
    return new Uint8Array(Buffer.concat([c.update(plain), c.final()]));
  };
  const segmentKeyPlain = randomBytes(32);
  const encVerifierInput = await enc(verifierInput, 0, encKeySalt);
  const encVerifierHash = await enc(verifierHash, 1, encKeySalt);
  const encKeyValue = await enc(segmentKeyPlain, 2, encKeySalt);

  const plainSize = Buffer.alloc(8);
  plainSize.writeBigUInt64LE(BigInt(docx.length));
  const packagePlain = Buffer.concat([plainSize, Buffer.from(docx)]);
  const segmentSize = 4096;
  const encParts: Uint8Array[] = [];
  for (let seg = 0; seg * segmentSize < packagePlain.length; seg++) {
    const chunk = packagePlain.subarray(seg * segmentSize, Math.min(packagePlain.length, (seg + 1) * segmentSize));
    const iv = Buffer.from((await blockKey(seg, keyDataSalt)).subarray(0, 16));
    const c = createCipheriv('aes-256-cbc', Buffer.from(segmentKeyPlain.subarray(0, 32)), iv);
    const padded =
      chunk.length % 16 === 0
        ? chunk
        : Buffer.concat([chunk, Buffer.alloc(16 - (chunk.length % 16))]);
    encParts.push(new Uint8Array(Buffer.concat([c.update(padded), c.final()])));
  }
  const encPackage = Buffer.concat(encParts.map((p) => Buffer.from(p)));

  const encryptionXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<encryption xmlns="http://schemas.microsoft.com/office/2006/encryption" xmlns:p="http://schemas.microsoft.com/office/2006/keyEncryptor/password">
  <keyData saltSize="16" blockSize="16" keyBits="256" hashSize="32" cipherAlgorithm="AES" cipherChaining="ChainingModeCBC" hashAlgorithm="SHA256" saltValue="${b64(keyDataSalt)}"/>
  <dataIntegrity encryptedHmacKey="AA==" encryptedHmacValue="AA=="/>
  <keyEncryptors><keyEncryptor uri="http://schemas.microsoft.com/office/2006/keyEncryptor/password"><p:encryptedKey spinCount="${spinCount}" saltSize="16" blockSize="16" keyBits="256" hashSize="32" cipherAlgorithm="AES" cipherChaining="ChainingModeCBC" hashAlgorithm="SHA256" saltValue="${b64(encKeySalt)}" encryptedVerifierHashInput="${b64(encVerifierInput)}" encryptedVerifierHashValue="${b64(encVerifierHash)}" encryptedKeyValue="${b64(encKeyValue)}"/></keyEncryptor></keyEncryptors>
</encryption>`;

  const encInfo = Buffer.concat([Buffer.from([4, 0, 0, 0, 4, 0, 0, 0]), Buffer.from(encryptionXml)]);
  const cfbf = buildCfbf({
    EncryptionInfo: new Uint8Array(encInfo),
    EncryptedPackage: new Uint8Array(encPackage),
  });
  return cfbf;
}

describe('OOXML Agile CFBF decryption', () => {
  it('readCfbfStreams round-trips simple streams', () => {
    const cfbf = buildCfbf({ 'EncryptionInfo': strToU8('info-bytes'), 'EncryptedPackage': strToU8('pkg-bytes') });
    const streams = readCfbfStreams(cfbf);
    expect(new TextDecoder().decode(streams.get('EncryptionInfo'))).toBe('info-bytes');
    expect(new TextDecoder().decode(streams.get('EncryptedPackage'))).toBe('pkg-bytes');
  });
  it('decrypts synthetic agile-encrypted docx and parses paragraphs', async () => {
    const bytes = await buildAgileEncryptedDocx('docx-pass', 'Decrypted DOCX line');
    const streams = readCfbfStreams(bytes);
    expect(streams.has('EncryptionInfo')).toBe(true);
    expect(streams.has('EncryptedPackage')).toBe(true);
    const zipBytes = await decryptOoxmlCfbf(bytes, 'docx-pass', wasm);
    const doc = parseDocx(zipBytes);
    expect(paragraphText(doc)).toBe('Decrypted DOCX line');
  });

  it('throws ENCRYPTED_DOCUMENT on wrong OOXML password', async () => {
    const bytes = await buildAgileEncryptedDocx('right', 'x');
    await expect(decryptOoxmlCfbf(bytes, 'wrong', wasm)).rejects.toMatchObject({
      code: 'ENCRYPTED_DOCUMENT',
    } satisfies Partial<DocumentParseError>);
  });
});

function makePlaybackPptx(): Uint8Array {
  const timing = `<p:timing><p:tnLst><p:par><p:cTn nodeType="clickEffect"><p:tgtEl><p:spTgt spid="3"/></p:tgtEl></p:cTn></p:par></p:tnLst></p:timing>`;
  const slide1 = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name=""><a:hlinkClick r:id="rId2" action="ppaction://hlinkshowjump?jump=nextslide"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Jump</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name=""/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr></p:sp></p:spTree></p:cSld>${timing}</p:sld>`;
  const slide2 = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name=""/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Two</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const rels = (inner: string) => `<?xml version="1.0"?><Relationships xmlns="${REL}">${inner}</Relationships>`;
  return zipSync({
    '[Content_Types].xml': strToU8(`<?xml version="1.0"?><Types xmlns="${CT}"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`),
    '_rels/.rels': strToU8(rels(`<Relationship Id="rId1" Type="${R}/officeDocument" Target="ppt/presentation.xml"/>`)),
    'ppt/presentation.xml': strToU8(`<?xml version="1.0"?><p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`),
    'ppt/_rels/presentation.xml.rels': strToU8(
      rels(`<Relationship Id="rId1" Type="${R}/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="${R}/slide" Target="slides/slide2.xml"/>`),
    ),
    'ppt/slides/slide1.xml': strToU8(slide1),
    'ppt/slides/slide2.xml': strToU8(slide2),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(rels('')),
    'ppt/slides/_rels/slide2.xml.rels': strToU8(rels('')),
  });
}

const ODP_NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
  'xmlns:anim="urn:oasis:names:tc:opendocument:xmlns:animation:1.0"',
  'xmlns:smil="urn:oasis:names:tc:opendocument:xmlns:smil-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
].join(' ');

function makePlaybackOdp(): Uint8Array {
  const content = `<?xml version="1.0"?><office:document-content ${ODP_NS} office:version="1.3"><office:body><office:presentation>
    <draw:page draw:name="slideA">
      <anim:par presentation:node-type="on-click" smil:targetElement="box-a"/>
      <draw:frame draw:id="box-a" svg:width="5cm" svg:height="2cm">
        <draw:text-box><text:p>Alpha</text:p></draw:text-box>
        <presentation:event-listener presentation:action="show" xlink:href="#slideB"/>
      </draw:frame>
    </draw:page>
    <draw:page draw:name="slideB">
      <draw:frame draw:id="box-b" svg:width="5cm" svg:height="2cm"><draw:text-box><text:p>Beta</text:p></draw:text-box></draw:frame>
    </draw:page>
  </office:presentation></office:body></office:document-content>`;
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(content),
    'META-INF/manifest.xml': strToU8(
      `<?xml version="1.0"?><manifest:manifest xmlns:manifest="${MANIFEST}"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>`,
    ),
  });
}

describe('presentation click-step playback metadata', () => {
  it('populates PPTX animationSteps and slideJumpIndex', () => {
    const pres = parsePptxArchive(readArchive(makePlaybackPptx()));
    expect(pres.slides[0]?.animationSteps).toEqual([{ elementIds: ['shape-3'], trigger: 'click' }]);
    const jumper = pres.slides[0]?.elements.find((e) => e.slideJumpIndex !== undefined);
    expect(jumper?.slideJumpIndex).toBe(1);
  });

  it('populates ODP animationSteps and slideJumpIndex', () => {
    const pres = parseOdpArchive(readArchive(makePlaybackOdp()));
    expect(pres.slides[0]?.animationSteps).toEqual([{ elementIds: ['box-a'], trigger: 'click' }]);
    const jumper = pres.slides[0]?.elements.find((e) => e.id === 'box-a');
    expect(jumper?.slideJumpIndex).toBe(1);
  });
});