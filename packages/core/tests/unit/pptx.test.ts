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
