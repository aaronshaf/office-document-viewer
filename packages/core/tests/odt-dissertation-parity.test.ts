import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseOdt } from '../src/formats/odf/index.js';
import type { FlowDocumentIR, ParagraphBlock } from '../src/index.js';

const NS = [
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
].join(' ');

/** 1 cm in pt, matching `parseOdfLengthPt` (72 pt/in, 2.54 cm/in). */
const cm = (value: number): number => (value / 2.54) * 72;

function makeOdt(contentXml: string, stylesXml: string): Uint8Array {
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'content.xml': strToU8(contentXml),
    'styles.xml': strToU8(stylesXml),
  });
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return doc.sections.flatMap((section) => section.blocks).filter((block): block is ParagraphBlock => block.kind === 'paragraph');
}

const body = (inner: string): string =>
  `<?xml version="1.0"?><office:document-content ${NS}><office:body><office:text>${inner}</office:text></office:body></office:document-content>`;

describe('ODT dissertation layout parity', () => {
  it('resolves style:display-name and the _HHHH_ style-name escape to one paragraph style (§19.476)', () => {
    // LibreOffice stores "Epigraph Source" as style:name="Epigraph_20_Source" and cites the readable name from content.
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:style style:name="Epigraph_20_Source" style:display-name="Epigraph Source" style:family="paragraph">
          <style:paragraph-properties fo:margin-left="6.5cm" fo:margin-bottom="0.8cm" fo:text-align="end" fo:text-indent="0cm"/>
          <style:text-properties fo:font-size="9.5pt" fo:font-family="Times New Roman"/>
        </style:style>
        <style:style style:name="Source_5f_Text" style:display-name="Source_Text" style:family="text">
          <style:text-properties style:font-name="Courier New" fo:font-family="Courier New" fo:font-size="10pt"/>
        </style:style>
      </office:styles>
      <office:font-face-decls>
        <style:font-face style:name="Courier New" svg:font-family="Courier New"/>
      </office:font-face-decls>
    </office:document-styles>`;
    const doc = parseOdt(
      makeOdt(
        body(
          `<text:p text:style-name="Epigraph Source">Anne Alombert<text:span text:style-name="Source_Text">src</text:span></text:p>`,
        ),
        styles,
      ),
    );
    const para = paragraphs(doc)[0];
    expect(para?.style.alignment).toBe('end');
    expect(para?.style.indentLeftPt).toBeCloseTo(cm(6.5), 2);
    expect(para?.style.spaceAfterPt).toBeCloseTo(cm(0.8), 2);
    const runs = para?.children.filter((node) => node.kind === 'text') ?? [];
    expect(runs[0]?.kind === 'text' && runs[0].style.fontSizePt).toBe(9.5);
    const source = runs.find((node) => node.kind === 'text' && node.text === 'src');
    expect(source?.kind === 'text' && source.style.fontFamily).toBe('Courier New');
    expect(source?.kind === 'text' && source.style.fontSizePt).toBe(10);
  });

  it('keeps an encoded style name that is cited with the same encoding (§19.476)', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:style style:name="Heading_20_1" style:family="paragraph" style:parent-style-name="Text_20_body">
          <style:text-properties fo:font-size="18pt"/>
        </style:style>
        <style:style style:name="Text_20_body" style:family="paragraph">
          <style:paragraph-properties fo:margin-bottom="0.2cm"/>
        </style:style>
      </office:styles>
    </office:document-styles>`;
    const doc = parseOdt(makeOdt(body(`<text:h text:style-name="Heading_20_1" text:outline-level="1">Title</text:h>`), styles));
    const para = paragraphs(doc)[0];
    expect(para?.styleId).toBe('Heading_20_1');
    const run = para?.children.find((node) => node.kind === 'text');
    expect(run?.kind === 'text' && run.style.fontSizePt).toBe(18);
    expect(para?.style.spaceAfterPt).toBeCloseTo(cm(0.2), 2);
  });

  it('merges a leading grid-only page-layout-properties with the following geometry (§17.2)', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:automatic-styles>
        <style:page-layout style:name="PL0">
          <style:page-layout-properties style:layout-grid-standard-mode="true"/>
          <style:page-layout-properties fo:page-width="8.268in" fo:page-height="11.693in" fo:margin-top="0.5in" fo:margin-bottom="0.5in" fo:margin-left="0.5in" fo:margin-right="0.5in" style:print-orientation="portrait"/>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="MP0" style:page-layout-name="PL0"/>
      </office:master-styles>
    </office:document-styles>`;
    const doc = parseOdt(makeOdt(body(`<text:p>Body</text:p>`), styles));
    const page = doc.sections[0]?.pageSetup;
    expect(page?.widthPt).toBeCloseTo(8.268 * 72, 2);
    expect(page?.heightPt).toBeCloseTo(11.693 * 72, 2);
    expect(page?.marginsPt.top).toBeCloseTo(36, 2);
    expect(page?.marginsPt.bottom).toBeCloseTo(36, 2);
    expect(page?.marginsPt.left).toBeCloseTo(36, 2);
  });

  it('does not let style:default-page-layout replace the master page layout (§16.4, §17.2)', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:default-page-layout>
          <style:page-layout-properties style:layout-grid-standard-mode="true"/>
        </style:default-page-layout>
      </office:styles>
      <office:automatic-styles>
        <style:page-layout style:name="Mpm1">
          <style:page-layout-properties fo:page-width="21.001cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Standard" style:page-layout-name="Mpm1"/>
      </office:master-styles>
    </office:document-styles>`;
    const doc = parseOdt(makeOdt(body(`<text:p>Body</text:p>`), styles));
    const page = doc.sections[0]?.pageSetup;
    expect(page?.marginsPt.top).toBeCloseTo(cm(2), 2);
    expect(page?.marginsPt.bottom).toBeCloseTo(cm(2), 2);
    expect(page?.widthPt).toBeCloseTo(cm(21.001), 1);
  });

  it('places the body below a static footer by margin + min-height + spacing (§17.5, §20.264)', () => {
    // fo:margin-* is the distance from the page edge to the outer edge of the footer.
    // With style:dynamic-spacing false, the footer keeps fo:min-height and fo:margin-top, and the
    // body origin moves inward by that offset. 2.007cm + 1.016cm + 0.508cm = 100.09pt.
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:automatic-styles>
        <style:page-layout style:name="Mpm1">
          <style:page-layout-properties fo:page-width="21.006cm" fo:page-height="29.693cm" fo:margin-top="2.007cm" fo:margin-bottom="2.007cm" fo:margin-left="2.21cm" fo:margin-right="2.21cm"/>
          <style:footer-style>
            <style:header-footer-properties fo:min-height="1.016cm" fo:margin-top="0.508cm" style:dynamic-spacing="false"/>
          </style:footer-style>
        </style:page-layout>
      </office:automatic-styles>
      <office:master-styles>
        <style:master-page style:name="Standard" style:page-layout-name="Mpm1">
          <style:footer><text:p text:style-name="Footer">1</text:p></style:footer>
        </style:master-page>
      </office:master-styles>
      <office:styles>
        <style:style style:name="Footer" style:family="paragraph">
          <style:text-properties fo:font-size="12pt"/>
        </style:style>
      </office:styles>
    </office:document-styles>`;
    const doc = parseOdt(makeOdt(body(`<text:p>Body</text:p>`), styles));
    const page = doc.sections[0]?.pageSetup;
    expect(page?.marginsPt.top).toBeCloseTo(cm(2.007), 2);
    expect(page?.marginsPt.bottom).toBeCloseTo(cm(2.007) + cm(1.016) + cm(0.508), 2);
    expect(page?.footerDistancePt).toBeCloseTo(cm(2.007), 2);
  });

  it('leaves fo:line-height omitted as normal single spacing (§20.204)', () => {
    const styles = `<?xml version="1.0"?><office:document-styles ${NS}>
      <office:styles>
        <style:style style:name="Title" style:family="paragraph">
          <style:paragraph-properties fo:text-align="center" fo:margin-top="0.423cm"/>
          <style:text-properties fo:font-size="28pt" fo:font-family="Arial"/>
        </style:style>
        <style:style style:name="Text_20_body" style:family="paragraph">
          <style:paragraph-properties fo:line-height="115%" fo:margin-bottom="0.247cm"/>
          <style:text-properties fo:font-size="12pt"/>
        </style:style>
      </office:styles>
    </office:document-styles>`;
    const doc = parseOdt(
      makeOdt(
        body(`<text:p text:style-name="Title">Title</text:p><text:p text:style-name="Text_20_body">Body</text:p>`),
        styles,
      ),
    );
    const [title, bodyPara] = paragraphs(doc);
    expect(title?.style.lineHeight).toBeUndefined();
    expect(title?.style.lineHeightPt).toBeUndefined();
    expect(title?.style.lineHeightRule).toBeUndefined();
    expect(title?.style.spaceBeforePt).toBeCloseTo(cm(0.423), 2);
    expect(bodyPara?.style.lineHeight).toBeCloseTo(1.15, 5);
    expect(bodyPara?.style.lineHeightRule).toBe('auto');
  });

  it('parses settings.xml AddParaTableSpacingAtStart alongside ZoomFactor', () => {
    const makeSettings = (addStart: string): string => `<?xml version="1.0"?>
      <office:document-settings xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0">
        <office:settings>
          <config:config-item-set config:name="ooo:view-settings">
            <config:config-item config:name="ZoomFactor" config:type="short">125</config:config-item>
          </config:config-item-set>
          <config:config-item-set config:name="ooo:configuration-settings">
            <config:config-item config:name="AddParaTableSpacingAtStart" config:type="boolean">${addStart}</config:config-item>
          </config:config-item-set>
        </office:settings>
      </office:document-settings>`;

    const withFalse = parseOdt(
      zipSync({
        mimetype: strToU8('application/vnd.oasis.opendocument.text'),
        'content.xml': strToU8(body(`<text:p>Body</text:p>`)),
        'settings.xml': strToU8(makeSettings('false')),
      }),
    );
    expect(withFalse.zoomPercent).toBe(125);
    expect(withFalse.compat?.addParaTableSpacingAtStart).toBe(false);

    const withTrue = parseOdt(
      zipSync({
        mimetype: strToU8('application/vnd.oasis.opendocument.text'),
        'content.xml': strToU8(body(`<text:p>Body</text:p>`)),
        'settings.xml': strToU8(makeSettings('true')),
      }),
    );
    expect(withTrue.zoomPercent).toBe(125);
    expect(withTrue.compat?.addParaTableSpacingAtStart).toBe(true);
  });
});
