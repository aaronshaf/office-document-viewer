/**
 * End-to-end OpenXPS 1.0 / Microsoft XPS 1.0 parity: parse IR integrity + HTML render output.
 * Builders align with {@link ./oxps.test.ts}.
 */
import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  collectIRViolations,
  parseDocument,
  parseOxps,
  parseOxpsArchive,
  type PdfDocumentIR,
} from '../src/index.js';
import { readArchive } from '../src/archive/zip.js';
import { OXPS_NS, XPS_NS } from '../src/formats/oxps/parts.js';
import { renderPdfDocumentToHtml } from '@office-document-viewer/renderer';

const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeMinimalSfnt(familyName: string, otf = false): Uint8Array {
  const headerTag = otf ? 0x4f54544f : 0x00010000;
  const head = new Uint8Array(54);
  const headDv = new DataView(head.buffer);
  headDv.setUint32(0, 0x00010000);
  headDv.setUint16(18, 1000);

  const maxp = new Uint8Array(6);
  new DataView(maxp.buffer).setUint32(0, 0x00005000);
  new DataView(maxp.buffer).setUint16(4, 3);

  const hhea = new Uint8Array(36);
  new DataView(hhea.buffer).setUint32(0, 0x00010000);
  new DataView(hhea.buffer).setUint16(34, 3);

  const hmtx = new Uint8Array(12);
  const hmtxDv = new DataView(hmtx.buffer);
  hmtxDv.setUint16(0, 500);
  hmtxDv.setUint16(4, 600);
  hmtxDv.setUint16(8, 400);

  const utf16Bytes = new Uint8Array(familyName.length * 2);
  for (let i = 0; i < familyName.length; i += 1) {
    const code = familyName.charCodeAt(i);
    utf16Bytes[i * 2] = (code >> 8) & 0xff;
    utf16Bytes[i * 2 + 1] = code & 0xff;
  }
  const nameTable = new Uint8Array(6 + 12 + utf16Bytes.length);
  const nameDv = new DataView(nameTable.buffer);
  nameDv.setUint16(0, 0);
  nameDv.setUint16(2, 1);
  nameDv.setUint16(4, 18);
  nameDv.setUint16(6, 3);
  nameDv.setUint16(8, 1);
  nameDv.setUint16(10, 0x0409);
  nameDv.setUint16(12, 1);
  nameDv.setUint16(14, utf16Bytes.length);
  nameDv.setUint16(16, 0);
  nameTable.set(utf16Bytes, 18);

  const cmap = new Uint8Array(4 + 8 + 32);
  const cmapDv = new DataView(cmap.buffer);
  cmapDv.setUint16(0, 0);
  cmapDv.setUint16(2, 1);
  cmapDv.setUint16(4, 3);
  cmapDv.setUint16(6, 1);
  cmapDv.setUint32(8, 12);
  cmapDv.setUint16(12, 4);
  cmapDv.setUint16(14, 32);
  cmapDv.setUint16(18, 4);
  cmapDv.setUint16(26, 66);
  cmapDv.setUint16(28, 0xffff);
  cmapDv.setUint16(32, 65);
  cmapDv.setUint16(34, 0xffff);
  cmapDv.setInt16(36, -64);
  cmapDv.setUint16(38, 1);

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

function buildPackage(entries: Record<string, string | Uint8Array>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [path, val] of Object.entries(entries)) {
    files[path] = typeof val === 'string' ? strToU8(val) : val;
  }
  return zipSync(files);
}

function assetUrls(doc: PdfDocumentIR): Map<string, string> {
  return new Map(
    Object.entries(doc.assets).map(([id, asset]) => [
      id,
      `data:${asset.mimeType};base64,${Buffer.from(asset.bytes).toString('base64')}`,
    ]),
  );
}

function expectParseAndRender(bytes: Uint8Array, htmlNeedles: readonly string[]): PdfDocumentIR {
  const viaEntry = parseDocument(bytes);
  expect(collectIRViolations(viaEntry)).toEqual([]);
  const doc = viaEntry.kind === 'pdf' ? viaEntry : (parseOxps(bytes) as PdfDocumentIR);
  expect(collectIRViolations(doc)).toEqual([]);

  const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, assetUrls(doc));
  for (const needle of htmlNeedles) {
    expect(html, `rendered HTML should mention ${needle}`).toContain(needle);
  }
  expect(html).toContain('odv-pdf-page');
  return doc;
}

function buildThreePageOpenXpsAcademic(): Uint8Array {
  const fontGuid = 'A1B2C3D4-E5F6-4789-ABCD-0123456789EF';
  const rawTtf = makeMinimalSfnt('AcademicOxpsSerif', false);
  const obfTtf = obfuscateOdttf(rawTtf, fontGuid);
  const fontUri = `../../../Resources/Fonts/${fontGuid}.odttf`;

  return buildPackage({
    '[Content_Types].xml': `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="${CT_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
  <Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>
  <Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>
  <Default Extension="odttf" ContentType="application/vnd.ms-package.obfuscated-opentype"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="struct" ContentType="application/vnd.ms-package.xps-documentstructure+xml"/>
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="utf-8"?>
<Relationships xmlns="${REL_NS}">
  <Relationship Id="r1" Type="${OXPS_NS}/fixedrepresentation" Target="FixedDocSeq.fdseq"/>
  <Relationship Id="r2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="r3" Type="${OXPS_NS}/discard-control" Target="DiscardControl.xml"/>
</Relationships>`,
    'DiscardControl.xml': `<?xml version="1.0" encoding="utf-8"?>
<DiscardControl xmlns="${OXPS_NS}/discardcontrol">
  <Discard SentinelPage="/Documents/1/Pages/3.fpage" Target="/Resources/Images/logo.png"/>
</DiscardControl>`,
    'docProps/core.xml': `<?xml version="1.0" encoding="utf-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>Academic Report (3 pages)</dc:title>
  <dc:creator>Research Lab</dc:creator>
  <dc:subject>OpenXPS Parity</dc:subject>
</cp:coreProperties>`,
    'FixedDocSeq.fdseq': `<FixedDocumentSequence xmlns="${OXPS_NS}">
  <DocumentReference Source="Documents/1/FixedDoc.fdoc"/>
</FixedDocumentSequence>`,
    'Documents/1/FixedDoc.fdoc': `<FixedDocument xmlns="${OXPS_NS}">
  <PageContent Source="Pages/1.fpage" Width="816" Height="1056"><PageContent.LinkTargets><LinkTarget Name="Intro"/></PageContent.LinkTargets></PageContent>
  <PageContent Source="Pages/2.fpage" Width="816" Height="1056"><PageContent.LinkTargets><LinkTarget Name="Methods"/></PageContent.LinkTargets></PageContent>
  <PageContent Source="Pages/3.fpage" Width="816" Height="1056"><PageContent.LinkTargets><LinkTarget Name="Conclusion"/></PageContent.LinkTargets></PageContent>
</FixedDocument>`,
    'Documents/1/_rels/FixedDoc.fdoc.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="ds1" Type="${OXPS_NS}/documentstructure" Target="Structure/DocStructure.struct"/>
</Relationships>`,
    'Documents/1/Structure/DocStructure.struct': `<DocumentStructure xmlns="${OXPS_NS}/documentstructure">
  <DocumentStructure.Outline>
    <DocumentOutline xml:lang="en-US">
      <OutlineEntry Description="Introduction" OutlineLevel="1" OutlineTarget="../FixedDoc.fdoc#Intro"/>
      <OutlineEntry Description="Methods" OutlineLevel="1" OutlineTarget="../FixedDoc.fdoc#Methods"/>
      <OutlineEntry Description="Conclusion" OutlineLevel="1" OutlineTarget="../Pages/3.fpage#Conclusion"/>
    </DocumentOutline>
  </DocumentStructure.Outline>
</DocumentStructure>`,
    'Resources/Shared.dict': `<ResourceDictionary xmlns="${OXPS_NS}" xmlns:x="${OXPS_NS}/resourcedictionary-key">
  <LinearGradientBrush x:Key="HeaderGrad" StartPoint="0,0" EndPoint="192,0">
    <LinearGradientBrush.GradientStops>
      <GradientStop Color="#FF204060" Offset="0"/>
      <GradientStop Color="#FF4060A0" Offset="1"/>
    </LinearGradientBrush.GradientStops>
  </LinearGradientBrush>
  <ImageBrush x:Key="LogoBrush" ImageSource="Images/logo.png" Viewbox="0,0,48,48" Viewport="0,0,48,48" ViewboxUnits="Absolute" ViewportUnits="Absolute"/>
</ResourceDictionary>`,
    'Documents/1/Pages/1.fpage': `<FixedPage xmlns="${OXPS_NS}" xmlns:x="${OXPS_NS}/resourcedictionary-key" Width="816" Height="1056" xml:lang="en-US">
  <FixedPage.Resources><ResourceDictionary Source="../../../Resources/Shared.dict"/></FixedPage.Resources>
  <Canvas RenderTransform="1,0,0,1,48,72">
    <Path Data="F1 M 0,0 L 256,0 L 256,48 L 0,48 Z" Fill="{StaticResource HeaderGrad}" Stroke="#FF000000" StrokeThickness="1"/>
    <Path Data="M 300,0 L 348,0 L 348,48 Z" Fill="{StaticResource LogoBrush}" AutomationProperties.Name="Institution Logo"/>
    <Glyphs OriginX="0" OriginY="80" FontRenderingEmSize="22" FontUri="${fontUri}" UnicodeString="Introduction" Indices=",55;,55;,55;,55;,55;,55;,55;,55;,55;,55;,55" Fill="#FF102040" FixedPage.NavigateUri="../FixedDoc.fdoc#Methods"/>
    <Glyphs OriginX="0" OriginY="120" FontRenderingEmSize="14" FontUri="${fontUri}" UnicodeString="Abstract text for academic report." Indices=",40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40;,40" Fill="#FF000000" FixedPage.NavigateUri="https://example.edu/report"/>
  </Canvas>
</FixedPage>`,
    'Documents/1/Pages/2.fpage': `<FixedPage xmlns="${OXPS_NS}" Width="816" Height="1056" xml:lang="en-US">
  <Glyphs OriginX="72" OriginY="96" FontRenderingEmSize="18" FontUri="${fontUri}" UnicodeString="Methods and Materials" Fill="#FF000000" FixedPage.NavigateUri="../FixedDoc.fdoc#Conclusion"/>
  <Path Data="F1 M 72,140 L 312,140 L 312,260 L 72,260 Z" Fill="#20FF8800" Stroke="#FF333333" StrokeThickness="1"/>
</FixedPage>`,
    'Documents/1/Pages/3.fpage': `<FixedPage xmlns="${OXPS_NS}" Width="816" Height="1056" xml:lang="en-US">
  <Glyphs Name="Conclusion" OriginX="72" OriginY="96" FontRenderingEmSize="18" FontUri="${fontUri}" UnicodeString="Conclusion and Future Work" Fill="#FF000000"/>
  <Path Data="M 72,140 L 120,140 L 120,188 Z" Fill="#FF448844"/>
</FixedPage>`,
    [`Resources/Fonts/${fontGuid}.odttf`]: obfTtf,
    'Resources/Images/logo.png': TINY_PNG,
  });
}

function buildXpsLandscapeDiagram(): Uint8Array {
  return buildPackage({
    '[Content_Types].xml': `<Types xmlns="${CT_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
  <Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>
  <Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>
</Types>`,
    '_rels/.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="r1" Type="${XPS_NS}/fixedrepresentation" Target="/FixedDocSeq.fdseq"/>
</Relationships>`,
    'FixedDocSeq.fdseq': `<FixedDocumentSequence xmlns="${XPS_NS}"><DocumentReference Source="/Documents/1/FixedDoc.fdoc"/></FixedDocumentSequence>`,
    'Documents/1/FixedDoc.fdoc': `<FixedDocument xmlns="${XPS_NS}"><PageContent Source="/Documents/1/Pages/1.fpage"/></FixedDocument>`,
    'Documents/1/Pages/1.fpage': `<FixedPage xmlns="${XPS_NS}" xmlns:x="${XPS_NS}/resourcedictionary-key" Width="1056" Height="816" xml:lang="en-US">
  <FixedPage.Resources>
    <ResourceDictionary>
      <LinearGradientBrush x:Key="SlideBg" StartPoint="0,0" EndPoint="1,1">
        <LinearGradientBrush.GradientStops>
          <GradientStop Color="#FF1A3A5C" Offset="0"/>
          <GradientStop Color="#FF5C8AB0" Offset="1"/>
        </LinearGradientBrush.GradientStops>
      </LinearGradientBrush>
    </ResourceDictionary>
  </FixedPage.Resources>
  <Canvas RenderTransform="0.866,0.5,-0.5,0.866,120,80">
    <Canvas.Clip>
      <PathGeometry FillRule="NonZero">
        <PathFigure StartPoint="0,0" IsClosed="true"><PolyLineSegment Points="400,0 400,300 0,300"/></PathFigure>
      </PathGeometry>
    </Canvas.Clip>
    <Path Fill="{StaticResource SlideBg}">
      <Path.Data>
        <PathGeometry FillRule="EvenOdd">
          <PathFigure StartPoint="0,0" IsClosed="true"><PolyLineSegment Points="96,0 96,72 0,72"/></PathFigure>
        </PathGeometry>
      </Path.Data>
    </Path>
    <Glyphs OriginX="40" OriginY="40" FontRenderingEmSize="16" FontUri="/Resources/Fonts/fallback.ttf" UnicodeString="Col A" Fill="#FFFFFFFF"/>
    <Glyphs OriginX="120" OriginY="40" FontRenderingEmSize="16" FontUri="/Resources/Fonts/fallback.ttf" UnicodeString="Col B" Fill="#FFFFFFFF"/>
    <Glyphs OriginX="200" OriginY="40" FontRenderingEmSize="16" FontUri="/Resources/Fonts/fallback.ttf" UnicodeString="Col C" Fill="#FFFFFFFF"/>
    <Glyphs OriginX="40" OriginY="80" FontRenderingEmSize="14" FontUri="/Resources/Fonts/fallback.ttf" UnicodeString="Row 1" Fill="#FFEEEEEE"/>
    <Glyphs OriginX="120" OriginY="80" FontRenderingEmSize="14" FontUri="/Resources/Fonts/fallback.ttf" UnicodeString="Data" Fill="#FFEEEEEE"/>
    <Glyphs OriginX="200" OriginY="80" FontRenderingEmSize="14" FontUri="/Resources/Fonts/fallback.ttf" UnicodeString="OK" Fill="#FFEEEEEE"/>
  </Canvas>
</FixedPage>`,
  });
}

function buildInterleavedOpcWithTransforms(): Uint8Array {
  const pageXml = `<FixedPage xmlns="${OXPS_NS}" Width="816" Height="1056" xml:lang="en-US">
  <Canvas RenderTransform="1,0,0,1,24,24">
    <Canvas RenderTransform="0.707,0.707,-0.707,0.707,96,48">
      <Path Data="M 0,0 L 64,0 L 64,64 Z" Fill="#FFCC3300"/>
    </Canvas>
    <Glyphs OriginX="72" OriginY="200" FontRenderingEmSize="18" FontUri="/Resources/Fonts/plain.ttf" UnicodeString="Interleaved OPC" Fill="#FF000000"/>
  </Canvas>
</FixedPage>`;
  const fdocXml = `<FixedDocument xmlns="${OXPS_NS}"><PageContent Source="Pages/1.fpage"/></FixedDocument>`;
  const fdseqXml = `<FixedDocumentSequence xmlns="${OXPS_NS}"><DocumentReference Source="Documents/1/FixedDoc.fdoc"/></FixedDocumentSequence>`;

  const splitMid = (s: string) => {
    const mid = Math.floor(s.length / 2);
    return [strToU8(s.slice(0, mid)), strToU8(s.slice(mid))] as const;
  };

  const [p0, p1] = splitMid(pageXml);
  const [d0, d1] = splitMid(fdocXml);

  return buildPackage({
    '[Content_Types].xml': `<Types xmlns="${CT_NS}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>
  <Default Extension="fdoc" ContentType="application/vnd.ms-package.xps-fixeddocument+xml"/>
  <Default Extension="fpage" ContentType="application/vnd.ms-package.xps-fixedpage+xml"/>
</Types>`,
    '_rels/.rels': `<Relationships xmlns="${REL_NS}">
  <Relationship Id="r1" Type="${OXPS_NS}/fixedrepresentation" Target="FixedDocSeq.fdseq"/>
  <Relationship Id="r2" Type="${OXPS_NS}/discard-control" Target="DiscardControl.xml"/>
</Relationships>`,
    'DiscardControl.xml': `<DiscardControl xmlns="${OXPS_NS}/discardcontrol"><Discard SentinelPage="/Documents/1/Pages/1.fpage" Target="/Resources/Unused.bin"/></DiscardControl>`,
    'FixedDocSeq.fdseq': fdseqXml,
    'Documents/1/FixedDoc.fdoc/[0].piece': d0,
    'Documents/1/FixedDoc.fdoc/[1].last.piece': d1,
    'Documents/1/Pages/1.fpage/[0].piece': p0,
    'Documents/1/Pages/1.fpage/[1].last.piece': p1,
  });
}

describe('OXPS / XPS real-world parity (parse + render)', () => {
  it('OpenXPS 1.0 three-page academic report: IR, outline, fonts, links, render HTML', () => {
    const bytes = buildThreePageOpenXpsAcademic();
    const doc = expectParseAndRender(bytes, ['Introduction', 'Methods and Materials', 'Conclusion']);
    expect(doc.format).toBe('oxps');
    expect(doc.oxpsVariant).toBe('oxps-1.0');
    expect(doc.pages).toHaveLength(3);
    expect(doc.metadata.title).toBe('Academic Report (3 pages)');
    expect(doc.outlines?.map((o) => o.title)).toEqual(['Introduction', 'Methods', 'Conclusion']);
    expect(doc.fonts[0]?.name).toBe('AcademicOxpsSerif');
    const p1 = doc.pages[0]!;
    expect(p1.images).toHaveLength(1);
    expect(p1.annotations.some((a) => a.href === 'https://example.edu/report')).toBe(true);
    expect(p1.annotations.some((a) => a.targetPage === 2)).toBe(true);
  });

  it('Microsoft XPS 1.0 landscape diagram: rotated canvas, gradient PathGeometry, tabular glyphs', () => {
    const bytes = buildXpsLandscapeDiagram();
    const doc = expectParseAndRender(bytes, ['Col A', 'Row 1', 'odv-pdf-page-1']);
    expect(doc.oxpsVariant).toBe('xps-1.0');
    const page = doc.pages[0]!;
    expect(page.widthPt).toBe(792);
    expect(page.heightPt).toBe(612);
    expect(page.paths.length).toBeGreaterThan(0);
    expect(page.paths[0]?.fillGradient?.stops.length).toBeGreaterThan(0);
    expect(page.textSpans.map((s) => s.text)).toEqual(
      expect.arrayContaining(['Col A', 'Col B', 'Col C', 'Row 1']),
    );
  });

  it('interleaved OPC OpenXPS: piece parts, DiscardControl, nested RenderTransform chains', () => {
    const bytes = buildInterleavedOpcWithTransforms();
    const archive = readArchive(bytes);
    const doc = expectParseAndRender(bytes, ['Interleaved OPC']);
    const parsed = parseOxpsArchive(archive);
    expect(parsed.oxpsVariant).toBe('oxps-1.0');
    expect(parsed.pages).toHaveLength(1);
    expect(parsed.pages[0]?.paths.length).toBeGreaterThan(0);
    expect(doc.pages[0]?.textSpans[0]?.text).toBe('Interleaved OPC');
  });
});