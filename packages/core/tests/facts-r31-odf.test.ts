import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { DocumentParseError } from '../src/errors.js';
import {
  isFlatOdfXml,
  parseFlatOdf,
  parseOdfAngleDeg,
  parseOdp,
  parseOdt,
} from '../src/formats/odf/index.js';
import { OdfStyleSheet, buildPageSetup, paragraphStyleOf } from '../src/formats/odf/styles.js';
import { validateDocumentIR, type FlowDocumentIR, type PresentationIR } from '../src/index.js';
import { parseXml } from '../src/xml/parser.js';

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
  'xmlns:xlink="http://www.w3.org/1999/xlink"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
  'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"',
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"',
  'xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0"',
  'xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"',
  'xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"',
  'xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"',
  'xmlns:xml="http://www.w3.org/XML/1998/namespace"',
].join(' ');

function makeOdt(contentXml: string, stylesXml?: string, manifestXml?: string): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(contentXml),
  };
  if (stylesXml !== undefined) files['styles.xml'] = strToU8(stylesXml);
  if (manifestXml !== undefined) files['META-INF/manifest.xml'] = strToU8(manifestXml);
  return zipSync(files);
}

function makeOdp(contentXml: string, stylesXml?: string, manifestXml?: string): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'content.xml': strToU8(contentXml),
  };
  if (stylesXml !== undefined) files['styles.xml'] = strToU8(stylesXml);
  if (manifestXml !== undefined) files['META-INF/manifest.xml'] = strToU8(manifestXml);
  return zipSync(files);
}

describe('ODF #31 fact compliance upgrades', () => {
  it('parseOdfAngleDeg handles deg, grad, rad, and bare tenths of a degree', () => {
    expect(parseOdfAngleDeg('45deg')).toBeCloseTo(45, 5);
    expect(parseOdfAngleDeg('100grad')).toBeCloseTo(90, 5);
    expect(parseOdfAngleDeg('3.14159rad')).toBeCloseTo(180, 2);
    expect(parseOdfAngleDeg('450')).toBeCloseTo(45, 5);
    expect(parseOdfAngleDeg('900')).toBeCloseTo(90, 5);
    expect(parseOdfAngleDeg(undefined)).toBeUndefined();
    expect(parseOdfAngleDeg('not-an-angle')).toBeUndefined();
  });

  it('parses Flat ODF (.fodt and .fodp) single-XML documents via virtual Archive', () => {
    const fodtXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document ${NS} office:version="1.4" office:mimetype="application/vnd.oasis.opendocument.text">
  <office:meta><dc:title>Flat ODT Title</dc:title></office:meta>
  <office:styles>
    <style:style style:name="Heading1" style:family="paragraph">
      <style:text-properties fo:font-weight="bold"/>
    </style:style>
  </office:styles>
  <office:body>
    <office:text>
      <text:p text:style-name="Heading1">Hello Flat ODT</text:p>
    </office:text>
  </office:body>
</office:document>`;

    const fodtBytes = strToU8(fodtXml);
    expect(isFlatOdfXml(fodtBytes)).toBe(true);
    expect(isFlatOdfXml(strToU8('PK\x03\x04'))).toBe(false);

    const odtIr = parseFlatOdf(fodtBytes) as FlowDocumentIR;
    expect(odtIr.kind).toBe('flow');
    expect(odtIr.format).toBe('odt');
    expect(odtIr.metadata.title).toBe('Flat ODT Title');
    expect(odtIr.metadata.officeVersion).toBe('1.4');
    const p = odtIr.sections[0]?.blocks[0];
    expect(p?.kind).toBe('paragraph');
    if (p?.kind === 'paragraph') {
      expect(p.children[0]).toMatchObject({ kind: 'text', text: 'Hello Flat ODT', style: { bold: true } });
    }
    expect(() => validateDocumentIR(odtIr)).not.toThrow();

    const fodpXml = `<?xml version="1.0" encoding="UTF-8"?>
<office:document ${NS} office:version="1.4" office:mimetype="application/vnd.oasis.opendocument.presentation">
  <office:meta><dc:title>Flat ODP Deck</dc:title></office:meta>
  <office:styles>
    <style:page-layout style:name="PM1">
      <style:page-layout-properties fo:page-width="10in" fo:page-height="7.5in"/>
    </style:page-layout>
    <style:master-page style:name="Default" style:page-layout-name="PM1"/>
  </office:styles>
  <office:body>
    <office:presentation>
      <draw:page draw:name="Slide1" draw:master-page-name="Default">
        <draw:frame svg:x="1in" svg:y="1in" svg:width="4in" svg:height="1in">
          <draw:text-box><text:p>Flat Slide Text</text:p></draw:text-box>
        </draw:frame>
      </draw:page>
    </office:presentation>
  </office:body>
</office:document>`;

    const odpIr = parseFlatOdf(fodpXml) as PresentationIR;
    expect(odpIr.kind).toBe('presentation');
    expect(odpIr.format).toBe('odp');
    expect(odpIr.metadata.title).toBe('Flat ODP Deck');
    expect(odpIr.slides).toHaveLength(1);
    expect(() => validateDocumentIR(odpIr)).not.toThrow();
  });

  it('detects PGP encrypted manifests (manifest:encrypted-key / manifest:PGPData) in ODT and ODP', () => {
    const pgpManifest = `<?xml version="1.0"?>
<manifest:manifest ${NS} manifest:version="1.3">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>
  <manifest:encrypted-key>
    <manifest:encryption-method manifest:PGPAlgorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"/>
    <manifest:keyinfo><manifest:PGPData><manifest:PGPKeyID>AQID</manifest:PGPKeyID></manifest:PGPData></manifest:keyinfo>
    <manifest:CipherData><manifest:CipherValue>BAUG</manifest:CipherValue></manifest:CipherData>
  </manifest:encrypted-key>
</manifest:manifest>`;

    const minimalOdt = `<office:document-content ${NS}><office:body><office:text><text:p>x</text:p></office:text></office:body></office:document-content>`;
    const minimalOdp = `<office:document-content ${NS}><office:body><office:presentation><draw:page draw:name="S1"/></office:presentation></office:body></office:document-content>`;

    expect(() => parseOdt(makeOdt(minimalOdt, undefined, pgpManifest))).toThrowError(DocumentParseError);
    try {
      parseOdt(makeOdt(minimalOdt, undefined, pgpManifest));
    } catch (err) {
      expect((err as DocumentParseError).code).toBe('ENCRYPTED_DOCUMENT');
    }

    expect(() => parseOdp(makeOdp(minimalOdp, undefined, pgpManifest))).toThrowError(DocumentParseError);
    try {
      parseOdp(makeOdp(minimalOdp, undefined, pgpManifest));
    } catch (err) {
      expect((err as DocumentParseError).code).toBe('ENCRYPTED_DOCUMENT');
    }
  });

  it('parses contextual-spacing, orphans/widows=0, auto-text-indent, stroke-linejoin/opacity, and columns/column-sep', () => {
    const stylesXml = `<office:document-styles ${NS}>
  <office:styles>
    <style:style style:name="P1" style:family="paragraph">
      <style:text-properties fo:font-size="10pt"/>
      <style:paragraph-properties style:contextual-spacing="true" fo:orphans="0" fo:widows="0" style:auto-text-indent="true" fo:text-indent="36pt"/>
    </style:style>
    <style:style style:name="P2" style:family="paragraph">
      <style:paragraph-properties fo:orphans="3" fo:widows="2"/>
    </style:style>
    <style:style style:name="G1" style:family="graphic">
      <style:graphic-properties draw:stroke="solid" svg:stroke-color="#112233" svg:stroke-opacity="50%" draw:stroke-linejoin="round"/>
    </style:style>
  </office:styles>
  <office:automatic-styles>
    <style:page-layout style:name="PL1">
      <style:page-layout-properties fo:page-width="8.5in" fo:page-height="11in">
        <style:columns fo:column-count="2" fo:column-gap="18pt">
          <style:column-sep style:style="solid" style:width="1pt" style:color="#000000"/>
        </style:columns>
      </style:page-layout-properties>
    </style:page-layout>
  </office:automatic-styles>
  <office:master-styles>
    <style:master-page style:name="Standard" style:page-layout-name="PL1"/>
  </office:master-styles>
</office:document-styles>`;

    const sheet = new OdfStyleSheet();
    sheet.parseStyles(parseXml(stylesXml, 'styles.xml'), 'styles');

    const p1 = sheet.resolve('paragraph', 'P1', 'content');
    expect(paragraphStyleOf(p1.para).contextualSpacing).toBe(true);
    expect(paragraphStyleOf(p1.para).firstLineIndentPt).toBe(12); // auto-text-indent overrides fo:text-indent
    expect(p1.para.pagination.widowControl).toBe(false);

    const p2 = sheet.resolve('paragraph', 'P2', 'content');
    expect(p2.para.pagination.widowControl).toBe(true);

    const g1 = sheet.resolve('graphic', 'G1', 'content').graphic;
    expect(g1?.strokeLineJoin).toBe('round');
    expect(g1?.strokeOpacity).toBeCloseTo(0.5, 5);

    const pageSetup = buildPageSetup(sheet.pageLayouts.get('PL1'), sheet.masterPages.get('Standard'));
    expect(pageSetup.columns).toBe(2);
    expect(pageSetup.columnGapPt).toBe(18);
    expect(pageSetup.columnRule).toBe(true);
  });

  it('handles numbered-paragraph, outline-style, heading numbering overrides, comments, fields, TOC, and forms in ODT', () => {
    const stylesXml = `<office:document-styles ${NS}>
  <office:styles>
    <text:outline-style style:name="Outline">
      <text:outline-level-style text:level="1" style:num-format="1" style:num-suffix="." text:display-levels="1" text:start-value="1"/>
      <text:outline-level-style text:level="2" style:num-format="1" style:num-suffix="." text:display-levels="2" text:start-value="1"/>
    </text:outline-style>
    <text:list-style style:name="NumList">
      <text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix=")"/>
    </text:list-style>
  </office:styles>
</office:document-styles>`;

    const contentXml = `<office:document-content ${NS}>
  <office:body>
    <office:text>
      <office:forms>
        <form:form form:name="Form1">
          <form:radio form:id="rad1" form:name="grp" form:label="Opt A" form:current-selected="true" form:selected="false"/>
          <form:combobox form:id="cmb1" form:current-value="CustomChoice" form:value="DefaultChoice">
            <form:item form:label="First"/>
            <form:item form:label="Second"/>
          </form:combobox>
        </form:form>
      </office:forms>

      <text:h text:outline-level="1">Chapter One</text:h>
      <text:h text:outline-level="1" text:is-list-header="true">Unnumbered Header</text:h>
      <text:h text:outline-level="1" text:restart-numbering="true" text:start-value="5">Chapter Five</text:h>

      <text:numbered-paragraph text:list-id="np1" text:style-name="NumList"><text:p>First NP</text:p></text:numbered-paragraph>
      <text:numbered-paragraph text:list-id="np1" text:style-name="NumList"><text:p>Second NP</text:p></text:numbered-paragraph>

      <text:p>
        <office:annotation office:name="c1">
          <dc:creator>Alice</dc:creator>
          <meta:creator-initials>AL</meta:creator-initials>
          <meta:date-string>2026-01-15</meta:date-string>
          <text:p>Root comment</text:p>
        </office:annotation>
        <office:annotation office:name="c2" loext:parent-name="c1">
          <dc:creator>Bob</dc:creator>
          <text:p>Reply comment</text:p>
        </office:annotation>
        Annotated text
        <office:annotation-end office:name="c1"/>
      </text:p>

      <text:p>Page <text:page-number style:num-format="i">ii</text:page-number> of <text:page-count>10</text:page-count></text:p>
      <text:p><text:reference-mark text:name="refMark1"/>See <text:reference-ref text:ref-name="refMark1">Section 1</text:reference-ref>, <text:bookmark-ref text:ref-name="bm1">Bm</text:bookmark-ref>, <text:note-ref text:ref-name="fn1">1</text:note-ref></text:p>
      <text:p><text:variable-set text:name="v1" text:display="none">HiddenVal</text:variable-set>Got: <text:variable-get text:name="v1"/></text:p>

      <text:table-of-content text:name="TOC1">
        <text:table-of-content-source text:outline-level="3"/>
        <text:index-body>
          <text:index-title><text:p>Table of Contents</text:p></text:index-title>
          <text:p>Chapter One .... 1</text:p>
        </text:index-body>
      </text:table-of-content>

      <text:p><draw:control draw:control="rad1"/> <draw:control draw:control="cmb1"/> <text:text-input text:description="Enter">Typed</text:text-input> <loext:content-control loext:alias="Tag">InsideSDT</loext:content-control></text:p>
    </office:text>
  </office:body>
</office:document-content>`;

    const ir = parseOdt(makeOdt(contentXml, stylesXml));
    const blocks = ir.sections[0]!.blocks;

    // Headings & outline-style
    const h1 = blocks[0]!;
    const hHeader = blocks[1]!;
    const hRestart = blocks[2]!;
    expect(h1.kind === 'paragraph' && h1.list?.markerText).toBe('1.');
    expect(hHeader.kind === 'paragraph' && hHeader.list).toBeUndefined();
    expect(hRestart.kind === 'paragraph' && hRestart.list?.markerText).toBe('5.');
    expect(hRestart.kind === 'paragraph' && hRestart.list?.start).toBe(5);

    // Numbered paragraphs
    const np1 = blocks[3]!;
    const np2 = blocks[4]!;
    expect(np1.kind === 'paragraph' && np1.list?.markerText).toBe('1)');
    expect(np2.kind === 'paragraph' && np2.list?.markerText).toBe('2)');

    // Comments: initials, meta:date-string fallback, loext:parent-name
    expect(ir.comments?.c1).toMatchObject({ author: 'Alice', initials: 'AL', date: '2026-01-15', text: 'Root comment' });
    expect(ir.comments?.c2).toMatchObject({ author: 'Bob', parentId: 'c1', text: 'Reply comment' });

    // Pagination fields
    const pagePara = blocks[6]!;
    expect(pagePara.kind).toBe('paragraph');
    if (pagePara.kind === 'paragraph') {
      const fields = pagePara.children.filter((c) => c.kind === 'field');
      expect(fields[0]).toMatchObject({ kind: 'field', fieldType: 'page', fallbackText: 'ii', numberFormat: 'i' });
      expect(fields[1]).toMatchObject({ kind: 'field', fieldType: 'numpages', fallbackText: '10' });
    }

    // Reference mark + cross-references
    const refPara = blocks[7]!;
    expect(refPara.kind).toBe('paragraph');
    if (refPara.kind === 'paragraph') {
      expect(refPara.children[0]).toEqual({ kind: 'bookmark', name: 'refMark1' });
      const text = refPara.children.filter((c) => c.kind === 'text').map((c) => c.text).join('');
      expect(text).toContain('Section 1');
      expect(text).toContain('Bm');
      expect(text).toContain('1');
    }

    // Variables: variable-set with display="none" hidden, variable-get resolves it
    const varPara = blocks[8]!;
    if (varPara.kind === 'paragraph') {
      const text = varPara.children.filter((c) => c.kind === 'text').map((c) => c.text).join('');
      expect(text).toBe('Got: HiddenVal');
    }

    // TOC body paragraphs
    const tocTitle = blocks[9]!;
    const tocEntry = blocks[10]!;
    expect(tocTitle.kind === 'paragraph' && tocTitle.children[0]).toMatchObject({ kind: 'text', text: 'Table of Contents' });
    expect(tocEntry.kind === 'paragraph' && tocEntry.children[0]).toMatchObject({ kind: 'text', text: 'Chapter One .... 1' });

    // Forms: radio, combobox, text-input, loext:content-control
    const formPara = blocks[11]!;
    if (formPara.kind === 'paragraph') {
      const fields = formPara.children.filter((c) => c.kind === 'field');
      expect(fields[0]).toMatchObject({
        kind: 'field',
        fallbackText: 'Opt A',
        formControl: { kind: 'checkbox', checked: true, odfState: 'checked' },
      });
      expect(fields[1]).toMatchObject({
        kind: 'field',
        fallbackText: 'CustomChoice',
        formControl: { kind: 'dropdown', selectedText: 'CustomChoice', options: ['First', 'Second'] },
      });
      expect(fields[2]).toMatchObject({
        kind: 'field',
        fallbackText: 'Typed',
        formControl: { kind: 'text' },
      });
      const texts = formPara.children.filter((c) => c.kind === 'text').map((c) => c.text).join('');
      expect(texts).toContain('InsideSDT');
    }

    expect(() => validateDocumentIR(ir)).not.toThrow();
  });

  it('respects ODP background-visible, background-objects-visible, and svg:stroke-opacity', () => {
    const stylesXml = `<office:document-styles ${NS}>
  <office:styles>
    <style:style style:name="MasterBg" style:family="drawing-page">
      <style:drawing-page-properties draw:fill="solid" draw:fill-color="#112233"/>
    </style:style>
  </office:styles>
  <office:automatic-styles>
    <style:page-layout style:name="PM1">
      <style:page-layout-properties fo:page-width="10in" fo:page-height="7.5in"/>
    </style:page-layout>
  </office:automatic-styles>
  <office:master-styles>
    <style:master-page style:name="Master1" style:page-layout-name="PM1" draw:style-name="MasterBg">
      <draw:rect svg:x="0in" svg:y="0in" svg:width="1in" svg:height="1in"/>
    </style:master-page>
  </office:master-styles>
</office:document-styles>`;

    const contentXml = `<office:document-content ${NS}>
  <office:automatic-styles>
    <style:style style:name="dpShow" style:family="drawing-page">
      <style:drawing-page-properties presentation:background-visible="true" presentation:background-objects-visible="true"/>
    </style:style>
    <style:style style:name="dpHide" style:family="drawing-page">
      <style:drawing-page-properties presentation:background-visible="false" presentation:background-objects-visible="false"/>
    </style:style>
    <style:style style:name="grOp" style:family="graphic">
      <style:graphic-properties draw:stroke="solid" svg:stroke-color="#ff0000" svg:stroke-width="2pt" svg:stroke-opacity="40%"/>
    </style:style>
  </office:automatic-styles>
  <office:body>
    <office:presentation>
      <draw:page draw:name="SlideShow" draw:master-page-name="Master1" draw:style-name="dpShow">
        <draw:rect draw:style-name="grOp" svg:x="2in" svg:y="2in" svg:width="2in" svg:height="1in"/>
      </draw:page>
      <draw:page draw:name="SlideHide" draw:master-page-name="Master1" draw:style-name="dpHide">
        <draw:rect draw:style-name="grOp" svg:x="2in" svg:y="2in" svg:width="2in" svg:height="1in"/>
      </draw:page>
    </office:presentation>
  </office:body>
</office:document-content>`;

    const ir = parseOdp(makeOdp(contentXml, stylesXml));
    expect(ir.slides).toHaveLength(2);

    const s0 = ir.slides[0]!;
    expect(s0.backgroundColor).toBe('#112233');
    expect(s0.elements).toHaveLength(2); // 1 master rect + 1 slide rect
    expect(s0.elements[1]?.content).toMatchObject({
      type: 'shape',
      stroke: 'rgba(255, 0, 0, 0.4)',
    });

    const s1 = ir.slides[1]!;
    expect(s1.backgroundColor).toBeUndefined();
    expect(s1.elements).toHaveLength(1); // master rect suppressed
    expect(() => validateDocumentIR(ir)).not.toThrow();
  });
});
