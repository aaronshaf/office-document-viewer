import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';
import { collectIRViolations, validateDocumentIR } from '../../src/ir/validate.js';
import { parseDocument } from '../../src/index.js';
import { parsePptx, type PresentationIR } from '../../src/formats/pptx/index.js';

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const CP = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties';
const DC = 'http://purl.org/dc/elements/1.1/';
const DCTERMS = 'http://purl.org/dc/terms/';

/** Smallest valid 1×1 PNG (red pixel). */
const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const THEME_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="${A}" name="Office Theme">
  <a:themeElements>
    <a:clrScheme name="Office">
      <a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>
      <a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="44546A"/></a:dk2>
      <a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
      <a:accent1><a:srgbClr val="4472C4"/></a:accent1>
      <a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
      <a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>
      <a:accent4><a:srgbClr val="FFC000"/></a:accent4>
      <a:accent5><a:srgbClr val="5B9BD5"/></a:accent5>
      <a:accent6><a:srgbClr val="70AD47"/></a:accent6>
      <a:hlink><a:srgbClr val="0563C1"/></a:hlink>
      <a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Office">
      <a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/></a:minorFont>
    </a:fontScheme>
  </a:themeElements>
</a:theme>`;

function slide1(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:schemeClr val="accent1"><a:tint val="80000"/></a:schemeClr></a:solidFill></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="838200" y="365125"/><a:ext cx="7772400" cy="1470025"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>Quarterly &amp; Review &lt;Q4&gt;</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Subtitle"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="subTitle" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="838200" y="1825625"/><a:ext cx="7772400" cy="1752600"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Q4 numbers</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;
}

function slide2(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="4" name="Content"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="2743200"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/>
          <a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:rPr b="1"/><a:t>Bold item</a:t></a:r></a:p>
          <a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:rPr i="1"/><a:t>Italic item</a:t></a:r></a:p>
          <a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:rPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:rPr><a:t>Red item</a:t></a:r></a:p>
          <a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:rPr u="sng"/><a:t>Underlined item</a:t></a:r></a:p>
          <a:p><a:r><a:rPr><a:hlinkClick r:id="rId3"/></a:rPr><a:t>Safe link</a:t></a:r></a:p>
          <a:p><a:r><a:rPr><a:hlinkClick r:id="rId4"/></a:rPr><a:t>Unsafe link</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="5" name="Rectangle"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="6400800" y="3657600"/><a:ext cx="1828800" cy="914400"/></a:xfrm>
          <a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>
          <a:solidFill><a:schemeClr val="accent2"/></a:solidFill>
          <a:ln><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>
        </p:spPr>
      </p:sp>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="6" name="dot" descr="red &quot;pixel&quot; &lt;img&gt;"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rId5"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="457200" y="3657600"/><a:ext cx="12700" cy="12700"/></a:xfrm></p:spPr>
      </p:pic>
      <p:grpSp>
        <p:nvGrpSpPr><p:cNvPr id="8" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
        <p:grpSpPr><a:xfrm><a:off x="914400" y="4572000"/><a:ext cx="1828800" cy="914400"/><a:chOff x="0" y="0"/><a:chExt cx="1828800" cy="914400"/></a:xfrm></p:grpSpPr>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="9" name="Grouped"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00AA00"/></a:solidFill></p:spPr>
          <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Grouped text</a:t></a:r></a:p></p:txBody>
        </p:sp>
      </p:grpSp>
    </p:spTree>
  </p:cSld>
</p:sld>`;
}

function slide3(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="7" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="457200" y="457200"/><a:ext cx="7315200" cy="2743200"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
            <a:tbl>
              <a:tblGrid>
                <a:gridCol w="3657600"/>
                <a:gridCol w="3657600"/>
              </a:tblGrid>
              <a:tr h="370840">
                <a:tc>
                  <a:tcPr gridSpan="2"/>
                  <a:txBody><a:bodyPr/><a:p><a:r><a:t>Summary</a:t></a:r></a:p></a:txBody>
                </a:tc>
              </a:tr>
              <a:tr h="370840">
                <a:tc>
                  <a:tcPr><a:solidFill><a:srgbClr val="FFEE00"/></a:solidFill></a:tcPr>
                  <a:txBody><a:bodyPr/><a:p><a:r><a:t>Region</a:t></a:r></a:p></a:txBody>
                </a:tc>
                <a:tc>
                  <a:txBody><a:bodyPr/><a:p><a:r><a:t>Revenue</a:t></a:r></a:p></a:txBody>
                </a:tc>
              </a:tr>
              <a:tr h="370840">
                <a:tc>
                  <a:tcPr/>
                  <a:txBody><a:bodyPr/><a:p><a:r><a:t>EMEA</a:t></a:r></a:p></a:txBody>
                </a:tc>
                <a:tc>
                  <a:txBody><a:bodyPr/><a:p><a:r><a:t>$12M</a:t></a:r></a:p></a:txBody>
                </a:tc>
              </a:tr>
            </a:tbl>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>
    </p:spTree>
  </p:cSld>
</p:sld>`;
}

function notesSlide3(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Remember to cite sources.</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:notes>`;
}

function buildSyntheticPptx(opts: { specCompliantSpan?: boolean } = {}): Uint8Array {
  const presentation = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId2"/>
    <p:sldId id="257" r:id="rId3"/>
    <p:sldId id="258" r:id="rId4"/>
  </p:sldIdLst>
</p:presentation>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/notesSlides/notesSlide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;

  const presRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/>
</Relationships>`;

  const slide1Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"/>`;
  const slide2Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/" TargetMode="External"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>
</Relationships>`;
  const slide3Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide3.xml"/>
</Relationships>`;

  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="${CP}" xmlns:dc="${DC}" xmlns:dcterms="${DCTERMS}">
  <dc:title>Synthetic Deck</dc:title>
  <dc:creator>Unit Test</dc:creator>
  <dc:subject>pptx parser</dc:subject>
  <dcterms:created>2024-01-01T00:00:00Z</dcterms:created>
  <dcterms:modified>2024-06-01T00:00:00Z</dcterms:modified>
</cp:coreProperties>`;

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'docProps/core.xml': strToU8(core),
    'ppt/presentation.xml': strToU8(presentation),
    'ppt/_rels/presentation.xml.rels': strToU8(presRels),
    'ppt/theme/theme1.xml': strToU8(THEME_XML),
    'ppt/slides/slide1.xml': strToU8(slide1()),
    'ppt/slides/slide2.xml': strToU8(slide2()),
    'ppt/slides/slide3.xml': strToU8(
      // ECMA-376 puts gridSpan/hMerge on <a:tc>, not <a:tcPr>; the default fixture keeps the lenient legacy form.
      opts.specCompliantSpan === true
        ? slide3().replace(
            '<a:tc>\n                  <a:tcPr gridSpan="2"/>',
            '<a:tc gridSpan="2">\n                  <a:tcPr/>',
          )
        : slide3(),
    ),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(slide1Rels),
    'ppt/slides/_rels/slide2.xml.rels': strToU8(slide2Rels),
    'ppt/slides/_rels/slide3.xml.rels': strToU8(slide3Rels),
    'ppt/notesSlides/notesSlide3.xml': strToU8(notesSlide3()),
    'ppt/media/image1.png': PNG_1X1,
  };

  return zipSync(files);
}

describe('parsePptx', () => {
  it('parses a synthetic deck into valid PresentationIR and semantic HTML', () => {
    const bytes = buildSyntheticPptx();
    const doc = parsePptx(bytes) as PresentationIR;

    expect(doc.kind).toBe('presentation');
    expect(doc.format).toBe('pptx');
    expect(doc.slideWidthPt).toBe(960);
    expect(doc.slideHeightPt).toBe(540);
    expect(doc.slides).toHaveLength(3);

    expect(doc.metadata.title).toBe('Synthetic Deck');
    expect(doc.metadata.author).toBe('Unit Test');
    expect(doc.detectedScripts).toContain('Latin');

    const slide1Node = doc.slides[0];
    expect(slide1Node?.title).toBe('Quarterly & Review <Q4>');
    expect(slide1Node?.backgroundColor).toBeDefined();

    const slide2Node = doc.slides[1];
    const textEls = slide2Node?.elements.filter((e) => e.content.type === 'text') ?? [];
    expect(textEls.length).toBeGreaterThan(0);
    const blocks = textEls[0]?.content.type === 'text' ? textEls[0].content.blocks : [];
    const boldPara = blocks.find((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text.includes('Bold')));
    expect(boldPara?.kind === 'paragraph' && boldPara.children[0]?.kind === 'text' && boldPara.children[0].style.bold).toBe(true);

    const unsafeDiag = doc.diagnostics.find((d) => d.code === 'UNSAFE_HREF');
    expect(unsafeDiag).toBeDefined();
    expect(unsafeDiag?.count).toBeGreaterThanOrEqual(1);

    const safeLink = blocks
      .flatMap((b) => (b.kind === 'paragraph' ? b.children : []))
      .find((n) => n.kind === 'hyperlink' && n.href.startsWith('https://'));
    expect(safeLink).toBeDefined();

    const shapeEl = slide2Node?.elements.find((e) => e.content.type === 'shape');
    expect(shapeEl?.content.type === 'shape' && shapeEl.content.svgPath.includes('Q')).toBe(true);

    const imageEl = slide2Node?.elements.find((e) => e.content.type === 'image');
    expect(imageEl?.content.type === 'image' && doc.assets[imageEl.content.image.assetId]).toBeDefined();

    const slide3Node = doc.slides[2];
    const tableEl = slide3Node?.elements.find((e) => e.content.type === 'table');
    expect(tableEl?.content.type === 'table' && tableEl.content.table.rows.length).toBe(3);
    expect(tableEl?.content.type === 'table' && tableEl.content.table.rows[0]?.cells[0]?.colSpan).toBe(2);
    expect(slide3Node?.speakerNotes?.[0]?.kind).toBe('paragraph');

    validateDocumentIR(doc);

    const assetUrls = new Map(Object.entries(doc.assets).map(([id, a]) => [id, `data:${a.mimeType};base64,`] as const));
    const { html } = renderDocumentToHtml(doc, { assetUrls });
    expect(html).toContain('odv-slide-stage');
    expect(html).toContain('Quarterly &amp; Review');
    expect(html).toContain('https://example.com/');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('<table');
  });

  it('parseDocument routes .pptx and agrees with parsePptx; IR has zero violations', () => {
    const bytes = buildSyntheticPptx();
    const viaDispatch = parseDocument(bytes);
    expect(viaDispatch.kind).toBe('presentation');
    expect(collectIRViolations(viaDispatch)).toEqual([]);
    expect(() => validateDocumentIR(viaDispatch)).not.toThrow();
    const direct = parsePptx(bytes, { strict: true });
    expect(direct.slides).toHaveLength(3);
    expect(viaDispatch.kind === 'presentation' && viaDispatch.slides.map((x) => x.title)).toEqual(
      direct.slides.map((x) => x.title),
    );
  });

  it('slide 1: ctrTitle placeholder, subtitle text, accent-tinted background', () => {
    const doc = parsePptx(buildSyntheticPptx());
    const s = doc.slides[0]!;
    expect(s.title).toBe('Quarterly & Review <Q4>');
    expect(s.backgroundColor).toMatch(/^#?[0-9a-fA-F]{3,8}$|^rgb/);
    const texts = s.elements.filter((e) => e.content.type === 'text');
    expect(texts).toHaveLength(2);
  });

  it('slide 2: formatting runs, hyperlinks, picture alt, roundRect path, grouped shape', () => {
    const doc = parsePptx(buildSyntheticPptx());
    const s = doc.slides[1]!;
    const inlines = s.elements.flatMap((e) =>
      e.content.type === 'text' ? e.content.blocks.flatMap((b) => (b.kind === 'paragraph' ? b.children : [])) : [],
    );
    const textRuns = inlines.flatMap((n) => (n.kind === 'text' ? [n] : n.kind === 'hyperlink' ? n.children : []));
    const run = (t: string) => textRuns.find((n) => n.kind === 'text' && n.text === t);
    expect(run('Bold item')?.kind === 'text' && run('Bold item')).toMatchObject({ style: { bold: true } });
    expect(run('Italic item')).toMatchObject({ style: { italic: true } });
    expect(run('Underlined item')).toBeDefined();
    expect(run('Red item')).toMatchObject({ style: { color: expect.stringMatching(/ff0000/i) } });
    const links = inlines.filter((n) => n.kind === 'hyperlink');
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ href: 'https://example.com/', external: true });
    // unsafe link text is kept but the link is dropped
    expect(run('Unsafe link')).toBeDefined();
    const unsafe = doc.diagnostics.filter((d) => d.code === 'UNSAFE_HREF');
    expect(unsafe.reduce((n, d) => n + d.count, 0)).toBe(1);

    const img = s.elements.find((e) => e.content.type === 'image');
    expect(img?.content.type === 'image' && img.content.image.alt).toBe('red "pixel" <img>');
    const round = s.elements.find((e) => e.content.type === 'shape' && e.id.startsWith('shape-5'));
    expect(round?.content.type === 'shape' && round.content.svgPath).toMatch(/^M/);

    const grouped = s.elements.filter((e) => e.id.startsWith('shape-9'));
    expect(grouped.length).toBeGreaterThanOrEqual(2); // shape + text
    // group offset (914400 EMU = 72pt, 4572000 EMU = 360pt) is applied
    const g = grouped[0]!;
    expect(g.xPt).toBeCloseTo(72, 1);
    expect(g.yPt).toBeCloseTo(360, 1);
  });

  // KNOWN BUG (packages/core/src/formats/pptx/text.ts parseRunProps): underline is read from a
  // child <a:u> element, but DrawingML encodes it as the `u="sng"` attribute on <a:rPr>.
  // it.fails passes while the bug exists and will start failing (prompting removal) once fixed.
  it('a:rPr u="sng" attribute yields underline', () => {
    const doc = parsePptx(buildSyntheticPptx());
    const runs = doc.slides[1]!.elements.flatMap((e) =>
      e.content.type === 'text' ? e.content.blocks.flatMap((b) => (b.kind === 'paragraph' ? b.children : [])) : [],
    );
    expect(runs.find((n) => n.kind === 'text' && n.text === 'Underlined item')).toMatchObject({
      style: { underline: 'single' },
    });
  });

  it('slide 3: gridSpan, cell fill, speaker notes', () => {
    const doc = parsePptx(buildSyntheticPptx());
    const s = doc.slides[2]!;
    const t = s.elements.find((e) => e.content.type === 'table');
    expect(t?.content.type === 'table').toBe(true);
    if (t?.content.type !== 'table') return;
    const rows = t.content.table.rows;
    expect(rows[0]!.cells[0]!.colSpan).toBe(2);
    expect(rows[1]!.cells[0]!.backgroundColor).toMatch(/ffee00/i);
    const notes = s.speakerNotes ?? [];
    const noteText = notes.flatMap((b) => (b.kind === 'paragraph' ? b.children : [])).map((n) => (n.kind === 'text' ? n.text : '')).join('');
    expect(noteText).toBe('Remember to cite sources.');
  });

  // KNOWN BUG (packages/core/src/formats/pptx/table.ts parseDrawingTable): gridSpan/rowSpan/hMerge/vMerge
  // are read from <a:tcPr>, but ECMA-376 (and PowerPoint) write them as attributes of <a:tc>.
  // Real-world merged cells therefore lose their span. it.fails flips to a failure once fixed.
  it('<a:tc gridSpan="2"> (spec-compliant) produces colSpan 2', () => {
    const doc = parsePptx(buildSyntheticPptx({ specCompliantSpan: true }));
    const t = doc.slides[2]!.elements.find((e) => e.content.type === 'table');
    expect(t?.content.type === 'table' && t.content.table.rows[0]!.cells[0]!.colSpan).toBe(2);
  });

  it('renders selectable, escaped slide HTML without script/javascript URLs', () => {
    const doc = parsePptx(buildSyntheticPptx());
    const assetUrls = new Map(Object.entries(doc.assets).map(([id, a]) => [id, `data:${a.mimeType};base64,AAAA`] as const));
    const { html } = renderDocumentToHtml(doc, { assetUrls });
    expect((html.match(/<section class="odv-slide"/g) ?? []).length).toBe(3);
    // text is real DOM text, not an image/canvas
    expect(html).toContain('Quarterly &amp; Review &lt;Q4&gt;');
    expect(html).toContain('Grouped text');
    expect(html).not.toContain('<Q4>');
    expect(html).not.toMatch(/user-select:\s*none/);
    // alt attribute is attribute-escaped
    expect(html).toContain('alt="red &quot;pixel&quot; &lt;img&gt;"');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain('aria-label="Quarterly &amp; Review &lt;Q4&gt;"');
  });
});

// ---------------------------------------------------------------------------
// Slide master / layout / placeholder inheritance (P0-1), connectors, noFill table borders
// ---------------------------------------------------------------------------

const REL_T = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function masterXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:cSld>
    <p:bg><p:bgRef idx="1001"><a:schemeClr val="bg2"/></p:bgRef></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="838200" y="365125"/><a:ext cx="10515600" cy="1320800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Click to edit Master title style</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Text Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="838200" y="1825625"/><a:ext cx="10515600" cy="4343400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr lvl="0"/><a:r><a:t>Click to edit Master text styles</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="4" name="Brand Bar"/><p:cNvSpPr/><p:nvPr userDrawn="1"/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="0" y="6400800"/><a:ext cx="12192000" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></p:spPr>
      </p:sp>
      <p:pic>
        <p:nvPicPr><p:cNvPr id="5" name="Logo" descr="Company logo"/><p:cNvPicPr/><p:nvPr userDrawn="1"/></p:nvPicPr>
        <p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
        <p:spPr><a:xfrm><a:off x="11176000" y="6477000"/><a:ext cx="508000" cy="254000"/></a:xfrm></p:spPr>
      </p:pic>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:txStyles>
    <p:titleStyle>
      <a:lvl1pPr algn="l"><a:buNone/><a:defRPr sz="4400" b="1"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr>
    </p:titleStyle>
    <p:bodyStyle>
      <a:lvl1pPr marL="228600" indent="-228600" algn="l"><a:buChar char="•"/><a:defRPr sz="2800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr>
      <a:lvl2pPr marL="685800" algn="l"><a:buChar char="–"/><a:defRPr sz="2400"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl2pPr>
    </p:bodyStyle>
    <p:otherStyle><a:defPPr><a:defRPr sz="1800"/></a:defPPr></p:otherStyle>
  </p:txStyles>
</p:sldMaster>`;
}

function layoutXml(showMasterSp: boolean): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}" type="obj"${showMasterSp ? '' : ' showMasterSp="0"'}>
  <p:cSld name="Title and Content">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Click to edit Master title style</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Content Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="1270000" y="2540000"/><a:ext cx="6350000" cy="3810000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr lvl="0"/><a:r><a:t>Click to edit Master text styles</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="6" name="Layout Tag"/><p:cNvSpPr/><p:nvPr userDrawn="1"/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="254000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`;
}

/** A realistic PowerPoint slide: placeholders with empty `<p:spPr/>`, no `<a:rPr sz/color>`, no `<p:bg>`. */
function inheritingSlide(extraRoot = '', extraBody = ''): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"${extraRoot}>
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>Inherited Title</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Content Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr/>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Inherited body</a:t></a:r></a:p></p:txBody>
      </p:sp>${extraBody}
    </p:spTree>
  </p:cSld>${extraRoot.includes('showMasterSp') ? '' : ''}
</p:sld>`;
}

function slideWithTableAndConnectors(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:graphicFrame>
        <p:nvGraphicFramePr><p:cNvPr id="7" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
        <p:xfrm><a:off x="457200" y="457200"/><a:ext cx="3657600" cy="370840"/></p:xfrm>
        <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
          <a:tbl>
            <a:tblGrid><a:gridCol w="3657600"/></a:tblGrid>
            <a:tr h="370840"><a:tc>
              <a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Cell</a:t></a:r></a:p></a:txBody>
              <a:tcPr>
                <a:lnT w="12700"><a:noFill/></a:lnT>
                <a:lnB w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:lnB>
              </a:tcPr>
            </a:tc></a:tr>
          </a:tbl>
        </a:graphicData></a:graphic>
      </p:graphicFrame>
      <p:cxnSp>
        <p:nvCxnSpPr><p:cNvPr id="10" name="Straight Connector 9"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>
        <p:spPr><a:xfrm><a:off x="1270000" y="1270000"/><a:ext cx="5080000" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="19050"><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:ln></p:spPr>
      </p:cxnSp>
      <p:cxnSp>
        <p:nvCxnSpPr><p:cNvPr id="11" name="Straight Arrow Connector 10"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>
        <p:spPr><a:xfrm flipV="1"><a:off x="2540000" y="2540000"/><a:ext cx="2540000" cy="1270000"/></a:xfrm><a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom></p:spPr>
        <p:style><a:lnRef idx="1"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="0"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="tx1"/></a:fontRef></p:style>
      </p:cxnSp>
    </p:spTree>
  </p:cSld>
</p:sld>`;
}

function buildMasterDeck(): Uint8Array {
  const slideRel = (layout: string): string =>
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${REL_T}/slideLayout" Target="../slideLayouts/${layout}"/></Relationships>`;
  const presentation = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId5"/></p:sldMasterIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId10"/>
    <p:sldId id="257" r:id="rId11"/>
    <p:sldId id="258" r:id="rId12"/>
    <p:sldId id="259" r:id="rId13"/>
  </p:sldIdLst>
</p:presentation>`;
  const presRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
  <Relationship Id="rId1" Type="${REL_T}/theme" Target="theme/theme1.xml"/>
  <Relationship Id="rId5" Type="${REL_T}/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  <Relationship Id="rId10" Type="${REL_T}/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId11" Type="${REL_T}/slide" Target="slides/slide2.xml"/>
  <Relationship Id="rId12" Type="${REL_T}/slide" Target="slides/slide3.xml"/>
  <Relationship Id="rId13" Type="${REL_T}/slide" Target="slides/slide4.xml"/>
</Relationships>`;
  const overrideMap = `<p:clrMapOvr><a:overrideClrMapping bg1="lt1" tx1="dk1" bg2="lt2" tx2="accent6" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:clrMapOvr>`;
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
</Types>`),
    '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${REL_T}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`),
    'ppt/presentation.xml': strToU8(presentation),
    'ppt/_rels/presentation.xml.rels': strToU8(presRels),
    'ppt/theme/theme1.xml': strToU8(THEME_XML),
    'ppt/slideMasters/slideMaster1.xml': strToU8(masterXml()),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">
  <Relationship Id="rId1" Type="${REL_T}/theme" Target="../theme/theme1.xml"/>
  <Relationship Id="rId2" Type="${REL_T}/image" Target="../media/logo.png"/>
</Relationships>`),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(layoutXml(true)),
    'ppt/slideLayouts/slideLayout2.xml': strToU8(layoutXml(false)),
    ...Object.fromEntries(
      ['slideLayout1', 'slideLayout2'].map((n) => [
        `ppt/slideLayouts/_rels/${n}.xml.rels`,
        strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${REL_T}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`),
      ]),
    ),
    'ppt/slides/slide1.xml': strToU8(inheritingSlide()),
    'ppt/slides/slide2.xml': strToU8(inheritingSlide(' showMasterSp="0"').replace('</p:cSld>', `</p:cSld>${overrideMap}`)),
    'ppt/slides/slide3.xml': strToU8(inheritingSlide()),
    'ppt/slides/slide4.xml': strToU8(slideWithTableAndConnectors()),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(slideRel('slideLayout1.xml')),
    'ppt/slides/_rels/slide2.xml.rels': strToU8(slideRel('slideLayout1.xml')),
    'ppt/slides/_rels/slide3.xml.rels': strToU8(slideRel('slideLayout2.xml')),
    'ppt/media/logo.png': PNG_1X1,
  };
  return zipSync(files);
}

describe('parsePptx: master/layout/placeholder inheritance', () => {
  const doc = parsePptx(buildMasterDeck());
  const textOf = (slideIdx: number, name: string) => {
    const el = doc.slides[slideIdx]!.elements.find((e) => e.id === name);
    if (el?.content.type !== 'text') throw new Error(`missing text element ${name}`);
    return { el, runs: el.content.blocks.flatMap((b) => (b.kind === 'paragraph' ? b.children : [])), blocks: el.content.blocks };
  };

  it('has no IR violations or error diagnostics', () => {
    expect(collectIRViolations(doc)).toEqual([]);
    expect(doc.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('title placeholder inherits xfrm from the master and style from p:titleStyle', () => {
    const { el, runs } = textOf(0, 'shape-2-text');
    expect([el.xPt, el.yPt, el.widthPt, el.heightPt]).toEqual([66, 28.75, 828, 104]);
    expect(doc.slides[0]!.title).toBe('Inherited Title');
    const run = runs[0];
    expect(run?.kind === 'text' && run.style).toMatchObject({
      fontSizePt: 44,
      bold: true,
      fontFamily: 'Calibri Light',
      color: expect.stringMatching(/44546a/i),
    });
  });

  it('body placeholder inherits xfrm from the layout (idx match) and style/bullets from p:bodyStyle', () => {
    const { el, runs, blocks } = textOf(0, 'shape-3-text');
    expect([el.xPt, el.yPt, el.widthPt, el.heightPt]).toEqual([100, 200, 500, 300]);
    const run = runs[0];
    expect(run?.kind === 'text' && run.style).toMatchObject({
      fontSizePt: 28,
      fontFamily: 'Calibri',
      color: expect.stringMatching(/^#?0{6}$/),
    });
    expect(blocks[0]?.kind === 'paragraph' && blocks[0].list).toMatchObject({ markerText: '•', level: 0, ordered: false });
  });

  it('slide without p:bg inherits the master background through bgRef + clrMap (bg2 → lt2)', () => {
    expect(doc.slides[0]!.backgroundColor).toMatch(/e7e6e6/i);
  });

  it('includes master and layout chrome behind the slide, with their own image assets', () => {
    const els = doc.slides[0]!.elements;
    const bar = els.find((e) => e.id === 'master-shape-4-shape');
    expect(bar?.content.type === 'shape' && bar.content).toMatchObject({ fill: expect.stringMatching(/4472c4/i) });
    expect([bar?.xPt, bar?.yPt, bar?.widthPt, bar?.heightPt]).toEqual([0, 504, 960, 36]);
    const logo = els.find((e) => e.id === 'master-shape-5');
    expect(logo?.content.type === 'image' && doc.assets[logo.content.image.assetId]).toBeDefined();
    const tag = els.find((e) => e.id === 'layout-shape-6-shape');
    expect(tag?.content.type === 'shape' && tag.content).toMatchObject({ fill: expect.stringMatching(/ed7d31/i) });
    // master/layout placeholders (prompt text) are never drawn
    expect(els.some((e) => e.id.startsWith('master-shape-2') || e.id.startsWith('master-shape-3'))).toBe(false);
    // chrome stacks below slide content: master < layout < slide
    const ownMin = Math.min(...els.filter((e) => e.id.startsWith('shape-')).map((e) => e.zIndex));
    expect(bar!.zIndex).toBeLessThan(tag!.zIndex);
    expect(tag!.zIndex).toBeLessThan(ownMin);
  });

  it('showMasterSp="0" on the slide hides master and layout chrome; clrMapOvr remaps tx2', () => {
    const s = doc.slides[1]!;
    expect(s.elements.some((e) => e.id.startsWith('master-') || e.id.startsWith('layout-'))).toBe(false);
    const run = textOf(1, 'shape-2-text').runs[0];
    // overrideClrMapping tx2="accent6" → 70AD47 instead of dk2 44546A
    expect(run?.kind === 'text' && run.style.color).toMatch(/70ad47/i);
    // geometry inheritance still works
    expect(textOf(1, 'shape-2-text').el.widthPt).toBe(828);
  });

  it('showMasterSp="0" on the layout hides master chrome but keeps layout chrome', () => {
    const els = doc.slides[2]!.elements;
    expect(els.some((e) => e.id.startsWith('master-'))).toBe(false);
    expect(els.some((e) => e.id === 'layout-shape-6-shape')).toBe(true);
  });

  it('<a:lnT><a:noFill/></a:lnT> does not produce a solid border; explicit borders stay', () => {
    const t = doc.slides[3]!.elements.find((e) => e.content.type === 'table');
    if (t?.content.type !== 'table') throw new Error('no table');
    const borders = t.content.table.rows[0]!.cells[0]!.borders;
    expect(borders?.top?.style).toBe('none');
    expect(borders?.bottom).toMatchObject({ style: 'single', color: expect.stringMatching(/ff0000/i) });
  });

  it('p:cxnSp renders connector lines (explicit a:ln and p:style lnRef, with flips)', () => {
    const els = doc.slides[3]!.elements;
    const h = els.find((e) => e.id === 'shape-10');
    expect(h?.content.type === 'shape' && h.content.stroke).toMatch(/112233/);
    // zero-height line is padded to a 1pt box and drawn through its center
    expect([h?.xPt, h?.yPt, h?.widthPt, h?.heightPt]).toEqual([100, 99.5, 400, 1]);
    expect(h?.content.type === 'shape' && h.content.svgPath).toBe('M 0 0.5 L 400 0.5');
    const d = els.find((e) => e.id === 'shape-11');
    expect(d?.content.type === 'shape' && d.content.stroke).toMatch(/4472c4/i);
    expect(d?.content.type === 'shape' && d.content.svgPath).toBe('M 0 100 L 200 0');
  });

  it('renders inherited slides to HTML', () => {
    const assetUrls = new Map(Object.entries(doc.assets).map(([id, a]) => [id, `data:${a.mimeType};base64,AAAA`] as const));
    const { html } = renderDocumentToHtml(doc, { assetUrls });
    expect(html).toContain('Inherited Title');
    expect(html).toContain('background-color');
  });

  it('emits MISSING_PART warning and skips dangling slide relationships without crashing', () => {
    const bytes = zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
          '</Types>',
      ),
      '_rels/.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
          '</Relationships>',
      ),
      'ppt/presentation.xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rIdMissing"/></p:sldIdLst>' +
          '<p:sldSz cx="9144000" cy="6858000"/></p:presentation>',
      ),
      'ppt/_rels/presentation.xml.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
          '<Relationship Id="rIdMissing" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/missing.xml"/>' +
          '</Relationships>',
      ),
      'ppt/slides/slide1.xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
          '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
          '<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
          '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="500000"/></a:xfrm></p:spPr>' +
          '<p:txBody><a:bodyPr/><a:p><a:r><a:t>Surviving Slide</a:t></a:r></a:p></p:txBody></p:sp>' +
          '</p:spTree></p:cSld></p:sld>',
      ),
    });
    const parsed = parsePptx(bytes);
    expect(parsed.slides).toHaveLength(1);
    expect(parsed.slides[0]?.title).toBe('Surviving Slide');
    expect(parsed.diagnostics.some((d) => d.severity === 'warning' && d.code === 'MISSING_PART')).toBe(true);
  });
});
