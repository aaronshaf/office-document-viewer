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
