import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseOdp, parseOdt } from '../src/formats/odf/index.js';
import { parsePptx } from '../src/formats/pptx/index.js';
import { validateDocumentIR } from '../src/index.js';

const ODF_NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
].join(' ');

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

/** Synthetic SFNT whose first four bytes are TTF magic, followed by a unique payload. */
function fakeTtf(tag: string): Uint8Array {
  const payload = new TextEncoder().encode(tag);
  const bytes = new Uint8Array(4 + payload.length);
  bytes.set([0x00, 0x01, 0x00, 0x00], 0);
  bytes.set(payload, 4);
  return bytes;
}

/** Minimal uncompressed EOT v1 wrapping `sfnt` (magic 0x504C at offset 34, flags bit 0 clear). */
function wrapUncompressedEot(sfnt: Uint8Array, flags = 0): Uint8Array {
  const headerLen = 96;
  const out = new Uint8Array(headerLen + sfnt.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, true);
  view.setUint32(4, sfnt.length, true);
  view.setUint32(8, 0x00010000, true);
  view.setUint32(12, flags, true);
  view.setUint16(34, 0x504c, true);
  out.set(sfnt, headerLen);
  return out;
}

function fontFace(name: string, family: string, href: string, extra = ''): string {
  return `<style:font-face style:name="${name}" svg:font-family="'${family}'"${extra}>
    <svg:font-face-src>
      <svg:font-face-uri xlink:href="${href}" xlink:type="simple">
        <svg:font-face-format svg:string="truetype"/>
      </svg:font-face-uri>
    </svg:font-face-src>
  </style:font-face>`;
}

function makeOdt(opts: {
  stylesFonts: string;
  contentFonts?: string;
  files?: Record<string, Uint8Array>;
}): Uint8Array {
  const styles = `<?xml version="1.0"?><office:document-styles ${ODF_NS}>
    <office:font-face-decls>${opts.stylesFonts}</office:font-face-decls>
  </office:document-styles>`;
  const contentDecls =
    opts.contentFonts !== undefined ? `<office:font-face-decls>${opts.contentFonts}</office:font-face-decls>` : '';
  const content = `<?xml version="1.0"?><office:document-content ${ODF_NS}>
    ${contentDecls}
    <office:body><office:text><text:p>Hello</text:p></office:text></office:body>
  </office:document-content>`;
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(content),
    'styles.xml': strToU8(styles),
    ...opts.files,
  });
}

function makeOdp(opts: { stylesFonts: string; files?: Record<string, Uint8Array> }): Uint8Array {
  const styles = `<?xml version="1.0"?><office:document-styles ${ODF_NS}>
    <office:font-face-decls>${opts.stylesFonts}</office:font-face-decls>
  </office:document-styles>`;
  const content = `<?xml version="1.0"?><office:document-content ${ODF_NS}>
    <office:body><office:presentation><draw:page draw:name="page1"/></office:presentation></office:body>
  </office:document-content>`;
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(content),
    'styles.xml': strToU8(styles),
    ...opts.files,
  });
}

function makePptx(opts: {
  embeddedLst: string;
  rels: string;
  files: Record<string, Uint8Array>;
}): Uint8Array {
  const presentation = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">
  <p:sldIdLst/>
  <p:sldSz cx="9144000" cy="6858000"/>
  ${opts.embeddedLst}
</p:presentation>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="ttf" ContentType="application/x-font-ttf"/>
  <Default Extension="fntdata" ContentType="application/x-fontdata"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
</Types>`;
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'ppt/presentation.xml': strToU8(presentation),
    'ppt/_rels/presentation.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}">${opts.rels}</Relationships>`,
    ),
    ...opts.files,
  });
}

describe('ODT embedded fonts (ODF 1.3 §16.23)', () => {
  const regular = fakeTtf('ODT-REGULAR');
  const bold = fakeTtf('ODT-BOLD');

  it('extracts regular + bold TTF from styles.xml into fonts and assets', () => {
    const doc = parseOdt(
      makeOdt({
        stylesFonts:
          fontFace('TestSerif', 'TestSerif', 'Fonts/TestSerif.ttf') +
          fontFace('TestSerifBold', 'TestSerif', 'Fonts/TestSerif-Bold.ttf', ' svg:font-weight="bold"'),
        files: {
          'Fonts/TestSerif.ttf': regular,
          'Fonts/TestSerif-Bold.ttf': bold,
        },
      }),
    );
    validateDocumentIR(doc);
    const font = doc.fonts.find((f) => f.name === 'TestSerif');
    expect(font).toBeDefined();
    expect(font?.embedded?.regularAssetId).toBeDefined();
    expect(font?.embedded?.boldAssetId).toBeDefined();
    expect(font?.embedded?.regularAssetId).not.toBe(font?.embedded?.boldAssetId);

    const regularAsset = doc.assets[font!.embedded!.regularAssetId!];
    const boldAsset = doc.assets[font!.embedded!.boldAssetId!];
    expect(regularAsset).toBeDefined();
    expect(boldAsset).toBeDefined();
    expect(regularAsset?.mimeType).toBe('font/ttf');
    expect(boldAsset?.mimeType).toBe('font/ttf');
    expect(regularAsset?.bytes).toEqual(regular);
    expect(boldAsset?.bytes).toEqual(bold);
    expect(regularAsset?.id).toMatch(/^odf-font-\d+$/);
  });

  it('rejects https:// external font URLs and does not create an asset', () => {
    const doc = parseOdt(
      makeOdt({
        stylesFonts:
          fontFace('TestSerif', 'TestSerif', 'Fonts/TestSerif.ttf') +
          fontFace('Evil', 'Evil', 'https://evil.example/font.ttf'),
        files: { 'Fonts/TestSerif.ttf': regular },
      }),
    );
    const local = doc.fonts.find((f) => f.name === 'TestSerif');
    expect(local?.embedded?.regularAssetId).toBeDefined();
    expect(doc.assets[local!.embedded!.regularAssetId!]?.bytes).toEqual(regular);

    const evil = doc.fonts.find((f) => f.name === 'Evil');
    expect(evil?.embedded).toBeUndefined();
    for (const asset of Object.values(doc.assets)) {
      expect(asset.fileName).not.toBe('font.ttf');
      expect(new TextDecoder().decode(asset.bytes)).not.toContain('evil.example');
    }
    expect(doc.diagnostics.some((d) => d.code === 'EXTERNAL_FONT')).toBe(true);
  });

  it('normalizes ./ hrefs and skips corrupt magic with a warning', () => {
    const junk = new Uint8Array([0xff, 0x00, 0x00, 0x00, 0x11]);
    const doc = parseOdt(
      makeOdt({
        stylesFonts:
          fontFace('TestSerif', 'TestSerif', './Fonts/TestSerif.ttf') +
          fontFace('Broken', 'Broken', 'Fonts/broken.ttf'),
        files: {
          'Fonts/TestSerif.ttf': regular,
          'Fonts/broken.ttf': junk,
        },
      }),
    );
    expect(doc.fonts.find((f) => f.name === 'TestSerif')?.embedded?.regularAssetId).toBeDefined();
    expect(doc.fonts.find((f) => f.name === 'Broken')?.embedded).toBeUndefined();
    expect(doc.diagnostics.some((d) => d.code === 'EMBEDDED_FONT')).toBe(true);
  });
});

describe('ODP embedded fonts (ODF 1.3 §16.23)', () => {
  it('populates fonts and assets from styles.xml font-face-uri', () => {
    const regular = fakeTtf('ODP-REGULAR');
    const italic = fakeTtf('ODP-ITALIC');
    const doc = parseOdp(
      makeOdp({
        stylesFonts:
          fontFace('DeckSans', 'DeckSans', 'Fonts/DeckSans.ttf') +
          fontFace('DeckSansItalic', 'DeckSans', 'Fonts/DeckSans-Italic.ttf', ' svg:font-style="italic"'),
        files: {
          'Fonts/DeckSans.ttf': regular,
          'Fonts/DeckSans-Italic.ttf': italic,
        },
      }),
    );
    validateDocumentIR(doc);
    expect(doc.kind).toBe('presentation');
    expect(doc.format).toBe('odp');
    const font = doc.fonts.find((f) => f.name === 'DeckSans');
    expect(font?.embedded?.regularAssetId).toBeDefined();
    expect(font?.embedded?.italicAssetId).toBeDefined();
    expect(doc.assets[font!.embedded!.regularAssetId!]?.bytes).toEqual(regular);
    expect(doc.assets[font!.embedded!.italicAssetId!]?.bytes).toEqual(italic);
    expect(doc.assets[font!.embedded!.regularAssetId!]?.mimeType).toBe('font/ttf');
  });
});

describe('PPTX embedded fonts (ECMA-376 §19.2.1.11)', () => {
  const regularTtf = fakeTtf('PPTX-REGULAR');
  const boldSfnt = fakeTtf('PPTX-BOLD-EOT');
  const boldEot = wrapUncompressedEot(boldSfnt);

  it('extracts raw TTF and uncompressed EOT .fntdata into unwrapped SFNT assets', () => {
    const doc = parsePptx(
      makePptx({
        embeddedLst: `<p:embeddedFontLst>
          <p:embeddedFont>
            <p:font typeface="CustomDeckFont" panose="020B0604020202020204"/>
            <p:regular r:id="rId7"/>
            <p:bold r:id="rId8"/>
          </p:embeddedFont>
        </p:embeddedFontLst>`,
        rels: `
          <Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/font1.ttf"/>
          <Relationship Id="rId8" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/font2.fntdata"/>`,
        files: {
          'ppt/fonts/font1.ttf': regularTtf,
          'ppt/fonts/font2.fntdata': boldEot,
        },
      }),
    );
    validateDocumentIR(doc);
    const font = doc.fonts.find((f) => f.name === 'CustomDeckFont');
    expect(font).toBeDefined();
    expect(font?.panose1).toBe('020B0604020202020204');
    expect(font?.embedded?.regularAssetId).toBeDefined();
    expect(font?.embedded?.boldAssetId).toBeDefined();

    const regularAsset = doc.assets[font!.embedded!.regularAssetId!];
    const boldAsset = doc.assets[font!.embedded!.boldAssetId!];
    expect(regularAsset?.mimeType).toBe('font/ttf');
    expect(boldAsset?.mimeType).toBe('font/ttf');
    expect(regularAsset?.bytes).toEqual(regularTtf);
    expect(boldAsset?.bytes).toEqual(boldSfnt);
    expect(boldAsset?.bytes).not.toEqual(boldEot);
    expect(regularAsset?.id).toMatch(/^pptx-font-\d+$/);
  });

  it('unwraps uncompressed subsetted (0x1) and XOR-obfuscated (0x10000000) EOT payloads', () => {
    const subsetEot = wrapUncompressedEot(boldSfnt, 0x00000001);
    const xoredPayload = boldSfnt.map((b) => b ^ 0x50);
    const xorEot = wrapUncompressedEot(xoredPayload, 0x10000001);
    const doc = parsePptx(
      makePptx({
        embeddedLst: `<p:embeddedFontLst>
          <p:embeddedFont>
            <p:font typeface="SubsetDeck"/>
            <p:regular r:id="rId7"/>
            <p:bold r:id="rId8"/>
          </p:embeddedFont>
        </p:embeddedFontLst>`,
        rels: `
          <Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/font1.fntdata"/>
          <Relationship Id="rId8" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/font2.fntdata"/>`,
        files: {
          'ppt/fonts/font1.fntdata': subsetEot,
          'ppt/fonts/font2.fntdata': xorEot,
        },
      }),
    );
    const font = doc.fonts.find((f) => f.name === 'SubsetDeck');
    expect(font?.embedded?.regularAssetId).toBeDefined();
    expect(font?.embedded?.boldAssetId).toBeDefined();
    expect(doc.assets[font!.embedded!.regularAssetId!]?.bytes).toEqual(boldSfnt);
    expect(doc.assets[font!.embedded!.boldAssetId!]?.bytes).toEqual(boldSfnt);
  });

  it('skips compressed MTX EOT (0x4) instead of emitting broken bytes', () => {
    const compressed = wrapUncompressedEot(boldSfnt, 0x00000004);
    const doc = parsePptx(
      makePptx({
        embeddedLst: `<p:embeddedFontLst>
          <p:embeddedFont>
            <p:font typeface="CompressedDeck"/>
            <p:regular r:id="rId7"/>
          </p:embeddedFont>
        </p:embeddedFontLst>`,
        rels: `<Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/font" Target="fonts/font1.fntdata"/>`,
        files: { 'ppt/fonts/font1.fntdata': compressed },
      }),
    );
    const font = doc.fonts.find((f) => f.name === 'CompressedDeck');
    expect(font?.embedded).toBeUndefined();
    expect(Object.values(doc.assets).some((a) => a.bytes === compressed || a.fileName === 'font1.fntdata')).toBe(false);
    expect(doc.diagnostics.some((d) => d.code === 'EMBEDDED_FONT' && /MTX|compress/i.test(d.message))).toBe(true);
  });
});
