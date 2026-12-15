import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseOdp, parseOdt } from '../src/formats/odf/index.js';
import { validateDocumentIR, type FlowDocumentIR, type ParagraphBlock } from '../src/index.js';

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
].join(' ');

function makeOdt(contentXml: string, stylesXml?: string): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(contentXml),
  };
  if (stylesXml !== undefined) files['styles.xml'] = strToU8(stylesXml);
  return zipSync(files);
}

function makeOdp(contentXml: string, stylesXml?: string): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(contentXml),
  };
  if (stylesXml !== undefined) files['styles.xml'] = strToU8(stylesXml);
  return zipSync(files);
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return doc.sections.flatMap((s) => s.blocks).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
}

describe('Round 6 ODF empty paragraph font metrics', () => {
  it('copies resolved fo:font-size and style:font-name onto empty text:p (ODF §5.1.3 / §20.190 / §20.277)', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:font-face-decls>
        <style:font-face style:name="SerifFace" svg:font-family="'Document Serif'" style:font-family-generic="roman"/>
      </office:font-face-decls>
      <office:styles>
        <style:default-style style:family="paragraph">
          <style:text-properties style:font-name="SerifFace" fo:font-size="12pt"/>
        </style:default-style>
      </office:styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="Empty18" style:family="paragraph">
          <style:paragraph-properties fo:line-height="115%"/>
          <style:text-properties style:font-name="SerifFace" fo:font-size="18pt"/>
        </style:style>
        <style:style style:name="Filled" style:family="paragraph">
          <style:text-properties fo:font-size="18pt"/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:text>
        <text:p text:style-name="Empty18"/>
        <text:p text:style-name="Filled">Hello</text:p>
        <text:p/>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(makeOdt(content, styles));
    validateDocumentIR(doc);
    const paras = paragraphs(doc);
    expect(paras).toHaveLength(3);
    expect(paras[0]?.children).toEqual([]);
    expect(paras[0]?.style.emptyLineFontSizePt).toBe(18);
    expect(paras[0]?.style.emptyLineFontFamily).toBe('Document Serif');
    expect(paras[1]?.style.emptyLineFontSizePt).toBeUndefined();
    expect(paras[1]?.style.emptyLineFontFamily).toBeUndefined();
    expect(paras[2]?.children).toEqual([]);
    expect(paras[2]?.style.emptyLineFontSizePt).toBe(12);
    expect(paras[2]?.style.emptyLineFontFamily).toBe('Document Serif');
  });

  it('resolves fo:font-family when style:font-name is absent', () => {
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="P" style:family="paragraph">
          <style:text-properties fo:font-family="'Document Serif'" fo:font-size="10pt"/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:text><text:p text:style-name="P"/></office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(makeOdt(content));
    const p = paragraphs(doc)[0];
    expect(p?.style.emptyLineFontSizePt).toBe(10);
    expect(p?.style.emptyLineFontFamily).toBe('Document Serif');
  });
});

describe('Round 6 ODF master-page-name and fo:break-after', () => {
  it('treats non-empty style:master-page-name as a page break even without fo:break-before (§19.501)', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:automatic-styles>
        <style:page-layout style:name="PLa"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm"/></style:page-layout>
        <style:page-layout style:name="PLb"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm"/></style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Standard" style:page-layout-name="PLa"/>
        <style:master-page style:name="Chapter" style:page-layout-name="PLb"/>
      </office:master-styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="Ch" style:family="paragraph" style:master-page-name="Chapter"/>
        <style:style style:name="Clear" style:family="paragraph" style:parent-style-name="Ch" style:master-page-name=""/>
      </office:automatic-styles>
      <office:body><office:text>
        <text:p>lead</text:p>
        <text:p text:style-name="Ch">chapter A</text:p>
        <text:p text:style-name="Ch">chapter B</text:p>
        <text:p text:style-name="Clear">body after clear</text:p>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(makeOdt(content, styles));
    validateDocumentIR(doc);
    expect(doc.sections.length).toBeGreaterThanOrEqual(2);
    const chA = paragraphs(doc).find((p) => p.children[0]?.kind === 'text' && p.children[0].text.includes('chapter A'));
    const chB = paragraphs(doc).find((p) => p.children[0]?.kind === 'text' && p.children[0].text.includes('chapter B'));
    const cleared = paragraphs(doc).find((p) => p.children[0]?.kind === 'text' && p.children[0].text.includes('body after'));
    // First block of the new master section drops the leading break; the same-master follow-on keeps it.
    expect(chA?.pagination.pageBreakBefore).toBeUndefined();
    expect(chB?.pagination.pageBreakBefore).toBe(true);
    expect(cleared?.pagination.pageBreakBefore).toBeUndefined();
  });

  it('maps fo:break-after="page" onto the following paragraph pageBreakBefore (§20.184)', () => {
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="After" style:family="paragraph">
          <style:paragraph-properties fo:break-after="page"/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:text>
        <text:p text:style-name="After">end of page</text:p>
        <text:p>next page</text:p>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(makeOdt(content));
    const paras = paragraphs(doc);
    expect(paras[0]?.pagination.pageBreakBefore).toBeUndefined();
    expect(paras[1]?.pagination.pageBreakBefore).toBe(true);
  });
});

describe('Round 6 ODP text-frame layout from graphic properties', () => {
  it('copies draw:textarea-vertical-align and fo:padding onto text frames', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:automatic-styles>
        <style:page-layout style:name="PM1">
          <style:page-layout-properties fo:page-width="28cm" fo:page-height="15.75cm"/>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Default" style:page-layout-name="PM1"/>
      </office:master-styles>
    </office:document-styles>`;
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="gr1" style:family="graphic">
          <style:graphic-properties draw:textarea-vertical-align="middle" fo:padding="0.1in"/>
        </style:style>
      </office:automatic-styles>
      <office:body><office:presentation>
        <draw:page draw:name="S1" draw:master-page-name="Default">
          <draw:frame draw:style-name="gr1" svg:x="1cm" svg:y="1cm" svg:width="8cm" svg:height="4cm">
            <draw:text-box><text:p>Centered</text:p></draw:text-box>
          </draw:frame>
        </draw:page>
      </office:presentation></office:body>
    </office:document-content>`;
    const pres = parseOdp(makeOdp(content, styles));
    validateDocumentIR(pres);
    const text = pres.slides[0]?.elements.find((el) => el.content.type === 'text');
    expect(text?.content.type).toBe('text');
    if (text?.content.type !== 'text') return;
    expect(text.content.verticalAlign).toBe('middle');
    expect(text.content.insetsPt).toEqual({ top: 7.2, right: 7.2, bottom: 7.2, left: 7.2 });
  });
});

describe('Round 6 ODF list label run formatting', () => {
  it('maps the level text style onto ListItemMeta.markerStyle (ODF 1.3 §19.891 list-level-style-number)', () => {
    const content = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:automatic-styles>
        <style:style style:name="ChapterNumber" style:family="text">
          <style:text-properties fo:color="#b2b2b2" fo:font-size="96pt"/>
        </style:style>
        <text:list-style style:name="L1">
          <text:list-level-style-number text:level="1" text:style-name="ChapterNumber" style:num-format="1" style:num-suffix=". "/>
        </text:list-style>
        <text:list-style style:name="L2">
          <text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix=". "/>
        </text:list-style>
        <text:list-style style:name="L3">
          <text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix=". ">
            <style:text-properties fo:font-size="20pt"/>
          </text:list-level-style-number>
        </text:list-style>
      </office:automatic-styles>
      <office:body><office:text>
        <text:list text:style-name="L1"><text:list-item><text:p>Big label</text:p></text:list-item></text:list>
        <text:list text:style-name="L2"><text:list-item><text:p>Plain label</text:p></text:list-item></text:list>
        <text:list text:style-name="L3"><text:list-item><text:p>Direct label</text:p></text:list-item></text:list>
      </office:text></office:body>
    </office:document-content>`;
    const doc = parseOdt(makeOdt(content));
    validateDocumentIR(doc);
    const [big, plain, direct] = paragraphs(doc);
    expect(big?.list?.markerText).toBe('1. ');
    expect(big?.list?.markerStyle).toEqual({ color: '#b2b2b2', fontSizePt: 96 });
    expect(plain?.list?.markerText).toBe('1. ');
    expect(plain?.list?.markerStyle).toBeUndefined();
    expect(direct?.list?.markerStyle).toEqual({ fontSizePt: 20 });
  });
});

describe('Round 6 ODF header dynamic spacing', () => {
  const headerStyles = (dynamic: boolean, headerParaStyle: string): string => `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:style style:name="HeaderBody" style:family="paragraph">
          <style:text-properties fo:font-size="${headerParaStyle}"/>
        </style:style>
      </office:styles>
      <office:automatic-styles>
        <style:page-layout style:name="PLh">
          <style:page-layout-properties fo:page-width="210mm" fo:page-height="297mm" fo:margin-top="20mm" fo:margin-bottom="20mm" fo:margin-left="20mm" fo:margin-right="20mm"/>
          <style:header-style>
            <style:header-footer-properties fo:min-height="36pt" fo:margin-bottom="32.4pt"${dynamic ? ' style:dynamic-spacing="true"' : ''}/>
          </style:header-style>
          <style:footer-style/>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Standard" style:page-layout-name="PLh">
          <style:header><text:p text:style-name="HeaderBody"/></style:header>
        </style:master-page>
      </office:master-styles>
    </office:document-styles>`;
  const bodyXml = `<?xml version="1.0"?><office:document-content ${NS}>
      <office:body><office:text><text:p>Body</text:p></office:text></office:body>
    </office:document-content>`;
  const marginTopPt = 20 * (72 / 25.4);

  it('keeps the full spacing gap below max(fo:min-height, content) when dynamic-spacing is false (§20.264)', () => {
    const doc = parseOdt(makeOdt(bodyXml, headerStyles(false, '12pt')));
    expect(doc.sections[0]?.pageSetup.marginsPt.top).toBeCloseTo(marginTopPt + 36 + 32.4, 2);
    // 40pt header text: 40 * 1.15 = 46pt > 36pt min-height, plus the full 32.4pt gap.
    const tall = parseOdt(makeOdt(bodyXml, headerStyles(false, '40pt')));
    expect(tall.sections[0]?.pageSetup.marginsPt.top).toBeCloseTo(marginTopPt + 46 + 32.4, 1);
  });

  it('lets small header content consume part of the spacing gap when dynamic-spacing is true', () => {
    // 12pt empty header paragraph: 12 * 1.15 = 13.8pt of content, so the gap shrinks to 32.4 - 13.8.
    const doc = parseOdt(makeOdt(bodyXml, headerStyles(true, '12pt')));
    expect(doc.sections[0]?.pageSetup.marginsPt.top).toBeCloseTo(marginTopPt + 36 + (32.4 - 13.8), 1);
    expect(doc.sections[0]?.pageSetup.headerDistancePt).toBeCloseTo(marginTopPt, 2);
  });

  it('pushes the body origin inward by content taller than the spacing gap when dynamic-spacing is true', () => {
    // 40pt header text: 40 * 1.15 = 46pt, which exceeds both fo:min-height and the 32.4pt gap.
    const doc = parseOdt(makeOdt(bodyXml, headerStyles(true, '40pt')));
    expect(doc.sections[0]?.pageSetup.marginsPt.top).toBeCloseTo(marginTopPt + 46, 1);
  });
});
