import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { collectIRViolations } from '../src/ir/validate.js';
import { detectPackageKind } from '../src/detect.js';
import { readArchive } from '../src/archive/zip.js';
import { DocumentParseError } from '../src/errors.js';
import {
  deobfuscateOdttf,
  parseOxps,
  parseOxpsArchive,
  parseOxpsColor,
  parseOxpsGlyphIndices,
  parseOxpsMatrix,
  parseOxpsPathData,
} from '../src/formats/oxps/index.js';
import { OXPS_NS, XPS_NS } from '../src/formats/oxps/parts.js';

const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';

function makeMinimalSfnt(familyName: string, otf = false): Uint8Array {
  // Build a minimal valid SFNT containing 'head', 'maxp', 'hhea', 'hmtx', 'name', 'cmap'
  const headerTag = otf ? 0x4f54544f : 0x00010000;

  const head = new Uint8Array(54);
  const headDv = new DataView(head.buffer);
  headDv.setUint32(0, 0x00010000);
  headDv.setUint16(18, 1000); // unitsPerEm

  const maxp = new Uint8Array(6);
  new DataView(maxp.buffer).setUint32(0, 0x00005000);
  new DataView(maxp.buffer).setUint16(4, 3); // numGlyphs

  const hhea = new Uint8Array(36);
  new DataView(hhea.buffer).setUint32(0, 0x00010000);
  new DataView(hhea.buffer).setUint16(34, 3); // numberOfHMetrics

  const hmtx = new Uint8Array(12);
  const hmtxDv = new DataView(hmtx.buffer);
  hmtxDv.setUint16(0, 500); // gid 0
  hmtxDv.setUint16(4, 600); // gid 1 ('A')
  hmtxDv.setUint16(8, 400); // gid 2 ('B')

  // name table with (platform=3, encoding=1, nameId=1) UTF-16BE
  const utf16Bytes = new Uint8Array(familyName.length * 2);
  for (let i = 0; i < familyName.length; i += 1) {
    const code = familyName.charCodeAt(i);
    utf16Bytes[i * 2] = (code >> 8) & 0xff;
    utf16Bytes[i * 2 + 1] = code & 0xff;
  }
  const nameTable = new Uint8Array(6 + 12 + utf16Bytes.length);
  const nameDv = new DataView(nameTable.buffer);
  nameDv.setUint16(0, 0);
  nameDv.setUint16(2, 1); // count
  nameDv.setUint16(4, 18); // stringOffset
  nameDv.setUint16(6, 3); // platformID
  nameDv.setUint16(8, 1); // encodingID
  nameDv.setUint16(10, 0x0409); // lang
  nameDv.setUint16(12, 1); // nameID = Family
  nameDv.setUint16(14, utf16Bytes.length);
  nameDv.setUint16(16, 0);
  nameTable.set(utf16Bytes, 18);

  // cmap format 4 mapping 'A' (65) -> 1, 'B' (66) -> 2
  const cmap = new Uint8Array(4 + 8 + 32);
  const cmapDv = new DataView(cmap.buffer);
  cmapDv.setUint16(0, 0);
  cmapDv.setUint16(2, 1); // numSubtables
  cmapDv.setUint16(4, 3); // platformID
  cmapDv.setUint16(6, 1); // encodingID
  cmapDv.setUint32(8, 12); // offset
  // format 4 at offset 12, segCount=2 (A-B + 0xFFFF)
  cmapDv.setUint16(12, 4);
  cmapDv.setUint16(14, 32);
  cmapDv.setUint16(18, 4); // segCountX2
  cmapDv.setUint16(26, 66); // endCode[0]
  cmapDv.setUint16(28, 0xffff); // endCode[1]
  cmapDv.setUint16(32, 65); // startCode[0]
  cmapDv.setUint16(34, 0xffff); // startCode[1]
  cmapDv.setInt16(36, -64); // idDelta[0]: 65 + (-64) = 1
  cmapDv.setUint16(38, 1); // idDelta[1]

  const tables: Array<[string, Uint8Array]> = [
    ['cmap', cmap],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['maxp', maxp],
    ['name', nameTable],
  ];

  const dirSize = 12 + tables.length * 16;
  let total = dirSize;
  for (const [, data] of tables) {
    total += (data.length + 3) & ~3;
  }

  const out = new Uint8Array(total);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, headerTag);
  outDv.setUint16(4, tables.length);

  let offset = dirSize;
  tables.forEach(([tag, data], idx) => {
    const rec = 12 + idx * 16;
    out[rec] = tag.charCodeAt(0);
    out[rec + 1] = tag.charCodeAt(1);
    out[rec + 2] = tag.charCodeAt(2);
    out[rec + 3] = tag.charCodeAt(3);
    outDv.setUint32(rec + 8, offset);
    outDv.setUint32(rec + 12, data.length);
    out.set(data, offset);
    offset += (data.length + 3) & ~3;
  });

  return out;
}

function obfuscateOdttf(fontBytes: Uint8Array, guid: string): Uint8Array {
  const hex = guid.replace(/[^0-9a-fA-F]/g, '');
  const reversed = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    reversed[15 - i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const out = fontBytes.slice();
  for (let i = 0; i < Math.min(32, out.length); i += 1) {
    out[i] = (out[i] as number) ^ (reversed[i % 16] as number);
  }
  return out;
}

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

function buildPackage(entries: Record<string, string | Uint8Array>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [path, val] of Object.entries(entries)) {
    files[path] = typeof val === 'string' ? strToU8(val) : val;
  }
  return zipSync(files);
}

describe('OXPS / XPS 1.0 unit helpers', () => {
  it('deobfuscateOdttf reverses big-endian GUID bytes and XORs first 32 bytes', () => {
    const raw = makeMinimalSfnt('TestOpenType', false);
    const guid = '01020304-0506-0708-090A-0B0C0D0E0F10';
    const obfuscated = obfuscateOdttf(raw, guid);

    // Confirm first 32 bytes are actually scrambled
    expect(obfuscated.slice(0, 4)).not.toEqual(raw.slice(0, 4));
    expect(obfuscated.slice(32)).toEqual(raw.slice(32));

    const copyBefore = obfuscated.slice();
    const restored = deobfuscateOdttf(obfuscated, `/Resources/Fonts/${guid}.odttf#0`);
    expect(restored).not.toBeNull();
    expect(restored).toEqual(raw);
    // Input buffer must not be mutated
    expect(obfuscated).toEqual(copyBefore);

    // Also works with OTF ('OTTO') and braces
    const otf = makeMinimalSfnt('TestOTF', true);
    const obfOtf = obfuscateOdttf(otf, guid);
    expect(deobfuscateOdttf(obfOtf, `{${guid}}.ODTTC`)).toEqual(otf);

    // Invalid GUID or empty buffer returns null
    expect(deobfuscateOdttf(obfuscated, '/Resources/Fonts/arial.odttf')).toBeNull();
    expect(deobfuscateOdttf(new Uint8Array(0), `/Fonts/${guid}.odttf`)).toBeNull();
  });

  it('parseOxpsColor decodes #RRGGBB, #AARRGGBB, sc#, and ContextColor', () => {
    expect(parseOxpsColor('#1A2B3C')).toEqual({ color: '#1a2b3c', alpha: 1 });

    const argb = parseOxpsColor('#80FF0000');
    expect(argb?.color).toBe('#ff0000');
    expect(argb?.alpha).toBeCloseTo(128 / 255, 4);

    // sc# linear 0.5 -> sRGB ~ 0.735 (188 = 0xbc)
    const sc3 = parseOxpsColor('sc#1.0, 0.0, 0.5');
    expect(sc3?.alpha).toBe(1);
    expect(sc3?.color).toBe('#ff00bc');

    // sc# with alpha and out-of-range clamp
    const sc4 = parseOxpsColor('sc#0.5, 1.5, -0.2, 0.0');
    expect(sc4).toEqual({ color: '#ff0000', alpha: 0.5 });

    // ContextColor RGB
    const ccRgb = parseOxpsColor('ContextColor /Profile.icc 0.75, 1.0, 0.5, 0.0');
    expect(ccRgb?.color).toBe('#ff8000');
    expect(ccRgb?.alpha).toBe(0.75);

    // ContextColor CMYK (C=0, M=1, Y=1, K=0 -> pure red)
    const ccCmyk = parseOxpsColor('ContextColor /cmyk.icc 1.0, 0.0, 1.0, 1.0, 0.0');
    expect(ccCmyk).toEqual({ color: '#ff0000', alpha: 1 });

    // ContextColor Grayscale
    const ccGray = parseOxpsColor('ContextColor /gray.icc 0.5, 0.0');
    expect(ccGray).toEqual({ color: '#000000', alpha: 0.5 });

    // Exponent notation rejected in sc# / ContextColor per ECMA-388
    expect(parseOxpsColor('sc#1e-2,0,0')).toBeUndefined();
  });

  it('parseOxpsMatrix parses 6-value affine matrices', () => {
    expect(parseOxpsMatrix('1,0,0,1,96,192')).toEqual([1, 0, 0, 1, 96, 192]);
    expect(parseOxpsMatrix('0.5 0 0 0.5 10 20')).toEqual([0.5, 0, 0, 0.5, 10, 20]);
    expect(parseOxpsMatrix('1, 2, 3')).toBeUndefined();
  });

  it('parseOxpsPathData converts F0/F1 mini-language commands with CTM and 0.75 pt scaling', () => {
    const p1 = parseOxpsPathData('F1 M 0,0 L 96,0 h 96 v 96 C 192,144 96,192 0,192 s -96,-48 0,-96 q 48,-48 96,0 z');
    expect(p1.fillRule).toBe('nonzero');
    expect(p1.d).toContain('M 0 0');
    expect(p1.d).toContain('L 72 0');
    expect(p1.d).toContain('L 144 0');
    expect(p1.d).toContain('L 144 72');
    expect(p1.d).toContain('C 144 108 72 144 0 144');
    expect(p1.d).toContain('Q ');
    expect(p1.d.endsWith('Z')).toBe(true);

    // Relative commands + F0 default + translation matrix
    const mat = parseOxpsMatrix('1,0,0,1,96,96');
    const p2 = parseOxpsPathData('F0 m 0,0 l 96,0 a 48,48 0 0 1 0,96 z', mat);
    expect(p2.fillRule).toBe('evenodd');
    expect(p2.d).toContain('M 72 72');
    expect(p2.d).toContain('L 144 72');
    expect(p2.d).toContain('A 36 36 0 0 1 144 144');

    // Rotated CTM converts elliptical arc to cubic Bezier segments
    const rotMat = parseOxpsMatrix('0,1,-1,0,96,0');
    const p3 = parseOxpsPathData('M 0,0 A 48,24 0 0 1 96,0', rotMat);
    expect(p3.d).toContain('M 72 0');
    expect(p3.d).toContain('C ');
    expect(p3.d).not.toContain('A ');
  });

  it('parseOxpsGlyphIndices parses clusters, glyph indices, advances, and u/v offsets', () => {
    const entries = parseOxpsGlyphIndices('(2:1)45,80,5,-2;,60;12');
    expect(entries).toEqual([
      { codeUnitCount: 2, glyphCount: 1, glyphIndex: 45, advanceWidth: 80, uOffset: 5, vOffset: -2 },
      { codeUnitCount: 1, glyphCount: 1, advanceWidth: 60, uOffset: 0, vOffset: 0 },
      { codeUnitCount: 1, glyphCount: 1, glyphIndex: 12, uOffset: 0, vOffset: 0 },
    ]);
  });
});

describe('OXPS / XPS 1.0 full package parsing', () => {
  it('parses an OpenXPS package with .odttf, gradients, ImageBrush, DocumentOutline, StoryFragments, and NavigateUri', () => {
    const fontGuid = 'A1B2C3D4-E5F6-4789-ABCD-0123456789EF';
    const rawTtf = makeMinimalSfnt('CustomOxpsSans', false);
    const obfTtf = obfuscateOdttf(rawTtf, fontGuid);

    const bytes = buildPackage({
      '[Content_Types].xml': `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="${CT_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
  <Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>
  <Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>
  <Default Extension="odttf" ContentType="application/vnd.ms-package.obfuscated-opentype"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="struct" ContentType="application/vnd.ms-package.xps-documentstructure+xml"/>
  <Default Extension="frag" ContentType="application/vnd.ms-package.xps-storyfragments+xml"/>
  <Default Extension="dict" ContentType="application/vnd.ms-package.xps-resourcedictionary+xml"/>
</Types>`,
      '_rels/.rels': `<?xml version="1.0" encoding="utf-8"?>
<Relationships xmlns="${REL_NS}">
  <Relationship Id="r1" Type="${OXPS_NS}/fixedrepresentation" Target="FixedDocSeq.fdseq"/>
  <Relationship Id="r2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="r3" Type="${OXPS_NS}/discard-control" Target="DiscardControl.xml"/>
</Relationships>`,
      'DiscardControl.xml': `<?xml version="1.0" encoding="utf-8"?>
<DiscardControl xmlns="${OXPS_NS}/discardcontrol">
  <Discard SentinelPage="/Documents/1/Pages/2.fpage" Target="/Resources/Images/logo.png"/>
</DiscardControl>`,
      'docProps/core.xml': `<?xml version="1.0" encoding="utf-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:dcterms="http://purl.org/dc/terms/">
  <dc:title>OpenXPS Spec Test</dc:title>
  <dc:creator>Ada Lovelace</dc:creator>
  <dc:subject>Fixed Layout</dc:subject>
  <dcterms:created>2026-01-01T00:00:00Z</dcterms:created>
  <dcterms:modified>2026-01-02T12:00:00Z</dcterms:modified>
  <dc:language>en-US</dc:language>
</cp:coreProperties>`,
      'FixedDocSeq.fdseq': `<FixedDocumentSequence xmlns="${OXPS_NS}">
  <DocumentReference Source="Documents/1/FixedDoc.fdoc"/>
</FixedDocumentSequence>`,
      'Documents/1/FixedDoc.fdoc': `<FixedDocument xmlns="${OXPS_NS}">
  <PageContent Source="Pages/1.fpage" Width="816" Height="1056">
    <PageContent.LinkTargets>
      <LinkTarget Name="Intro"/>
    </PageContent.LinkTargets>
  </PageContent>
  <PageContent Source="Pages/2.fpage" Width="816" Height="1056">
    <PageContent.LinkTargets>
      <LinkTarget Name="Details"/>
    </PageContent.LinkTargets>
  </PageContent>
</FixedDocument>`,
      'Documents/1/_rels/FixedDoc.fdoc.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="ds1" Type="${OXPS_NS}/documentstructure" Target="Structure/DocStructure.struct"/>
</Relationships>`,
      'Documents/1/Structure/DocStructure.struct': `<DocumentStructure xmlns="${OXPS_NS}/documentstructure">
  <DocumentStructure.Outline>
    <DocumentOutline xml:lang="en-US">
      <OutlineEntry Description="Chapter 1" OutlineLevel="1" OutlineTarget="../FixedDoc.fdoc#Intro"/>
      <OutlineEntry Description="Section 1.1" OutlineLevel="2" OutlineTarget="../Pages/2.fpage#Details"/>
      <OutlineEntry Description="External Ref" OutlineLevel="1" OutlineTarget="https://example.com/docs"/>
    </DocumentOutline>
  </DocumentStructure.Outline>
</DocumentStructure>`,
      'Documents/1/Pages/_rels/1.fpage.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="sf1" Type="${OXPS_NS}/storyfragments" Target="../Structure/Fragments/1.frag"/>
</Relationships>`,
      'Documents/1/Structure/Fragments/1.frag': `<StoryFragments xmlns="${OXPS_NS}/documentstructure">
  <StoryFragment StoryName="Main" FragmentName="Frag1" FragmentType="Content">
    <SectionStructure>
      <ParagraphStructure>
        <NamedElement NameReference="TitleGlyphs"/>
      </ParagraphStructure>
      <ListStructure>
        <ListItemStructure Marker="1.">
          <ParagraphStructure>
            <NamedElement NameReference="ListItem1"/>
          </ParagraphStructure>
        </ListItemStructure>
      </ListStructure>
      <TableStructure>
        <TableRowGroupStructure>
          <TableRowStructure>
            <TableCellStructure ColumnSpan="2" RowSpan="1">
              <ParagraphStructure>
                <NamedElement NameReference="CellText"/>
              </ParagraphStructure>
            </TableCellStructure>
          </TableRowStructure>
        </TableRowGroupStructure>
      </TableStructure>
    </SectionStructure>
  </StoryFragment>
</StoryFragments>`,
      'Resources/Shared.dict': `<ResourceDictionary xmlns="${OXPS_NS}" xmlns:x="${OXPS_NS}/resourcedictionary-key">
  <LinearGradientBrush x:Key="HeroGrad" StartPoint="0,0" EndPoint="96,0">
    <LinearGradientBrush.GradientStops>
      <GradientStop Color="#FF112233" Offset="0"/>
      <GradientStop Color="#FF445566" Offset="1"/>
    </LinearGradientBrush.GradientStops>
  </LinearGradientBrush>
  <ImageBrush x:Key="RemoteLogo" ImageSource="Images/logo.png" Viewbox="0,0,48,48" Viewport="96,96,96,96" ViewboxUnits="Absolute" ViewportUnits="Absolute"/>
</ResourceDictionary>`,
      'Documents/1/Pages/1.fpage': `<FixedPage xmlns="${OXPS_NS}" xmlns:x="${OXPS_NS}/resourcedictionary-key" Width="816" Height="1056" ContentBox="48,48,720,960" xml:lang="en-US">
  <FixedPage.Resources>
    <ResourceDictionary Source="../../../Resources/Shared.dict"/>
  </FixedPage.Resources>
  <Canvas RenderTransform="1,0,0,1,48,48" Opacity="0.9">
    <Path Data="F1 M 0,0 L 192,0 L 192,96 L 0,96 Z" Fill="{StaticResource HeroGrad}" Stroke="#FF000000" StrokeThickness="2" StrokeDashArray="4 2" StrokeStartLineCap="Round" StrokeLineJoin="Bevel" StrokeMiterLimit="5"/>
    <Path Data="M 96,96 L 192,96 L 192,192 L 96,192 Z" Fill="{StaticResource RemoteLogo}" AutomationProperties.Name="Company Logo"/>
    <Path Data="M 0,0 L 10,0 L 10,10 Z" Fill="#FF00FF00" RenderTransform="0,0,0,0,0,0"/>
    <Glyphs Name="TitleGlyphs" OriginX="0" OriginY="48" FontRenderingEmSize="24" FontUri="../../../Resources/Fonts/${fontGuid}.odttf" UnicodeString="{}{Hello} OXPS" Indices=",60;,50;,50;,50;,50;,50;,50;,30;,70;,70;,70;,70" Fill="#FF102030" StyleSimulations="BoldItalicSimulation" FixedPage.NavigateUri="../FixedDoc.fdoc#Details"/>
    <Glyphs Name="ListItem1" OriginX="0" OriginY="100" FontRenderingEmSize="16" FontUri="../../../Resources/Fonts/${fontGuid}.odttf" UnicodeString="First item" Fill="#FF000000" FixedPage.NavigateUri="https://openxps.org"/>
    <Glyphs Name="CellText" OriginX="0" OriginY="140" FontRenderingEmSize="16" FontUri="../../../Resources/Fonts/${fontGuid}.odttf" UnicodeString="Table cell" Fill="#FF000000" FixedPage.NavigateUri="javascript:alert(1)"/>
  </Canvas>
</FixedPage>`,
      'Documents/1/Pages/2.fpage': `<FixedPage xmlns="${OXPS_NS}" Width="816" Height="1056" xml:lang="en-US">
  <Path Data="M 0,0 L 96,0 L 96,96 Z">
    <Path.Fill>
      <RadialGradientBrush Center="48,48" GradientOrigin="48,48" RadiusX="48" RadiusY="48">
        <RadialGradientBrush.GradientStops>
          <GradientStop Color="#FFFF0000" Offset="0"/>
          <GradientStop Color="#FF0000FF" Offset="1"/>
        </RadialGradientBrush.GradientStops>
      </RadialGradientBrush>
    </Path.Fill>
  </Path>
  <Path Data="M 0,0 L 48,0 L 48,48 Z">
    <Path.Fill>
      <ImageBrush ImageSource="../../../Resources/Images/photo.jxr" Viewbox="0,0,48,48" Viewport="0,0,48,48" ViewboxUnits="Absolute" ViewportUnits="Absolute"/>
    </Path.Fill>
  </Path>
  <Glyphs OriginX="192" OriginY="72" FontRenderingEmSize="16" FontUri="../../../Resources/Fonts/${fontGuid}.odttf" UnicodeString="RTL" BidiLevel="1" Indices=",50;,50;,50" Fill="#FF000000"/>
</FixedPage>`,
      [`Resources/Fonts/${fontGuid}.odttf`]: obfTtf,
      'Resources/Images/logo.png': TINY_PNG,
      'Resources/Images/photo.jxr': new Uint8Array([0x49, 0x49, 0xbc, 0x01, 0x00, 0x00]),
    });

    const archive = readArchive(bytes);
    expect(detectPackageKind(archive)).toBe('oxps');

    const doc = parseOxps(bytes);
    expect(doc.kind).toBe('pdf');
    expect(doc.format).toBe('oxps');
    expect(doc.oxpsVariant).toBe('oxps-1.0');
    expect(doc.pdfVersion).toBe('1.0');
    expect(doc.tagged).toBe(true);
    expect(collectIRViolations(doc)).toEqual([]);

    // Core metadata
    expect(doc.metadata.title).toBe('OpenXPS Spec Test');
    expect(doc.metadata.author).toBe('Ada Lovelace');
    expect(doc.metadata.subject).toBe('Fixed Layout');
    expect(doc.metadata.language).toBe('en-US');

    // Font registered & deobfuscated
    expect(doc.fonts).toHaveLength(1);
    const fontAssetId = doc.fonts[0]?.embedded?.regularAssetId;
    expect(fontAssetId).toBeDefined();
    const fontAsset = doc.assets[fontAssetId as string];
    expect(fontAsset?.mimeType).toBe('font/ttf');
    expect(fontAsset?.bytes).toEqual(rawTtf);

    // Page 1 geometry & ContentBox
    expect(doc.pages).toHaveLength(2);
    const p1 = doc.pages[0]!;
    expect(p1.widthPt).toBe(612);
    expect(p1.heightPt).toBe(792);
    expect(p1.mediaBox).toEqual({ x0: 0, y0: 0, x1: 612, y1: 792 });
    expect(p1.cropBox).toEqual({ x0: 36, y0: 36, x1: 576, y1: 756 });

    // Singular matrix path culled; 1 stroked linear-gradient path emitted
    expect(p1.paths).toHaveLength(1);
    const path0 = p1.paths[0]!;
    expect(path0.fillRule).toBe('nonzero');
    expect(path0.fillGradient).toBeDefined();
    expect(path0.fillGradient?.stops).toHaveLength(2);
    expect(path0.stroke).toBe('#000000');
    expect(path0.strokeWidthPt).toBe(1.5); // 2 * 0.75
    expect(path0.lineCap).toBe('round');
    expect(path0.lineJoin).toBe('bevel');
    expect(path0.miterLimit).toBe(5);
    expect(path0.dashArray).toEqual([6, 3]); // [4, 2] * 1.5
    expect(path0.fillOpacity).toBeCloseTo(0.9, 5);

    // ImageBrush resolved relative to Resources/Shared.dict
    expect(p1.images).toHaveLength(1);
    expect(p1.images[0]?.alt).toBe('Company Logo');
    expect(doc.assets[p1.images[0]!.assetId]?.mimeType).toBe('image/png');
    // Canvas offset (48,48) + Viewport (96,96,96,96) => (144,144,96,96) * 0.75 = (108,108,72,72)
    expect(p1.images[0]?.xPt).toBe(108);
    expect(p1.images[0]?.yPt).toBe(108);
    expect(p1.images[0]?.widthPt).toBe(72);
    expect(p1.images[0]?.heightPt).toBe(72);

    // Glyphs {} escape, BoldItalicSimulation, FontFamily, Indices advance
    expect(p1.textSpans).toHaveLength(3);
    const titleSpan = p1.textSpans[0]!;
    expect(titleSpan.text).toBe('{Hello} OXPS');
    expect(titleSpan.fontFamily).toBe('CustomOxpsSans');
    expect(titleSpan.bold).toBe(true);
    expect(titleSpan.italic).toBe(true);
    expect(titleSpan.xPt).toBe(36);
    expect(titleSpan.yPt).toBe(72); // (48 + 48) * 0.75
    expect(titleSpan.fontSizePt).toBe(18); // 24 * 0.75
    expect(titleSpan.color).toBe('#102030');

    // NavigateUri links (javascript: blocked, internal #Details -> page 2, external https preserved)
    expect(p1.annotations).toHaveLength(2);
    expect(p1.annotations[0]?.targetPage).toBe(2);
    expect(p1.annotations[0]?.href).toBe('#Details');
    expect(p1.annotations[1]?.href).toBe('https://openxps.org');

    // Semantic StoryFragments blocks (paragraph, list item, table)
    expect(p1.blocks.map((b) => b.kind)).toEqual(['paragraph', 'paragraph', 'table']);
    const listPara = p1.blocks[1];
    expect(listPara?.kind === 'paragraph' && listPara.list?.ordered).toBe(true);
    expect(listPara?.kind === 'paragraph' && listPara.list?.markerText).toBe('1.');
    const tbl = p1.blocks[2];
    expect(tbl?.kind === 'table' && tbl.rows[0]?.cells[0]?.colSpan).toBe(2);

    // DocumentOutline nested bookmarks
    expect(doc.outlines).toHaveLength(2);
    expect(doc.outlines?.[0]?.title).toBe('Chapter 1');
    expect(doc.outlines?.[0]?.targetPage).toBe(1);
    expect(doc.outlines?.[0]?.children[0]?.title).toBe('Section 1.1');
    expect(doc.outlines?.[0]?.children[0]?.targetPage).toBe(2);
    expect(doc.outlines?.[1]?.href).toBe('https://example.com/docs');

    // Page 2: RadialGradientBrush, unsupported .jxr diagnostic, RTL Glyphs, synthesized fallback blocks
    const p2 = doc.pages[1]!;
    expect(p2.paths).toHaveLength(1);
    expect(p2.paths[0]?.fillRadialGradient).toBeDefined();
    expect(p2.paths[0]?.fillRadialGradient?.cx).toBe(36);
    expect(p2.paths[0]?.fillRadialGradient?.r).toBe(36);
    expect(doc.diagnostics.some((d) => d.code === 'UNSUPPORTED_IMAGE_FORMAT')).toBe(true);
    const rtlSpan = p2.textSpans[0]!;
    // OriginX=192 (144pt), width = 1.5 * 16 * 0.75 = 18pt => left xPt = 144 - 18 = 126pt
    expect(rtlSpan.xPt).toBe(126);
    expect(p2.blocks.length).toBeGreaterThan(0);
  });

  it('detects Microsoft XPS 1.0, handles interleaved [0].piece/[1].last.piece, XML PathGeometry, Clip, and VisualBrush', () => {
    const fdseqXml = `<FixedDocumentSequence xmlns="${XPS_NS}">
  <DocumentReference Source="/Documents/1/FixedDoc.fdoc"/>
</FixedDocumentSequence>`;
    const fdocXml = `<FixedDocument xmlns="${XPS_NS}">
  <PageContent Source="/Documents/1/Pages/1.fpage"/>
</FixedDocument>`;
    const fpageXml = `<FixedPage xmlns="${XPS_NS}" xmlns:x="${XPS_NS}/resourcedictionary-key" Width="800" Height="600" xml:lang="en-GB">
  <FixedPage.Resources>
    <ResourceDictionary>
      <Path x:Key="TileShape" Data="M 0,0 L 20,0 L 20,20 Z" Fill="#FFFF0000" FixedPage.NavigateUri="https://should-be-inert.example"/>
    </ResourceDictionary>
  </FixedPage.Resources>
  <Canvas>
    <Canvas.Clip>
      <PathGeometry FillRule="NonZero">
        <PathFigure StartPoint="0,0" IsClosed="true">
          <PolyLineSegment Points="400,0 400,400 0,400"/>
        </PathFigure>
      </PathGeometry>
    </Canvas.Clip>
    <Path Fill="sc#1.0,0.0,0.0">
      <Path.Data>
        <PathGeometry FillRule="EvenOdd">
          <PathFigure StartPoint="0,0" IsClosed="true">
            <PolyLineSegment Points="96,0 96,96 0,96"/>
          </PathFigure>
        </PathGeometry>
      </Path.Data>
    </Path>
    <Path Data="M 0,0 L 40,0 L 40,40 Z">
      <Path.Fill>
        <VisualBrush Visual="{StaticResource TileShape}" Viewbox="0,0,20,20" Viewport="0,0,40,40" ViewboxUnits="Absolute" ViewportUnits="Absolute"/>
      </Path.Fill>
    </Path>
    <Glyphs OriginX="100" OriginY="200" FontRenderingEmSize="20" FontUri="/Resources/Fonts/missing-ok.ttf" UnicodeString="XPS 1.0 Fallback" IsSideways="true" Fill="ContextColor /cmyk.icc 1.0, 0, 0, 0, 1"/>
  </Canvas>
</FixedPage>`;

    const splitMid = (s: string) => {
      const mid = Math.floor(s.length / 2);
      return [strToU8(s.slice(0, mid)), strToU8(s.slice(mid))] as const;
    };

    const [p0, p1] = splitMid(fpageXml);
    const [d0, d1] = splitMid(fdocXml);

    const bytes = buildPackage({
      '[Content_Types].xml': `<Types xmlns="${CT_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
  <Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>
  <Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>
</Types>`,
      '_rels/.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="r1" Type="${XPS_NS}/fixedrepresentation" Target="/FixedDocSeq.fdseq"/>
</Relationships>`,
      'FixedDocSeq.fdseq': fdseqXml,
      'Documents/1/FixedDoc.fdoc/[0].piece': d0,
      'Documents/1/FixedDoc.fdoc/[1].last.piece': d1,
      'Documents/1/Pages/1.fpage/[0].piece': p0,
      'Documents/1/Pages/1.fpage/[1].last.piece': p1,
    });

    const doc = parseOxpsArchive(readArchive(bytes));
    expect(doc.oxpsVariant).toBe('xps-1.0');
    expect(doc.tagged).toBeUndefined();
    expect(doc.metadata.language).toBe('en-GB');
    expect(collectIRViolations(doc)).toEqual([]);

    const page = doc.pages[0]!;
    expect(page.widthPt).toBe(600);
    expect(page.heightPt).toBe(450);

    // PathGeometry + VisualBrush tile both rendered, clip applied, VisualBrush NavigateUri stayed inert
    expect(page.paths).toHaveLength(2);
    expect(page.paths[0]?.clipPathD).toContain('M 0 0 L 300 0 L 300 300 L 0 300 Z');
    expect(page.paths[0]?.clipRule).toBe('nonzero');
    expect(page.annotations).toHaveLength(0);

    // Sideways glyphs + synthesized ParagraphBlock fallback
    expect(page.textSpans).toHaveLength(1);
    expect(page.textSpans[0]?.rotationDeg).toBe(-90);
    expect(page.textSpans[0]?.color).toBe('#000000');
    expect(page.blocks).toHaveLength(1);
    expect(page.blocks[0]?.kind).toBe('paragraph');
  });

  it('rejects XML DTD declarations as entity-expansion defense', () => {
    const bytes = buildPackage({
      '[Content_Types].xml': `<Types xmlns="${CT_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
</Types>`,
      '_rels/.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="r1" Type="${OXPS_NS}/fixedrepresentation" Target="FixedDocSeq.fdseq"/>
</Relationships>`,
      'FixedDocSeq.fdseq': `<!DOCTYPE FixedDocumentSequence [<!ENTITY x "boom">]><FixedDocumentSequence xmlns="${OXPS_NS}"/>`,
    });

    expect(() => parseOxps(bytes)).toThrowError(DocumentParseError);
  });

  it('supports non-obfuscated .otf fonts, Canvas.Resources shadowing, invalid ContentBox fallback, and UTF-16LE XML', () => {
    const rawOtf = makeMinimalSfnt('PlainOpenType', true);
    const fdseqStr = `<FixedDocumentSequence xmlns="${OXPS_NS}"><DocumentReference Source="Documents/1/FixedDoc.fdoc"/></FixedDocumentSequence>`;
    // Encode FixedDocumentSequence as UTF-16LE with BOM
    const utf16 = new Uint8Array(2 + fdseqStr.length * 2);
    utf16[0] = 0xff;
    utf16[1] = 0xfe;
    for (let i = 0; i < fdseqStr.length; i += 1) {
      const code = fdseqStr.charCodeAt(i);
      utf16[2 + i * 2] = code & 0xff;
      utf16[2 + i * 2 + 1] = (code >> 8) & 0xff;
    }

    const bytes = buildPackage({
      '[Content_Types].xml': `<Types xmlns="${CT_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
  <Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>
  <Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>
  <Default Extension="otf" ContentType="application/vnd.ms-opentype"/>
</Types>`,
      '_rels/.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="r1" Type="${OXPS_NS}/fixedrepresentation" Target="FixedDocSeq.fdseq"/>
</Relationships>`,
      'FixedDocSeq.fdseq': utf16,
      'Documents/1/FixedDoc.fdoc': `<FixedDocument xmlns="${OXPS_NS}">
  <PageContent Source="Pages/1.fpage"/>
</FixedDocument>`,
      'Documents/1/Pages/1.fpage': `<FixedPage xmlns="${OXPS_NS}" xmlns:x="${OXPS_NS}/resourcedictionary-key" Width="816" Height="1056" ContentBox="-10,0,900,1000" xml:lang="und">
  <FixedPage.Resources>
    <ResourceDictionary>
      <SolidColorBrush x:Key="Brand" Color="#FF0000FF"/>
    </ResourceDictionary>
  </FixedPage.Resources>
  <Canvas>
    <Canvas.Resources>
      <ResourceDictionary>
        <SolidColorBrush x:Key="Brand" Color="#FF00AA00"/>
      </ResourceDictionary>
    </Canvas.Resources>
    <Path Fill="{StaticResource Brand}">
      <Path.Data>
        <PathGeometry>
          <PathFigure StartPoint="0,0" IsClosed="true">
            <PolyBezierSegment Points="32,0 64,32 96,96"/>
            <ArcSegment Size="48,48" RotationAngle="0" IsLargeArc="false" SweepDirection="Clockwise" Point="0,96"/>
          </PathFigure>
        </PathGeometry>
      </Path.Data>
    </Path>
    <Glyphs OriginX="72" OriginY="72" FontRenderingEmSize="16" FontUri="../../../Resources/Fonts/Plain.otf" UnicodeString="OTF Text" Fill="{StaticResource Brand}"/>
  </Canvas>
</FixedPage>`,
      'Resources/Fonts/Plain.otf': rawOtf,
    });

    const doc = parseOxps(bytes);
    expect(collectIRViolations(doc)).toEqual([]);
    expect(doc.oxpsVariant).toBe('oxps-1.0');
    expect(doc.metadata.language).toBeUndefined(); // 'und' is ignored
    expect(doc.fonts[0]?.name).toBe('PlainOpenType');
    const otfAsset = doc.assets[doc.fonts[0]!.embedded!.regularAssetId!];
    expect(otfAsset?.mimeType).toBe('font/otf');

    const page = doc.pages[0]!;
    // Invalid ContentBox falls back to full page mediaBox
    expect(page.cropBox).toEqual(page.mediaBox);
    // Canvas.Resources shadowed Brand to #00aa00
    expect(page.paths[0]?.fill).toBe('#00aa00');
    expect(page.paths[0]?.d).toContain('C ');
    expect(page.paths[0]?.d).toContain('A ');
    expect(page.textSpans[0]?.color).toBe('#00aa00');
    expect(page.textSpans[0]?.fontFamily).toBe('PlainOpenType');
  });
});
